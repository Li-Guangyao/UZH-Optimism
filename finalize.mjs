#!/usr/bin/env node
import fs from "node:fs";

import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet, optimism } from "viem/chains";
import { publicActionsL1, publicActionsL2, walletActionsL1, getWithdrawals } from "viem/op-stack";

const ZERO_ADDR = "0x0000000000000000000000000000000000000000";

function pick(...vals) {
  for (const v of vals) if (v && String(v).trim()) return String(v).trim();
  return "";
}

function reviveBigIntWithdrawal(w) {
  if (!w || typeof w !== "object") return w;
  const out = { ...w };
  for (const k of ["nonce", "value", "gasLimit"]) {
    if (typeof out[k] === "string" && /^[0-9]+$/.test(out[k])) out[k] = BigInt(out[k]);
  }
  return out;
}

function fmtLeft(secs) {
  const s = Math.max(0, Math.floor(Number(secs) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m <= 0) return `${r}s`;
  return `${m}m${String(r).padStart(2, "0")}s`;
}

const PortalAbi = [
  { type: "function", name: "proofMaturityDelaySeconds", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "disputeGameFinalityDelaySeconds", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "finalizedWithdrawals", stateMutability: "view", inputs: [{ type: "bytes32" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "provenWithdrawals", stateMutability: "view", inputs: [{ type: "bytes32" }, { type: "address" }], outputs: [{ type: "address" }, { type: "uint64" }] },
];

const GameAbi = [
  { type: "function", name: "resolvedAt", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }] },
];

async function main() {
  const argv = process.argv.slice(2).map((x) => String(x).trim()).filter(Boolean);
  const waitMode = argv.includes("--wait");
  const arg = argv.find((x) => x !== "--wait") ?? "";

  if (!arg) {
    console.error("Usage:");
    console.error("  node scripts/bridge/finalize.mjs path/to/prove_bundle.json");
    console.error('  export L2_TX=0x...');
    console.error('  node scripts/bridge/finalize.mjs "$L2_TX"');
    console.error("Optional:");
    console.error("  --wait   (blocks until finalizable, not recommended for students)");
    process.exit(1);
  }

  const L1_CHAIN_ID = Number(pick(process.env.L1_CHAIN_ID, "70207"));
  const L2_CHAIN_ID = Number(pick(process.env.L2_CHAIN_ID, "7020702"));

  const L1_RPC_URL = pick(process.env.L1_RPC_URL, "http://127.0.0.1:8554");
  const L2_RPC_URL = pick(process.env.L2_RPC_URL, process.env.OP_BATCHER_L2_ETH_RPC, "http://127.0.0.1:8545");

  const PORTAL = pick(process.env.OPTIMISM_PORTAL_PROXY, process.env.PORTAL_PROXY);
  const DGF = pick(process.env.DISPUTE_GAME_FACTORY_PROXY, process.env.DGF_PROXY);

  const pk = pick(process.env.PRIVATE_KEY_ADMIN, process.env.PRIVATE_KEY_L1);
  if (!pk) throw new Error("[ERROR] missing PRIVATE_KEY_ADMIN");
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
      ...(PORTAL ? { portal: { [L1_CHAIN_ID]: { address: PORTAL } } } : {}),
      ...(DGF ? { disputeGameFactory: { [L1_CHAIN_ID]: { address: DGF } } } : {}),
    },
  };

  const publicL1 = createPublicClient({ chain: l1Chain, transport: http(L1_RPC_URL) }).extend(publicActionsL1());
  const publicL2 = createPublicClient({ chain: l2Chain, transport: http(L2_RPC_URL) }).extend(publicActionsL2());
  const walletL1 = createWalletClient({ chain: l1Chain, transport: http(L1_RPC_URL), account }).extend(walletActionsL1());

  let withdrawal;

  if (arg.endsWith(".json") && fs.existsSync(arg)) {
    const bundle = JSON.parse(fs.readFileSync(arg, "utf-8"));
    if (!bundle.withdrawal) throw new Error("[ERROR] malformed bundle: missing withdrawal");
    withdrawal = reviveBigIntWithdrawal(bundle.withdrawal);
  } else if (/^0x[0-9a-fA-F]{64}$/.test(arg)) {
    const rcpt = await publicL2.getTransactionReceipt({ hash: arg });
    const ws = getWithdrawals(rcpt);
    if (!ws.length) throw new Error("[ERROR] no withdrawals found in that L2 tx");
    withdrawal = ws[0];
  } else {
    throw new Error("[ERROR] argument is neither an existing .json file nor a 0x<64> tx hash");
  }

  if (!PORTAL) throw new Error("[ERROR] missing OPTIMISM_PORTAL_PROXY (or PORTAL_PROXY)");

  const wHash = withdrawal.withdrawalHash;

  const finalized = await publicL1.readContract({ address: PORTAL, abi: PortalAbi, functionName: "finalizedWithdrawals", args: [wHash] });
  if (finalized) {
    console.log("STAGE=FINALIZED");
    console.log("WHY=Withdrawal already finalized on L1.");
    console.log(`DETAIL=WH=${wHash}`);
    console.log("");
    return;
  }

  const proven = await publicL1.readContract({ address: PORTAL, abi: PortalAbi, functionName: "provenWithdrawals", args: [wHash, account.address] });
  const provenGame = proven?.[0] ?? ZERO_ADDR;
  const provenAt = Number(proven?.[1] ?? 0);

  if (provenGame === ZERO_ADDR || provenAt === 0) {
    console.log("STAGE=NOT_PROVEN");
    console.log("WHY=Withdrawal is not proven for this prover yet.");
    console.log('DO=node scripts/bridge/status.mjs --watch --until=prove --interval=12 --jitter=0.5 "$L2_TX"');
    console.log("");
    process.exit(2);
  }

  const maturity = Number(await publicL1.readContract({ address: PORTAL, abi: PortalAbi, functionName: "proofMaturityDelaySeconds" }));
  const finality = Number(await publicL1.readContract({ address: PORTAL, abi: PortalAbi, functionName: "disputeGameFinalityDelaySeconds" }));

  const l1Head = await publicL1.getBlock({ blockTag: "latest" });
  const now = Number(l1Head.timestamp);

  const resolvedAt = Number(await publicL1.readContract({ address: provenGame, abi: GameAbi, functionName: "resolvedAt" }));
  if (!resolvedAt) {
    console.log("STAGE=WAIT_RESOLVE");
    console.log("WHY=Dispute game not resolved yet. Finalize is impossible until it resolves.");
    console.log(`DETAIL=GAME=${provenGame}`);
    console.log(`DO=scripts/bridge/query_challenge_period.sh ${provenGame}`);
    console.log("");
    process.exit(2);
  }

  const earliestMaturity = provenAt + maturity;
  const earliestFinality = resolvedAt + finality;
  const earliest = Math.max(earliestMaturity, earliestFinality);

  if (now < earliest) {
    const wait = earliest - now;
    console.log("STAGE=WAIT_FINALIZE");
    console.log("WHY=Portal delays not satisfied yet.");
    console.log(`WAIT=${wait}s`);
    console.log(`DETAIL=remaining=${fmtLeft(wait)} readyAt=${earliest}`);
    console.log('DO=node scripts/bridge/status.mjs --watch --until=finalize --interval=12 --jitter=0.5 "$L2_TX"');
    console.log("");
    if (!waitMode) process.exit(2);
  }

  if (waitMode) {
    await publicL1.waitToFinalize({ withdrawalHash: wHash, targetChain: l2Chain });
  }

  const finalizeHash = await walletL1.finalizeWithdrawal({ targetChain: l2Chain, withdrawal });

  console.log("[OK] FINALIZED_TX_SUBMITTED");
  console.log(`WH=${wHash}`);
  console.log(`GAME=${provenGame}`);
  console.log(`FINALIZE_TX=${finalizeHash}`);
  console.log("");
  console.log("Check:");
  console.log(`  cast receipt --rpc-url "${L1_RPC_URL}" ${finalizeHash}`);
  console.log(`  cast call "${PORTAL}" "finalizedWithdrawals(bytes32)(bool)" "${wHash}" --rpc-url "${L1_RPC_URL}"`);
  console.log("");
}

main().catch((e) => {
  console.error(e?.stack ?? String(e));
  process.exit(1);
});
