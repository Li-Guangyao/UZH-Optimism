#!/usr/bin/env python3
import os
import json
import time
import argparse
from decimal import Decimal, InvalidOperation
from web3 import Web3


def pick(*vals: str) -> str:
    for v in vals:
        if v and str(v).strip():
            return str(v).strip()
    return ""


def wei_str(w: int) -> str:
    return f"{w} wei ({Web3.from_wei(w, 'ether')} ETH)"


def must_addr(s: str, name: str) -> str:
    if not Web3.is_address(s):
        raise SystemExit(f"[ERROR] {name} is not a valid address: {s}")
    return Web3.to_checksum_address(s)


# Optimism-style GasPriceOracle predeploy (OP Stack default)
GPO_ADDR_DEFAULT = "0x420000000000000000000000000000000000000F"
GPO_ABI = [
    {
        "type": "function",
        "name": "getL1Fee",
        "stateMutability": "view",
        "inputs": [{"name": "_data", "type": "bytes"}],
        "outputs": [{"name": "", "type": "uint256"}],
    }
]


def main() -> None:
    ap = argparse.ArgumentParser(description="ULTRA-SAFE: Initiate OP Stack L2->L1 ETH withdrawal via L2StandardBridge.")
    ap.add_argument("--amount-eth", required=True, help="ETH amount to withdraw, e.g. 0.001")
    ap.add_argument("--to", default="", help="L1 recipient. Default: same as sender.")
    ap.add_argument("--l2-rpc", default="", help="Override L2 RPC URL. Default uses env or http://127.0.0.1:8545")
    ap.add_argument("--chain-id", default="", help="Expected L2 chain id. Default uses env L2_CHAIN_ID or 7020702")
    ap.add_argument("--min-gas-limit", type=int, default=0, help="minGasLimit param for bridge call (default 0)")
    ap.add_argument("--wait-seconds", type=int, default=15, help="Wait for receipt this many seconds (default 15)")
    ap.add_argument("--gas-mult", type=float, default=1.20, help="Gas safety multiplier (default 1.20)")
    ap.add_argument("--l1fee-mult", type=float, default=1.25, help="L1 fee safety multiplier (default 1.25)")
    ap.add_argument("--force", action="store_true", help="DANGEROUS: allow sending even if pending txs exist")
    args = ap.parse_args()

    # Parse amount safely
    try:
        amt = Decimal(str(args.amount_eth).strip())
    except (InvalidOperation, ValueError):
        raise SystemExit(f"[ERROR] invalid --amount-eth: {args.amount_eth}")
    if amt <= 0:
        raise SystemExit("[ERROR] --amount-eth must be > 0")

    l2_rpc = pick(args.l2_rpc, os.getenv("L2_RPC_URL", ""), os.getenv("OP_BATCHER_L2_ETH_RPC", ""), "http://127.0.0.1:8545")
    expected_chain_id = int(pick(args.chain_id, os.getenv("L2_CHAIN_ID", ""), "7020702"))

    pk = pick(os.getenv("PRIVATE_KEY_L2", ""), os.getenv("PRIVATE_KEY_ADMIN", ""))
    if not pk:
        raise SystemExit("[ERROR] missing PRIVATE_KEY_L2 or PRIVATE_KEY_ADMIN in env")

    # Predeploys
    l2_bridge = pick(os.getenv("L2_STANDARD_BRIDGE", ""), "0x4200000000000000000000000000000000000010")
    l2_eth_token = pick(os.getenv("L2_ETH_SENTINEL", ""), "0xDeadDeAddeAddEAddeadDEaDDEAdDeaDDeAD0000")
    gpo_addr = pick(os.getenv("L2_GAS_PRICE_ORACLE", ""), GPO_ADDR_DEFAULT)

    w3 = Web3(Web3.HTTPProvider(l2_rpc))
    if not w3.is_connected():
        raise SystemExit(f"[ERROR] cannot connect to L2 RPC: {l2_rpc}")

    node_chain_id = int(w3.eth.chain_id)
    if node_chain_id != expected_chain_id:
        raise SystemExit(f"[ERROR] chain id mismatch. node={node_chain_id}, expected={expected_chain_id}")

    acct = w3.eth.account.from_key(pk)
    sender = Web3.to_checksum_address(acct.address)
    to_addr = must_addr(args.to.strip(), "--to") if args.to.strip() else sender

    # Basic sanity: bridge code exists
    code = w3.eth.get_code(Web3.to_checksum_address(l2_bridge))
    if not code or code in (b"\x00", b""):
        raise SystemExit(f"[ERROR] no contract code at L2 bridge address: {l2_bridge}")

    abi_path = os.path.join(os.path.dirname(__file__), "opt_2_eth_bridge_abi.json")
    with open(abi_path, "r", encoding="utf-8") as f:
        abi = json.load(f)

    bridge = w3.eth.contract(address=Web3.to_checksum_address(l2_bridge), abi=abi)

    amount_wei = int(Web3.to_wei(amt, "ether"))

    # Safety lock: do not allow stacking txs by default
    latest_nonce = w3.eth.get_transaction_count(sender, "latest")
    pending_nonce = w3.eth.get_transaction_count(sender, "pending")
    if pending_nonce != latest_nonce and not args.force:
        raise SystemExit(
            "[ERROR] You have pending transactions from this account.\n"
            f"latest_nonce={latest_nonce}, pending_nonce={pending_nonce}\n"
            "Refusing to create another withdrawal because it can overspend and get stuck.\n"
            "Fix: wait for pending tx to mine, or cancel/replace it, then retry.\n"
            "If you REALLY know what you are doing, re-run with --force (not recommended)."
        )

    # Nonce choice: in safe mode, nonce must be latest (and equals pending)
    nonce = latest_nonce

    # Choose withdraw or withdrawTo
    if to_addr.lower() != sender.lower():
        fn = bridge.functions.withdrawTo(
            Web3.to_checksum_address(l2_eth_token),
            Web3.to_checksum_address(to_addr),
            amount_wei,
            int(args.min_gas_limit),
            b"",
        )
    else:
        fn = bridge.functions.withdraw(
            Web3.to_checksum_address(l2_eth_token),
            amount_wei,
            int(args.min_gas_limit),
            b"",
        )

    # Legacy fee model (simple for students)
    gas_price = int(w3.eth.gas_price)

    base_tx = fn.build_transaction(
        {
            "chainId": node_chain_id,
            "from": sender,
            "nonce": nonce,
            "value": amount_wei,
            "gasPrice": gas_price,
        }
    )

    # Estimate gas then add buffer
    gas_est = int(w3.eth.estimate_gas(base_tx))
    gas_limit = int(max(gas_est, 21000) * float(args.gas_mult))
    base_tx["gas"] = gas_limit

    # Sign now so we can estimate L1 fee from the exact signed bytes
    signed = acct.sign_transaction(base_tx)

    raw_tx = getattr(signed, "raw_transaction", None)
    if raw_tx is None:
        raw_tx = getattr(signed, "rawTransaction", None)
    if raw_tx is None:
        raise SystemExit("[ERROR] signed transaction has neither raw_transaction nor rawTransaction")

    # Estimate L1 fee if GasPriceOracle is present
    l1_fee = 0
    try:
        gpo_code = w3.eth.get_code(Web3.to_checksum_address(gpo_addr))
        if gpo_code and gpo_code not in (b"\x00", b""):
            gpo = w3.eth.contract(address=Web3.to_checksum_address(gpo_addr), abi=GPO_ABI)
            l1_fee = int(gpo.functions.getL1Fee(raw_tx).call())
    except Exception:
        l1_fee = 0

    l1_fee_buf = int(l1_fee * float(args.l1fee_mult))

    # Hard safety check: balance must cover value + max L2 gas + L1 fee
    bal = int(w3.eth.get_balance(sender, "latest"))
    max_cost = amount_wei + gas_limit * gas_price + l1_fee_buf
    if bal < max_cost:
        raise SystemExit(
            "[ERROR] insufficient balance for withdrawal + L2 gas + L1 fee.\n"
            f"balance={wei_str(bal)}\n"
            f"needed_max={wei_str(max_cost)}\n"
            f"amount={wei_str(amount_wei)}\n"
            f"gas_est={gas_est}, gas_limit={gas_limit}, gas_price={gas_price}\n"
            f"l1_fee_est={l1_fee} wei, l1_fee_buf={l1_fee_buf} wei\n"
            "Fix: withdraw a smaller amount, or fund L2, or clear pending txs."
        )

    # Broadcast
    tx_hash = w3.eth.send_raw_transaction(raw_tx).hex()
    if not tx_hash.startswith("0x"):
        tx_hash = "0x" + tx_hash

    # Wait for mining + optional confirmations before printing the tx hash.
    wait_seconds = max(1, int(args.wait_seconds))
    confirmations = int(os.getenv("L2_TX_CONFIRMATIONS", "1"))
    poll_seconds = float(os.getenv("L2_TX_POLL_SECONDS", "2.0"))

    deadline = time.time() + wait_seconds
    receipt = None

    while time.time() < deadline:
        try:
            receipt = w3.eth.get_transaction_receipt(tx_hash)
            if receipt is not None:
                break
        except Exception:
            pass
        time.sleep(poll_seconds)

    if receipt is None:
        print("[ERROR] tx is still pending (no receipt yet).")
        print("[ERROR] STOP. Do NOT submit another withdrawal from this account.")
        print("[ERROR] Either wait for it to mine, or cancel/replace it, then retry.")
        print()
        print("Check it with:")
        print(f"  cast rpc eth_getTransactionByHash {tx_hash} --rpc-url {l2_rpc}")
        raise SystemExit(2)

    status = receipt.get("status", None)
    blk = receipt.get("blockNumber", None)
    if status not in (1, "0x1", True):
        raise SystemExit(f"[ERROR] L2 withdrawal tx reverted: {tx_hash}")

    if confirmations > 1 and blk is not None:
        target_block = int(blk) + confirmations - 1
        while int(w3.eth.block_number) < target_block:
            time.sleep(poll_seconds)

    print(f"[OK] mined L2 withdrawal tx: {tx_hash}")
    print(f"[INFO] sender={sender} to={to_addr} amountWei={amount_wei} nonce={nonce}")
    print(f"[INFO] blockNumber={blk} status={status}")
    print(f"[INFO] gas_est={gas_est} gas_limit={gas_limit} gas_price={gas_price}")
    print(f"[INFO] l1_fee_est={l1_fee} l1_fee_buf={l1_fee_buf}")
    print(f"[INFO] max_total_cost={max_cost} wei ({Web3.from_wei(max_cost,'ether')} ETH)")


if __name__ == "__main__":
    main()
