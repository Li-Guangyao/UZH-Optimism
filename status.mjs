#!/usr/bin/env node
import { createPublicClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet, optimism } from "viem/chains";
import { publicActionsL1, publicActionsL2, getWithdrawals } from "viem/op-stack";

const ZERO_ADDR = "0x0000000000000000000000000000000000000000";

const MIN_WATCH_INTERVAL = 12;
const MIN_WATCH_JITTER = 0.30;
const MAX_WATCH_JITTER = 0.90;

function pick(...vals) {
  for (const v of vals) if (v && String(v).trim()) return String(v).trim();
  return "";
}

function parseArgs(argv) {
  const out = { watch: false, until: "once", interval: 12, jitter: 0.5, prover: "", tx: "" };
  for (const a of argv) {
    if (a === "--watch") out.watch = true;
    else if (a.startsWith("--until=")) out.until = a.split("=", 2)[1];
    else if (a.startsWith("--interval=")) out.interval = Number(a.split("=", 2)[1]);
    else if (a.startsWith("--jitter=")) out.jitter = Number(a.split("=", 2)[1]);
    else if (a.startsWith("--prover=")) out.prover = a.split("=", 2)[1];
    else if (!a.startsWith("-")) out.tx = a.trim();
  }

  if (!["once", "prove", "finalize"].includes(out.until)) out.until = "once";

  if (out.until === "once") {
    out.watch = false;
    return out;
  }

  if (!Number.isFinite(out.interval) || out.interval < MIN_WATCH_INTERVAL) out.interval = MIN_WATCH_INTERVAL;
  if (!Number.isFinite(out.jitter) || out.jitter < MIN_WATCH_JITTER) out.jitter = MIN_WATCH_JITTER;
  if (out.jitter > MAX_WATCH_JITTER) out.jitter = MAX_WATCH_JITTER;

  return out;
}

async function l1Now(publicL1) {
  const head = await publicL1.getBlock({ blockTag: "latest" });
  return Number(head.timestamp);
}

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function waitBucket(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  if (s > 300) return Math.ceil(s / 60) * 60;
  if (s > 120) return Math.ceil(s / 24) * 24;
  return Math.ceil(s / 12) * 12;
}

function emit(stage, why, detail, doCmd, waitSec) {
  const lines = [];
  lines.push(`STAGE=${stage}`);
  if (why) lines.push(`WHY=${why}`);
  if (detail) lines.push(`DETAIL=${detail}`);
  if (typeof waitSec === "number" && waitSec > 0) lines.push(`WAIT=${waitSec}s`);
  if (doCmd) lines.push(`DO=${doCmd}`);
  lines.push("");
  return lines.join("\n");
}

const PortalAbi = [
  { type: "function", name: "proofMaturityDelaySeconds", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "disputeGameFinalityDelaySeconds", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "finalizedWithdrawals", stateMutability: "view", inputs: [{ type: "bytes32" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "provenWithdrawals", stateMutability: "view", inputs: [{ type: "bytes32" }, { type: "address" }], outputs: [{ type: "address" }, { type: "uint64" }] },
];

const DgfAbi = [
  { type: "function", name: "gameCount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "gameAtIndex", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "uint32" }, { type: "uint64" }, { type: "address" }] },
];

const GameAbi = [
  { type: "function", name: "l2BlockNumber", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "resolvedAt", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }] },
  { type: "function", name: "claimDataLen", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
];

async function getWithdrawalCtx(ctx) {
  if (ctx.withdrawalCtx !== undefined) return ctx.withdrawalCtx;

  const receipt = await ctx.publicL2.getTransactionReceipt({ hash: ctx.l2Tx });
  const withdrawals = getWithdrawals(receipt);
  if (!withdrawals.length) {
    ctx.withdrawalCtx = null;
    return null;
  }

  const w = withdrawals[0];
  ctx.withdrawalCtx = {
    receipt,
    withdrawal: w,
    wHash: w.withdrawalHash,
    wBlock: BigInt(receipt.blockNumber),
  };
  return ctx.withdrawalCtx;
}

async function proveStatus(ctx, opts, wHash, wBlock) {
  const { publicL1, DGF, l2Tx } = ctx;

  if (!ctx.proveCache) ctx.proveCache = { gc: null, latest: null };
  const cache = ctx.proveCache;

  const gc = BigInt(await publicL1.readContract({
    address: DGF,
    abi: DgfAbi,
    functionName: "gameCount",
  }));

  if (gc === 0n) {
    cache.gc = 0n;
    cache.latest = null;
    return emit(
      "WAIT_FOR_PROPOSER",
      "Proposer has not posted any games yet.",
      `need=${wBlock.toString()}`,
      `node status.mjs --watch --until=prove --interval=${MIN_WATCH_INTERVAL} --jitter=${Math.max(opts.jitter, MIN_WATCH_JITTER)} ${l2Tx}`,
      0
    );
  }

  if (cache.gc !== gc) {
    const idx = gc - 1n;
    const rec = await publicL1.readContract({
      address: DGF,
      abi: DgfAbi,
      functionName: "gameAtIndex",
      args: [idx],
    });

    const latestCreatedAt = Number(rec[1]);
    const latestGame = rec[2];
    const covered = BigInt(await publicL1.readContract({
      address: latestGame,
      abi: GameAbi,
      functionName: "l2BlockNumber",
    }));

    cache.gc = gc;
    cache.latest = { idx, latestCreatedAt, latestGame, covered };
  }

  const { latestCreatedAt, covered } = cache.latest;

  if (covered < wBlock) {
    const behind = (wBlock - covered).toString();
    return emit(
      "WAIT_FOR_PROPOSER",
      "Proposer has not covered your L2 block yet.",
      `covered=${covered.toString()} need=${wBlock.toString()} behind=${behind} blocks`,
      "",
      0
    );
  }

  const now = await l1Now(publicL1);
  if (now <= latestCreatedAt) {
    const wait = waitBucket(Math.max(1, latestCreatedAt + 1 - now));
    return emit(
      "WAIT_FOR_L1_TICK",
      "Covering game exists but is too fresh. Wait a moment.",
      "",
      "",
      wait
    );
  }

  return emit(
    "READY_TO_PROVE",
    "Your withdrawal is provable now.",
    `WH=${wHash}`,
    `node prove.mjs ${l2Tx}`,
    0
  );
}

async function finalizeStatus(ctx, opts, wHash) {
  const { publicL1, PORTAL, PROVER, l2Tx } = ctx;

  if (!ctx.finalizeCache) ctx.finalizeCache = {};
  const fc = ctx.finalizeCache;

  const finalized = await publicL1.readContract({
    address: PORTAL,
    abi: PortalAbi,
    functionName: "finalizedWithdrawals",
    args: [wHash],
  });

  if (finalized) {
    return emit("FINALIZED", "Withdrawal already finalized on L1.", `WH=${wHash}`, "", 0);
  }

  if (!fc.provenKnown) {
    const proven = await publicL1.readContract({
      address: PORTAL,
      abi: PortalAbi,
      functionName: "provenWithdrawals",
      args: [wHash, PROVER],
    });

    const game = proven?.[0] ?? ZERO_ADDR;
    const provenAt = Number(proven?.[1] ?? 0);

    if (game === ZERO_ADDR || provenAt === 0) {
      if (opts.watch && opts.until === "finalize") {
        const wait = waitBucket(MIN_WATCH_INTERVAL);
        return emit(
          "WAIT_FOR_PROVE",
          "Portal does not show your proof yet. If you just ran prove.mjs, wait a moment and keep watching.",
          `WH=${wHash} prover=${PROVER}`,
          "",
          wait
        );
      }

      const cmd = opts.watch ? "" : `node status.mjs --watch --until=prove --interval=${MIN_WATCH_INTERVAL} --jitter=${Math.max(opts.jitter, MIN_WATCH_JITTER)} ${l2Tx}`;
      return emit(
        "NOT_PROVEN",
        "You have not proven this withdrawal yet.",
        `WH=${wHash}`,
        cmd,
        0
      );
    }

    fc.game = game;
    fc.provenAt = provenAt;
    fc.provenKnown = true;
  }

  if (fc.maturityDelay === undefined) {
    fc.maturityDelay = Number(await publicL1.readContract({
      address: PORTAL,
      abi: PortalAbi,
      functionName: "proofMaturityDelaySeconds",
    }));
    fc.finalityDelay = Number(await publicL1.readContract({
      address: PORTAL,
      abi: PortalAbi,
      functionName: "disputeGameFinalityDelaySeconds",
    }));
  }

  if (fc.resolvedAt === undefined) {
    const resolvedAt = Number(await publicL1.readContract({
      address: fc.game,
      abi: GameAbi,
      functionName: "resolvedAt",
    }));

    if (!resolvedAt) {
      if (fc.claims === undefined) {
        fc.claims = Number(await publicL1.readContract({
          address: fc.game,
          abi: GameAbi,
          functionName: "claimDataLen",
        }));
      }

      return emit(
        "NEEDS_RESOLVE",
        "The dispute game is not resolved yet. Finalize is impossible until it resolves.",
        `GAME=${fc.game} claims=${fc.claims}`,
        `node resolve_game.mjs ${fc.game}`,
        0
      );
    }

    fc.resolvedAt = resolvedAt;
    fc.readyAt = Math.max(fc.provenAt + fc.maturityDelay, fc.resolvedAt + fc.finalityDelay);
  }

  const now = await l1Now(publicL1);
  if (now < fc.readyAt) {
    const wait = waitBucket(fc.readyAt - now);
    return emit(
      "WAIT_FOR_FINALIZE_DELAY",
      "Waiting for portal delays (proof maturity and game finality).",
      `readyAt=${fc.readyAt} remaining~=${wait}s`,
      "",
      wait
    );
  }

  return emit(
    "READY_TO_FINALIZE",
    "Finalize should succeed now.",
    `GAME=${fc.game} WH=${wHash}`,
    `node finalize.mjs ${l2Tx}`,
    0
  );
}

async function mainOnce(ctx, opts) {
  const wc = await getWithdrawalCtx(ctx);
  if (!wc) return emit("NOT_A_WITHDRAWAL", "This L2 tx has no withdrawals.", `L2_TX=${ctx.l2Tx}`, "", 0);

  if (opts.until === "prove") return proveStatus(ctx, opts, wc.wHash, wc.wBlock);
  return finalizeStatus(ctx, opts, wc.wHash);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const l2Tx = (opts.tx ?? "").trim();

  if (!/^0x[0-9a-fA-F]{64}$/.test(l2Tx)) {
    console.error("Usage:");
    console.error('  export L2_TX=0x...');
    console.error('  node status.mjs "$L2_TX"');
    console.error('  node status.mjs --watch --until=prove --interval=12 --jitter=0.5 "$L2_TX"');
    console.error('  node status.mjs --watch --until=finalize --interval=12 --jitter=0.5 "$L2_TX"');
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
  const PROVER = (opts.prover || pick(process.env.PROVER_ADDRESS, account.address)).trim();

  const l1Chain = { ...mainnet, id: L1_CHAIN_ID, name: `custom-l1-${L1_CHAIN_ID}`, rpcUrls: { default: { http: [L1_RPC_URL] } } };
  const l2Chain = { ...optimism, id: L2_CHAIN_ID, name: `custom-l2-${L2_CHAIN_ID}`, rpcUrls: { default: { http: [L2_RPC_URL] } } };

  const publicL1 = createPublicClient({ chain: l1Chain, transport: http(L1_RPC_URL) }).extend(publicActionsL1());
  const publicL2 = createPublicClient({ chain: l2Chain, transport: http(L2_RPC_URL) }).extend(publicActionsL2());

  const ctx = { publicL1, publicL2, PORTAL, DGF, PROVER, l2Tx };

  if (!opts.watch) {
    process.stdout.write(await mainOnce(ctx, opts));
    return;
  }

  let last = "";
  while (true) {
    let out = "";
    try {
      out = await mainOnce(ctx, opts);
    } catch (e) {
      out = emit("RPC_ERROR", "Could not query chain right now.", String(e?.shortMessage ?? e?.message ?? e), "", 0);
    }

    if (out !== last) {
      process.stdout.write(out);
      last = out;

      const stageLine = String(out.split("\n")[0] || "").trim();
      const stage = stageLine.startsWith("STAGE=") ? stageLine.slice("STAGE=".length).trim() : "";

      if (opts.until === "prove" && stage === "READY_TO_PROVE") process.exit(0);

      if (opts.until === "finalize") {
        if (stage === "READY_TO_FINALIZE" || stage === "FINALIZED") process.exit(0);
        if (stage === "NEEDS_RESOLVE") process.exit(2);
      }
    }

    const factor = 1 + (Math.random() * 2 - 1) * opts.jitter;
    const sleepSec = Math.max(MIN_WATCH_INTERVAL, opts.interval) * factor;
    await sleepMs(Math.floor(sleepSec * 1000));
  }
}

main().catch((e) => {
  console.error(e?.stack ?? String(e));
  process.exit(1);
});
