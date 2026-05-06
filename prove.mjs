#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet, optimism } from "viem/chains";
import { publicActionsL1, publicActionsL2, walletActionsL1, getWithdrawals } from "viem/op-stack";

function pick(...vals) {
  for (const v of vals) if (v && String(v).trim()) return String(v).trim();
  return "";
}

const DgfAbi = [
  { type: "function", name: "gameCount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "gameAtIndex", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "uint32" }, { type: "uint64" }, { type: "address" }] },
];

const GameAbi = [
  { type: "function", name: "l2BlockNumber", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "rootClaim", stateMutability: "view", inputs: [], outputs: [{ type: "bytes32" }] },
];

function writeVars(rootDir, kv) {
  const outDir = path.join(rootDir, "state", "withdrawals");
  fs.mkdirSync(outDir, { recursive: true });
  const varsTxt = path.join(outDir, "vars.txt");
  const varsSh  = path.join(outDir, "vars.sh");

  const order = ["L2_TX", "WH", "GAME", "PROVE_TX", "FINALIZE_TX"];
  const lines = [];
  for (const k of order) if (kv[k]) lines.push(`${k}=${kv[k]}`);
  const txt = lines.join("\n") + "\n";
  fs.writeFileSync(varsTxt, txt, "utf-8");
  fs.writeFileSync(varsSh, lines.map((l) => `export ${l}`).join("\n") + "\n", "utf-8");
  return { varsTxt, varsSh };
}

async function main() {
  const l2Tx = (process.argv[2] ?? "").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(l2Tx)) {
    console.error("Usage:");
    console.error('  export L2_TX=0x...');
    console.error('  node scripts/bridge/prove.mjs "$L2_TX"');
    process.exit(1);
  }

  const L1_CHAIN_ID = Number(pick(process.env.L1_CHAIN_ID, "70207"));
  const L2_CHAIN_ID = Number(pick(process.env.L2_CHAIN_ID, "7020702"));

  const L1_RPC_URL = pick(process.env.L1_RPC_URL, "http://127.0.0.1:8554");
  const L2_RPC_URL = pick(process.env.L2_RPC_URL, process.env.OP_BATCHER_L2_ETH_RPC, "http://127.0.0.1:8545");

  const PORTAL = pick(process.env.OPTIMISM_PORTAL_PROXY, process.env.PORTAL_PROXY);
  const DGF = pick(process.env.DISPUTE_GAME_FACTORY_PROXY, process.env.DGF_PROXY);
  if (!PORTAL) throw new Error("[ERROR] missing OPTIMISM_PORTAL_PROXY (or PORTAL_PROXY)");
  if (!DGF) throw new Error("[ERROR] missing DISPUTE_GAME_FACTORY_PROXY (or DGF_PROXY)");

  const pk = pick(process.env.PRIVATE_KEY_ADMIN, process.env.PRIVATE_KEY_L1);
  if (!pk) throw new Error("[ERROR] missing PRIVATE_KEY_ADMIN (or PRIVATE_KEY_L1)");
  const account = privateKeyToAccount(pk);

  const l1Chain = {
    ...mainnet,
    id: L1_CHAIN_ID,
    name: `custom-l1-${L1_CHAIN_ID}`,
    rpcUrls: { default: { http: [L1_RPC_URL] } },
  };

  const l2Chain = {
    ...optimism,
    id: L2_CHAIN_ID,
    name: `custom-l2-${L2_CHAIN_ID}`,
    rpcUrls: { default: { http: [L2_RPC_URL] } },
    contracts: {
      ...(optimism.contracts ?? {}),
      portal: { [L1_CHAIN_ID]: { address: PORTAL } },
      disputeGameFactory: { [L1_CHAIN_ID]: { address: DGF } },
    },
  };

  const publicL1 = createPublicClient({ chain: l1Chain, transport: http(L1_RPC_URL) }).extend(publicActionsL1());
  const publicL2 = createPublicClient({ chain: l2Chain, transport: http(L2_RPC_URL) }).extend(publicActionsL2());
  const walletL1 = createWalletClient({ chain: l1Chain, transport: http(L1_RPC_URL), account }).extend(walletActionsL1());

  const receipt = await publicL2.getTransactionReceipt({ hash: l2Tx });
  const withdrawals = getWithdrawals(receipt);
  if (!withdrawals.length) throw new Error("[ERROR] no withdrawals found in receipt");

  const withdrawal = withdrawals[0];
  const wBlock = BigInt(receipt.blockNumber);

  // Directly inspect the DGF via gameCount/gameAtIndex.
  const gc = BigInt(await publicL1.readContract({
    address: DGF,
    abi: DgfAbi,
    functionName: "gameCount",
  }));

  if (gc === 0n) {
    console.log("STAGE=WAIT_FOR_PROPOSER");
    console.log("WHY=Proposer has not posted any games yet.");
    console.log(`DETAIL=need=${wBlock.toString()}`);
    console.log(`DO=node scripts/bridge/status.mjs --watch --until=prove --interval=12 --jitter=0.5 ${l2Tx}`);
    console.log("");
    process.exit(2);
  }

  let chosen = null;

  // Scan backwards from newest to oldest.
  // Keep updating chosen while games still cover the withdrawal block.
  // Once coverage stops, the last remembered chosen is the earliest covering game.
  for (let i = gc - 1n; i >= 0n; i--) {
    const rec = await publicL1.readContract({
      address: DGF,
      abi: DgfAbi,
      functionName: "gameAtIndex",
      args: [i],
    });

    const createdAt = Number(rec[1]);
    const gameAddr = rec[2];

    const l2BlockNumber = BigInt(await publicL1.readContract({
      address: gameAddr,
      abi: GameAbi,
      functionName: "l2BlockNumber",
    }));

    if (l2BlockNumber >= wBlock) {
      chosen = {
        index: i,
        createdAt,
        gameAddr,
        l2BlockNumber,
      };
      continue;
    }

    // Because we are scanning newest -> oldest, once we drop below coverage
    // we can stop: chosen already holds the earliest covering game seen so far.
    break;
  }

  if (!chosen) {
    console.log("STAGE=WAIT_FOR_PROPOSER");
    console.log("WHY=Proposer has not covered your L2 block yet.");
    console.log(`DETAIL=need=${wBlock.toString()}`);
    console.log(`DO=node scripts/bridge/status.mjs --watch --until=prove --interval=12 --jitter=0.5 ${l2Tx}`);
    console.log("");
    process.exit(2);
  }

  // Avoid "too fresh" race: require at least 1 L1 tick after createdAt
  const l1Head = await publicL1.getBlock({ blockTag: "latest" });
  const now = Number(l1Head.timestamp);
  if (now <= chosen.createdAt) {
    const wait = Math.max(1, chosen.createdAt + 1 - now);
    console.log("STAGE=WAIT_FOR_L1_TICK");
    console.log("WHY=Covering game exists but is too fresh. Wait a moment and retry.");
    console.log(`WAIT=${wait}s`);
    console.log(`DO=node scripts/bridge/status.mjs --watch --until=prove --interval=12 --jitter=0.5 ${l2Tx}`);
    console.log("");
    process.exit(2);
  }

  const rootClaim = await publicL1.readContract({
    address: chosen.gameAddr,
    abi: GameAbi,
    functionName: "rootClaim",
  });

  const output = {
    outputIndex: chosen.index,
    l2BlockNumber: chosen.l2BlockNumber,
    outputRoot: rootClaim,
  };

  const args = await publicL2.buildProveWithdrawal({
    output,
    withdrawal,
    account: account.address,
  });

  const { account: _ignored, ...proveArgs } = args;

  const proveHash = await walletL1.proveWithdrawal({
    ...proveArgs,
    portalAddress: PORTAL,
  });

  const { varsTxt, varsSh } = writeVars(process.cwd(), {
    L2_TX: l2Tx,
    WH: withdrawal.withdrawalHash,
    GAME: chosen.gameAddr,
    PROVE_TX: proveHash,
  });

  console.log("[OK] PROVED");
  console.log(`L2_TX=${l2Tx}`);
  console.log(`WH=${withdrawal.withdrawalHash}`);
  console.log(`GAME=${chosen.gameAddr}`);
  console.log(`PROVE_TX=${proveHash}`);
  console.log(`VARS=${varsTxt}`);
  console.log("");
  console.log("Next:");
  console.log(`  source ${varsSh}`);
  console.log(`  node status.mjs --watch --until=finalize --interval=12 --jitter=0.5 ${l2Tx}`);
  console.log("");
}

main().catch((e) => {
  console.error(e?.stack ?? String(e));
  process.exit(1);
});
