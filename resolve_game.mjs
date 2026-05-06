#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet, optimism } from "viem/chains";
import { getWithdrawals } from "viem/op-stack";

const ZERO_ADDR = "0x0000000000000000000000000000000000000000";

function pick(...vals) {
  for (const v of vals) if (v && String(v).trim()) return String(v).trim();
  return "";
}

function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)); }

function readVarFromVarsTxt(rootDir, key) {
  try {
    const varsTxt = path.join(rootDir, "state", "withdrawals", "vars.txt");
    const txt = fs.readFileSync(varsTxt, "utf-8");
    for (const ln of txt.split("\n")) {
      const s = ln.trim();
      if (!s || !s.includes("=")) continue;
      const [k, ...rest] = s.split("=");
      if (k.trim() === key) return rest.join("=").trim();
    }
  } catch {}
  return "";
}

async function l1Now(publicL1) {
  const head = await publicL1.getBlock({ blockTag: "latest" });
  return Number(head.timestamp);
}

function emit(stage, why, detail, waitSec) {
  const lines = [];
  lines.push(`STAGE=${stage}`);
  if (why) lines.push(`WHY=${why}`);
  if (detail) lines.push(`DETAIL=${detail}`);
  if (typeof waitSec === "number" && waitSec > 0) lines.push(`WAIT=${waitSec}s`);
  lines.push("");
  return lines.join("\n");
}

const PortalAbi = [
  { type: "function", name: "finalizedWithdrawals", stateMutability: "view", inputs: [{ type: "bytes32" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "provenWithdrawals", stateMutability: "view", inputs: [{ type: "bytes32" }, { type: "address" }], outputs: [{ type: "address" }, { type: "uint64" }] },
];

const GameAbi = [
  { type: "function", name: "createdAt", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }] },
  { type: "function", name: "maxClockDuration", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }] },
  { type: "function", name: "claimDataLen", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "resolvedAt", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }] },
  { type: "function", name: "status", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "resolveClaim", stateMutability: "nonpayable", inputs: [{ type: "uint256" }, { type: "uint256" }], outputs: [] },
  { type: "function", name: "resolve", stateMutability: "nonpayable", inputs: [], outputs: [] },
];

async function main() {
  const arg1 = String(process.argv[2] ?? "").trim();

  const isGame = /^0x[0-9a-fA-F]{40}$/.test(arg1);
  const isTx = /^0x[0-9a-fA-F]{64}$/.test(arg1);

  if (!isGame && !isTx) {
    console.error("Usage:");
    console.error('  export GAME=0x...');
    console.error('  node scripts/bridge/resolve_game.mjs "$GAME"');
    console.error('  export L2_TX=0x...');
    console.error('  node scripts/bridge/resolve_game.mjs "$L2_TX"');
    console.error("Tip: after prove.mjs you can: source state/withdrawals/vars.sh");
    process.exit(1);
  }

  const L1_CHAIN_ID = Number(pick(process.env.L1_CHAIN_ID, "70207"));
  const L2_CHAIN_ID = Number(pick(process.env.L2_CHAIN_ID, "7020702"));

  const L1_RPC_URL = pick(process.env.L1_RPC_URL, "http://127.0.0.1:8554");
  const L2_RPC_URL = pick(process.env.L2_RPC_URL, process.env.OP_BATCHER_L2_ETH_RPC, "http://127.0.0.1:8545");

  const PORTAL = pick(process.env.OPTIMISM_PORTAL_PROXY, process.env.PORTAL_PROXY);
  if (!PORTAL) throw new Error("[ERROR] missing OPTIMISM_PORTAL_PROXY (or PORTAL_PROXY)");

  const pk = pick(process.env.PRIVATE_KEY_ADMIN, process.env.PRIVATE_KEY_L1);
  if (!pk) throw new Error("[ERROR] missing PRIVATE_KEY_ADMIN (or PRIVATE_KEY_L1)");
  const account = privateKeyToAccount(pk);
  const PROVER = pick(process.env.PROVER_ADDRESS, account.address);

  const l1Chain = { ...mainnet, id: L1_CHAIN_ID, name: `custom-l1-${L1_CHAIN_ID}`, rpcUrls: { default: { http: [L1_RPC_URL] } } };
  const l2Chain = { ...optimism, id: L2_CHAIN_ID, name: `custom-l2-${L2_CHAIN_ID}`, rpcUrls: { default: { http: [L2_RPC_URL] } } };

  const publicL1 = createPublicClient({ chain: l1Chain, transport: http(L1_RPC_URL) });
  const walletL1 = createWalletClient({ chain: l1Chain, transport: http(L1_RPC_URL), account });

  let GAME = "";
  let L2_TX = "";
  let WH = "";

  if (isGame) {
    GAME = arg1;
    L2_TX = readVarFromVarsTxt(process.cwd(), "L2_TX");
    WH = readVarFromVarsTxt(process.cwd(), "WH");
  } else {
    L2_TX = arg1;
    const publicL2 = createPublicClient({ chain: l2Chain, transport: http(L2_RPC_URL) });
    const rcpt = await publicL2.getTransactionReceipt({ hash: L2_TX });
    const ws = getWithdrawals(rcpt);
    if (!ws.length) {
      process.stdout.write(emit("NOT_A_WITHDRAWAL", "This L2 tx has no withdrawals.", `L2_TX=${L2_TX}`, 0));
      process.exit(2);
    }
    WH = ws[0].withdrawalHash;

    const proven = await publicL1.readContract({ address: PORTAL, abi: PortalAbi, functionName: "provenWithdrawals", args: [WH, PROVER] });
    GAME = proven?.[0] ?? ZERO_ADDR;
    const provenAt = Number(proven?.[1] ?? 0);

    if (GAME === ZERO_ADDR || provenAt === 0) {
      process.stdout.write(emit("NOT_PROVEN", "You have not proven this withdrawal yet.", `WH=${WH}`, 0));
      process.stdout.write("DO=node scripts/bridge/prove.mjs " + L2_TX + "\n\n");
      process.exit(2);
    }
  }

  // If the withdrawal is already finalized, do not touch the game.
  if (WH) {
    const finalized = await publicL1.readContract({ address: PORTAL, abi: PortalAbi, functionName: "finalizedWithdrawals", args: [WH] });
    if (finalized) {
      process.stdout.write(emit("ALREADY_FINALIZED", "Withdrawal already finalized on L1.", `WH=${WH}`, 0));
      return;
    }
  }

  const resolvedAt0 = Number(await publicL1.readContract({ address: GAME, abi: GameAbi, functionName: "resolvedAt" }));
  if (resolvedAt0) {
    const st0 = Number(await publicL1.readContract({ address: GAME, abi: GameAbi, functionName: "status" }));
    process.stdout.write(emit("ALREADY_RESOLVED", "Game is already resolved.", `GAME=${GAME} status=${st0} resolvedAt=${resolvedAt0}`, 0));
    return;
  }

  const createdAt = Number(await publicL1.readContract({ address: GAME, abi: GameAbi, functionName: "createdAt" }));
  const maxClock = Number(await publicL1.readContract({ address: GAME, abi: GameAbi, functionName: "maxClockDuration" }));
  const endAt = createdAt + maxClock;

  let lastBucket = -1;
  while (true) {
    const now = await l1Now(publicL1);
    const remaining = endAt - now;
    if (remaining <= 2) break;

    // Bucket to reduce spam: >= 2 minutes -> 60s buckets, else 12s buckets.
    const bucket = remaining >= 120 ? Math.ceil(remaining / 60) * 60 : Math.ceil(remaining / 12) * 12;
    if (bucket !== lastBucket) {
      process.stdout.write(
        emit(
          "WAIT_FOR_CHALLENGE_WINDOW",
          "Challenge window not finished (by L1 time). Resolving now will revert.",
          `GAME=${GAME}` + (WH ? ` WH=${WH}` : ""),
          bucket
        )
      );
      lastBucket = bucket;
    }
    await sleepMs(12000);
  }

  // Re-check in case it resolved while we waited.
  const resolvedAt1 = Number(await publicL1.readContract({ address: GAME, abi: GameAbi, functionName: "resolvedAt" }));
  if (resolvedAt1) {
    const st1 = Number(await publicL1.readContract({ address: GAME, abi: GameAbi, functionName: "status" }));
    process.stdout.write(emit("ALREADY_RESOLVED", "Game resolved while waiting.", `GAME=${GAME} status=${st1} resolvedAt=${resolvedAt1}`, 0));
    return;
  }

  const claims = Number(await publicL1.readContract({ address: GAME, abi: GameAbi, functionName: "claimDataLen" }));
  if (claims !== 1) {
    process.stdout.write(emit("INSTRUCTOR_NEEDED", "More than 1 claim means a dispute tree. Not a student task.", `GAME=${GAME} claims=${claims}`, 0));
    process.exit(3);
  }

  const stPre = Number(await publicL1.readContract({ address: GAME, abi: GameAbi, functionName: "status" }));
  if (stPre !== 0) {
    process.stdout.write(emit("NOT_IN_PROGRESS", "Game is not in progress. Refusing to resolve.", `GAME=${GAME} status=${stPre}`, 0));
    process.exit(4);
  }

  process.stdout.write(emit("RESOLVING", "Resolving claim 0 then resolving the game.", `GAME=${GAME} claims=${claims}` + (WH ? ` WH=${WH}` : ""), 0));

  const h1 = await walletL1.writeContract({ address: GAME, abi: GameAbi, functionName: "resolveClaim", args: [0n, 0n] });
  await publicL1.waitForTransactionReceipt({ hash: h1 });

  const h2 = await walletL1.writeContract({ address: GAME, abi: GameAbi, functionName: "resolve", args: [] });
  await publicL1.waitForTransactionReceipt({ hash: h2 });

  const resolvedAt = Number(await publicL1.readContract({ address: GAME, abi: GameAbi, functionName: "resolvedAt" }));
  const st = Number(await publicL1.readContract({ address: GAME, abi: GameAbi, functionName: "status" }));

  console.log("[OK] RESOLVED");
  if (L2_TX) console.log(`L2_TX=${L2_TX}`);
  if (WH) console.log(`WH=${WH}`);
  console.log(`GAME=${GAME}`);
  console.log(`RESOLVE_CLAIM_TX=${h1}`);
  console.log(`RESOLVE_TX=${h2}`);
  console.log(`resolvedAt=${resolvedAt}`);
  console.log(`status=${st}`);
  console.log("");
}

main().catch((e) => {
  console.error(e?.stack ?? String(e));
  process.exit(1);
});
