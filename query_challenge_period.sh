#!/usr/bin/env bash
set -euo pipefail

GAME="${1:-}"
if [ -z "$GAME" ]; then
  echo "Usage: $0 <GAME_ADDRESS>"
  exit 1
fi

L1_RPC="${L1_RPC_URL:-http://127.0.0.1:8554}"

# Use L1 chain time (avoid local clock skew).
# This is robust: no JSON parsing, no cast rpc weirdness.
l1_now="$(cast block latest --rpc-url "$L1_RPC" | awk '/timestamp/ {print $2; exit}')"
if ! [[ "$l1_now" =~ ^[0-9]+$ ]]; then
  echo "[ERROR] Could not read L1 timestamp via: cast block latest"
  echo "[ERROR] Got: l1_now=$l1_now"
  exit 2
fi

local_now="$(date +%s)"

created_at="$(cast call "$GAME" "createdAt()(uint64)" --rpc-url "$L1_RPC" | awk '{print $1}')"
max_clock="$(cast call "$GAME" "maxClockDuration()(uint64)" --rpc-url "$L1_RPC" | awk '{print $1}')"
clock_ext="$(cast call "$GAME" "clockExtension()(uint64)" --rpc-url "$L1_RPC" | awk '{print $1}')"

vm_addr="$(cast call "$GAME" "vm()(address)" --rpc-url "$L1_RPC" | awk '{print $1}')"
oracle_addr="$(cast call "$vm_addr" "oracle()(address)" --rpc-url "$L1_RPC" | awk '{print $1}')"
oracle_cp="$(cast call "$oracle_addr" "challengePeriod()(uint256)" --rpc-url "$L1_RPC" | awk '{print $1}')"

end="$((created_at + max_clock))"
remain="$((end - l1_now))"

echo "GAME=$GAME"
echo "localNow=$local_now"
echo "l1Now=$l1_now"
echo "createdAt=$created_at"
echo "maxClockDuration=$max_clock"
echo "endAt=$end"
echo "clockExtension=$clock_ext"
echo "oracle.challengePeriod=$oracle_cp"
echo

if [ "$remain" -le 0 ]; then
  echo "timeRemaining=0 (expired by L1 time)"
else
  echo "timeRemaining=$remain seconds"
fi

echo
echo "Sanity check:"
echo "minRecommendedMaxClock = clockExtension + oracle.challengePeriod = $clock_ext + $oracle_cp = $((clock_ext + oracle_cp))"
echo "If maxClockDuration is smaller than that, FaultDisputeGame can revert with InvalidClockExtension."
