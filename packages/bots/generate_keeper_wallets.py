#!/usr/bin/env python3
"""Derive a 150-address BIP-44 keeper pool without writing private keys to disk."""
from __future__ import annotations

import argparse
import fcntl
import contextlib
import json
import os
import secrets
from pathlib import Path
from typing import Any

POOL_SIZE = 150
QUEUE_FILE = Path(os.getenv("KEEPER_QUEUE_FILE", ".keeper-queue.json"))
LOCK_FILE = Path(os.getenv("KEEPER_LOCK_FILE", str(QUEUE_FILE) + ".lock"))
ADDRESS_FILE = Path(os.getenv("KEEPER_ADDRESS_FILE", "keeper-wallet-addresses.json"))


def load_env_file(path: Path = Path(".env")) -> None:
    if not path.exists():
        return
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


def active_keeper_count(available_gas_usd: float) -> int:
    return max(1, min(POOL_SIZE, int(max(0.0, available_gas_usd) / 0.30)))


def fisher_yates(values: list[int]) -> list[int]:
    shuffled = list(values)
    for i in range(len(shuffled) - 1, 0, -1):
        j = secrets.randbelow(i + 1)
        shuffled[i], shuffled[j] = shuffled[j], shuffled[i]
    return shuffled


def next_keeper_index(state: dict[str, Any] | None = None, active_count: int = POOL_SIZE) -> tuple[int, dict[str, Any]]:
    state = state or {}
    active_count = max(1, min(POOL_SIZE, int(active_count)))
    queue = state.get("queue", [])
    cursor = int(state.get("cursor", 0))
    if len(queue) != active_count or int(state.get("activeCount", 0)) != active_count or cursor >= active_count:
        queue = fisher_yates(list(range(active_count)))
        cursor = 0
    index = int(queue[cursor])
    state = {"queue": queue, "cursor": cursor + 1, "activeCount": active_count, "cycle": int(state.get("cycle", 0)) + (1 if cursor == 0 else 0)}
    return index, state


def mode_for_market(trading_launched: bool) -> str:
    return "TRI_DEX_ARBITRAGE" if trading_launched else "CURVE_BOOSTER_MODE"


def gas_scaled_pacing_seconds(available_gas_usd: float) -> float:
    # Each active keeper is budgeted at $0.30; greater available gas budget permits tighter pacing.
    return max(0.25, min(60.0, 0.30 / max(0.30, available_gas_usd)))


def derive_pool(mnemonic: str, count: int = POOL_SIZE) -> list[dict[str, str]]:
    try:
        from eth_account import Account
    except ImportError as exc:
        raise RuntimeError("Install eth-account from packages/bots/requirements.txt") from exc
    Account.enable_unaudited_hdwallet_features()
    wallets = []
    for index in range(count):
        account = Account.from_mnemonic(mnemonic, account_path=f"m/44'/60'/0'/0/{index}")
        wallets.append({"index": index, "path": f"m/44'/60'/0'/0/{index}", "address": account.address})
    return wallets


def sign_keeper_action(mnemonic: str, index: int, typed_data: dict[str, Any]) -> str:
    from eth_account import Account
    from eth_account.messages import encode_typed_data
    Account.enable_unaudited_hdwallet_features()
    account = Account.from_mnemonic(mnemonic, account_path=f"m/44'/60'/0'/0/{index}")
    signed = Account.sign_message(encode_typed_data(full_message=typed_data), private_key=account.key)
    return signed.signature.hex()


def load_queue() -> dict[str, Any]:
    return json.loads(QUEUE_FILE.read_text()) if QUEUE_FILE.exists() else {}


def save_queue(state: dict[str, Any]) -> None:
    temporary = QUEUE_FILE.with_suffix(QUEUE_FILE.suffix + ".tmp")
    temporary.write_text(json.dumps(state))
    temporary.replace(QUEUE_FILE)


@contextlib.contextmanager
def queue_lock():
    """Serialize keeper rotation across processes; release automatically on exit/crash."""
    LOCK_FILE.parent.mkdir(parents=True, exist_ok=True)
    with LOCK_FILE.open("a+") as handle:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gas-usd", type=float, default=float(os.getenv("AVAILABLE_GAS_USD", "0.30")))
    parser.add_argument("--next", action="store_true", help="consume and print the next keeper index")
    parser.add_argument("--addresses", action="store_true", help="write only public addresses to the pool file")
    args = parser.parse_args()
    load_env_file()
    mnemonic = os.getenv("MASTER_KEEPER_MNEMONIC", "").strip()
    if not mnemonic:
        raise SystemExit("MASTER_KEEPER_MNEMONIC is missing from .env/environment; no wallet data written")
    if args.addresses:
        pool = derive_pool(mnemonic)
        ADDRESS_FILE.write_text(json.dumps(pool, indent=2) + "\n")
        print(json.dumps({"walletCount": len(pool), "addressFile": str(ADDRESS_FILE), "privateKeysWritten": False}))
    if args.next:
        with queue_lock():
            index, state = next_keeper_index(load_queue(), active_keeper_count(args.gas_usd))
            save_queue(state)
        print(json.dumps({"keeperIndex": index, "activeCount": active_keeper_count(args.gas_usd), "pacingSeconds": gas_scaled_pacing_seconds(args.gas_usd), "mode": mode_for_market(os.getenv("TRADING_LAUNCHED", "false").lower() == "true")}))


if __name__ == "__main__":
    main()
