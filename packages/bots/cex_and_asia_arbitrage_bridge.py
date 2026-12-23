#!/usr/bin/env python3
"""NanoSwap CEX/Asia market monitor. Defaults to dry-run; no keys are required for public ticker reads."""
import json, os, time, logging
from decimal import Decimal
from web3 import Web3
import ccxt

logging.basicConfig(level=os.getenv("LOG_LEVEL","INFO"),format="%(asctime)s %(levelname)s %(message)s")
RPC=os.environ["BSC_RPC_URL"]
ROUTER=Web3.to_checksum_address(os.environ["NANO_ROUTER"])
WBNB=Web3.to_checksum_address(os.environ["WBNB_ADDRESS"])
NANO=Web3.to_checksum_address(os.environ["NANO_ADDRESS"])
CHAIN_ID=int(os.getenv("CHAIN_ID","56"))
POLL_SECONDS=float(os.getenv("POLL_SECONDS","15"))
MIN_EDGE_BPS=Decimal(os.getenv("MIN_EDGE_BPS","100"))
MAX_NOTIONAL_USDT=Decimal(os.getenv("MAX_NOTIONAL_USDT","100"))
DRY_RUN=os.getenv("DRY_RUN","true").lower()!="false"
SYMBOLS=json.loads(os.getenv("CEX_SYMBOLS",'["NANO/USDT"]'))
ROUTER_ABI=[{"inputs":[{"internalType":"uint256","name":"amountIn","type":"uint256"},{"internalType":"address[]","name":"path","type":"address[]"}],"name":"getAmountsOut","outputs":[{"internalType":"uint256[]","name":"amounts","type":"uint256[]"}],"stateMutability":"view","type":"function"}]

w3=Web3(Web3.HTTPProvider(RPC,request_kwargs={"timeout":10}))
if not w3.is_connected(): raise RuntimeError("BSC RPC unavailable")
router=w3.eth.contract(address=ROUTER,abi=ROUTER_ABI)
exchange_names=[x.strip() for x in os.getenv("CCXT_EXCHANGES","binance,okx,bybit").split(",") if x.strip()]
exchanges=[]
for name in exchange_names:
    cls=getattr(ccxt,name,None)
    if cls is None: logging.warning("Unknown ccxt exchange %s",name); continue
    cfg={"enableRateLimit":True}
    key=os.getenv(name.upper()+"_API_KEY"); secret=os.getenv(name.upper()+"_API_SECRET")
    if key and secret: cfg.update(apiKey=key,secret=secret)
    exchanges.append((name,cls(cfg)))

def dex_nano_per_wbnb(amount_wei: int) -> Decimal:
    amounts=router.functions.getAmountsOut(amount_wei,[WBNB,NANO]).call()
    return Decimal(amounts[-1])/Decimal(10**18)/(Decimal(amount_wei)/Decimal(10**18))

def scan():
    # A 0.01 WBNB quote is used for comparable spot-price monitoring; fees/gas/withdrawal costs
    # must be added before any real execution decision.
    dex_ratio=dex_nano_per_wbnb(w3.to_wei("0.01","ether"))
    for name,ex in exchanges:
        for symbol in SYMBOLS:
            try:
                ticker=ex.fetch_ticker(symbol)
                bid=Decimal(str(ticker.get("bid") or 0)); ask=Decimal(str(ticker.get("ask") or 0))
                if bid<=0 or ask<=0: continue
                logging.info("%s %s bid=%s ask=%s dexNanoPerWbnb=%s",name,symbol,bid,ask,dex_ratio)
                # Cross-venue signal only: converting NANO/USDT to WBNB requires a fresh USDT/BNB
                # quote and transfer/withdrawal costs. Do not infer a trade from an incomplete pair.
            except Exception as exc: logging.warning("%s %s: %s",name,symbol,exc)

def main():
    logging.info("NanoSwap Asia/CEX bridge chain=%s dry_run=%s max_notional=%s",CHAIN_ID,DRY_RUN,MAX_NOTIONAL_USDT)
    if not DRY_RUN: raise RuntimeError("Live order execution is intentionally disabled in this scaffold; add reviewed hedging, limits and signing controls first.")
    while True:
        scan(); time.sleep(POLL_SECONDS)

if __name__=="__main__": main()
