#!/usr/bin/env python3
"""NanoSwap SocialFi event relay and authenticated webhook receiver.

Read-only chain monitoring. The bot never signs transactions or moves user funds.
Secrets are read from environment variables and are never included in logs.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.error import URLError
from urllib.request import Request, urlopen

LOG = logging.getLogger("nanoswap.social")
EVENT_ABI = [
    {"anonymous":False,"inputs":[{"indexed":True,"name":"id","type":"uint256"},{"indexed":True,"name":"creator","type":"address"},{"indexed":False,"name":"externalRef","type":"bytes32"}],"name":"SocialLaunchCreated","type":"event"},
    {"anonymous":False,"inputs":[{"indexed":True,"name":"id","type":"uint256"},{"indexed":True,"name":"organizer","type":"address"}],"name":"TournamentCreated","type":"event"},
    {"anonymous":False,"inputs":[{"indexed":True,"name":"id","type":"uint256"},{"indexed":True,"name":"entrant","type":"address"},{"indexed":False,"name":"netPrizeContribution","type":"uint256"},{"indexed":False,"name":"fee","type":"uint256"}],"name":"TournamentJoined","type":"event"},
    {"anonymous":False,"inputs":[{"indexed":True,"name":"roomId","type":"uint256"},{"indexed":True,"name":"provider","type":"address"}],"name":"SignalRoomCreated","type":"event"},
    {"anonymous":False,"inputs":[{"indexed":True,"name":"roomId","type":"uint256"},{"indexed":True,"name":"subscriber","type":"address"},{"indexed":False,"name":"validUntil","type":"uint64"},{"indexed":False,"name":"fee","type":"uint256"}],"name":"SignalSubscribed","type":"event"},
    {"anonymous":False,"inputs":[{"indexed":True,"name":"id","type":"uint256"},{"indexed":True,"name":"buyer","type":"address"},{"indexed":True,"name":"seller","type":"address"},{"indexed":False,"name":"quoteAmount","type":"uint256"},{"indexed":False,"name":"tokenAmount","type":"uint256"}],"name":"OtcOpened","type":"event"},
    {"anonymous":False,"inputs":[{"indexed":True,"name":"id","type":"uint256"},{"indexed":True,"name":"buyer","type":"address"},{"indexed":True,"name":"seller","type":"address"}],"name":"OtcReleased","type":"event"},
    {"anonymous":False,"inputs":[{"indexed":True,"name":"id","type":"uint256"},{"indexed":True,"name":"payer","type":"address"},{"indexed":True,"name":"payee","type":"address"},{"indexed":False,"name":"amount","type":"uint256"},{"indexed":False,"name":"end","type":"uint64"}],"name":"StreamCreated","type":"event"},
    {"anonymous":False,"inputs":[{"indexed":True,"name":"id","type":"uint256"},{"indexed":True,"name":"payee","type":"address"},{"indexed":False,"name":"amount","type":"uint256"}],"name":"StreamWithdrawn","type":"event"},
]
EVENT_NAMES = {entry["name"] for entry in EVENT_ABI}
DB_PATH = os.getenv("SOCIAL_BOT_DB", "social-launch-events.sqlite3")
CURSOR_PATH = Path(os.getenv("SOCIAL_BOT_CURSOR_FILE", ".social-bot-cursor.json"))


def _db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=15)
    conn.execute("CREATE TABLE IF NOT EXISTS events (event_key TEXT PRIMARY KEY, event_name TEXT NOT NULL, payload TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0)")
    conn.commit()
    return conn


def dispatch(payload: dict[str, Any]) -> bool:
    endpoint = os.getenv("SOCIAL_WEBHOOK_URL", "").strip()
    if not endpoint:
        LOG.info("Event stored; SOCIAL_WEBHOOK_URL is not configured.")
        return False
    body = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode()
    req = Request(endpoint, data=body, headers={"Content-Type": "application/json", "X-Nano-Event": str(payload.get("event", "unknown"))}, method="POST")
    for attempt in range(4):
        try:
            with urlopen(req, timeout=10) as response:
                if 200 <= response.status < 300:
                    return True
                raise RuntimeError(f"Webhook returned HTTP {response.status}")
        except (URLError, TimeoutError, RuntimeError) as exc:
            if attempt == 3:
                LOG.warning("Webhook delivery failed after retries: %s", type(exc).__name__)
                return False
            time.sleep(2 ** attempt)
    return False


def persist_and_dispatch(event_key: str, event_name: str, payload: dict[str, Any]) -> None:
    with _db() as conn:
        conn.execute("INSERT OR IGNORE INTO events(event_key,event_name,payload) VALUES(?,?,?)", (event_key, event_name, json.dumps(payload, sort_keys=True)))
        row = conn.execute("SELECT delivered FROM events WHERE event_key=?", (event_key,)).fetchone()
    if row and row[0]:
        return
    if dispatch(payload):
        with _db() as conn:
            conn.execute("UPDATE events SET delivered=1 WHERE event_key=?", (event_key,))


def handle_inbound(payload: dict[str, Any]) -> dict[str, Any]:
    event_name = str(payload.get("event", "")).strip()
    if event_name not in EVENT_NAMES and event_name not in {"launch.announcement", "launch.update"}:
        raise ValueError("Unsupported social event")
    return {"event": event_name, "source": "authenticated-webhook", "payload": payload.get("payload", {}), "receivedAt": int(time.time())}


class WebhookHandler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/webhook":
            self.send_error(404)
            return
        secret = os.getenv("NANO_SOCIAL_WEBHOOK_SECRET", "")
        supplied = self.headers.get("X-Nano-Webhook-Secret", "")
        if not secret or not hmac.compare_digest(secret.encode(), supplied.encode()):
            self.send_error(401)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if size <= 0 or size > 65536:
                self.send_error(413)
                return
            payload = json.loads(self.rfile.read(size))
            normalized = handle_inbound(payload)
            key = hashlib.sha256(json.dumps(normalized, sort_keys=True).encode()).hexdigest()
            persist_and_dispatch(key, normalized["event"], normalized)
            response = json.dumps({"accepted": True, "eventId": key}).encode()
            self.send_response(202)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(response)))
            self.end_headers()
            self.wfile.write(response)
        except (ValueError, json.JSONDecodeError):
            self.send_error(400, "Invalid event payload")

    def log_message(self, fmt: str, *args: Any) -> None:
        LOG.info("webhook request %s", self.command)


def serve_webhooks() -> None:
    host = os.getenv("SOCIAL_BOT_BIND", "127.0.0.1")
    port = int(os.getenv("SOCIAL_BOT_PORT", "8787"))
    ThreadingHTTPServer((host, port), WebhookHandler).serve_forever()


def watch_chain() -> None:
    try:
        from web3 import Web3
    except ImportError as exc:
        raise SystemExit("Install packages/bots/requirements.txt to enable chain watching") from exc
    rpc = os.getenv("BSC_RPC_URL", "").strip()
    address = os.getenv("NANO_SOCIALFI_V2_ADDRESS", "").strip()
    if not rpc or not address:
        raise SystemExit("BSC_RPC_URL and NANO_SOCIALFI_V2_ADDRESS are required")
    web3 = Web3(Web3.HTTPProvider(rpc, request_kwargs={"timeout": 15}))
    if not web3.is_connected():
        raise SystemExit("BSC RPC connection failed")
    contract = web3.eth.contract(address=Web3.to_checksum_address(address), abi=EVENT_ABI)
    cursor = json.loads(CURSOR_PATH.read_text()) if CURSOR_PATH.exists() else {"block": int(os.getenv("SOCIAL_BOT_START_BLOCK", "0"))}
    event_topics = {Web3.keccak(text=f'{e["name"]}({",".join(i["type"] for i in e["inputs"])})').hex(): e["name"] for e in EVENT_ABI}
    while True:
        latest = web3.eth.block_number
        start = int(cursor["block"]) + 1
        if latest >= start:
            logs = web3.eth.get_logs({"address": contract.address, "fromBlock": start, "toBlock": latest})
            for raw in logs:
                topic = raw["topics"][0].hex()
                name = event_topics.get(topic)
                if not name:
                    continue
                decoded = getattr(contract.events, name)().process_log(raw)
                args = dict(decoded["args"])
                payload = {"event": name, "args": {k: (v.hex() if isinstance(v, (bytes, bytearray)) else str(v) if isinstance(v, int) else v) for k, v in args.items()}, "blockNumber": raw["blockNumber"], "transactionHash": raw["transactionHash"].hex(), "logIndex": raw["logIndex"]}
                key = f'{payload["transactionHash"]}:{payload["logIndex"]}'
                persist_and_dispatch(key, name, payload)
            cursor["block"] = latest
            CURSOR_PATH.write_text(json.dumps(cursor))
        time.sleep(float(os.getenv("SOCIAL_BOT_POLL_SECONDS", "3")))


def main() -> None:
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("webhook", "watch"))
    args = parser.parse_args()
    logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(message)s")
    if args.mode == "webhook":
        serve_webhooks()
    else:
        watch_chain()


if __name__ == "__main__":
    main()
