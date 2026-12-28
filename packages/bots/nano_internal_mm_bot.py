#!/usr/bin/env python3
"""NanoSwap internal market-maker: CurveBoosterMode pre-launch, Tri-DEX best-venue execution post-launch.

Execution is dry-run by default. Use --execute only after configuring the keeper signer,
funding the ephemeral keeper pool, and reviewing the route/amount limits.
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import time
from typing import Any

from generate_keeper_wallets import (
    active_keeper_count,
    gas_scaled_pacing_seconds,
    load_env_file,
    load_queue,
    mode_for_market,
    next_keeper_index,
    save_queue,
)

LOG = logging.getLogger("nanoswap.mm")
ERC20_ABI = [
    {"type":"function","name":"balanceOf","stateMutability":"view","inputs":[{"name":"account","type":"address"}],"outputs":[{"type":"uint256"}]}
]
TOKEN_ABI = [
    {"type":"function","name":"tradingLaunched","stateMutability":"view","inputs":[],"outputs":[{"type":"bool"}]}
]
ROUTER_ABI = [
    {"type":"function","name":"getAmountsOut","stateMutability":"view","inputs":[{"name":"amountIn","type":"uint256"},{"name":"path","type":"address[]"}],"outputs":[{"type":"uint256[]"}]}
]
VAULT_ABI = [
    {"type":"function","name":"keeperSigner","stateMutability":"view","inputs":[],"outputs":[{"type":"address"}]},
    {"type":"function","name":"keeperNonces","stateMutability":"view","inputs":[{"name":"keeper","type":"address"}],"outputs":[{"type":"uint256"}]},
    {"type":"function","name":"executeSignedTriDexArbitrage","stateMutability":"nonpayable","inputs":[{"name":"keeper","type":"address"},{"name":"tokenA","type":"address"},{"name":"tokenB","type":"address"},{"name":"amountIn","type":"uint256"},{"name":"minProfit","type":"uint256"},{"name":"deadline","type":"uint256"},{"name":"nonce","type":"uint256"},{"name":"sig","type":"bytes"}],"outputs":[{"type":"uint256"}]}
]
CURVE_ABI = [
    {"type":"function","name":"buy","stateMutability":"payable","inputs":[{"name":"minNanoOut","type":"uint256"}],"outputs":[{"type":"uint256"}]}
]
ARBITRAGE_TYPES = {
    "EIP712Domain":[{"name":"name","type":"string"},{"name":"version","type":"string"},{"name":"chainId","type":"uint256"},{"name":"verifyingContract","type":"address"}],
    "TriDexArbitrage":[{"name":"keeper","type":"address"},{"name":"tokenA","type":"address"},{"name":"tokenB","type":"address"},{"name":"amountIn","type":"uint256"},{"name":"minProfit","type":"uint256"},{"name":"deadline","type":"uint256"},{"name":"nonce","type":"uint256"}]
}
REBALANCE_TYPES = {
    "EIP712Domain":[{"name":"name","type":"string"},{"name":"version","type":"string"},{"name":"chainId","type":"uint256"},{"name":"verifyingContract","type":"address"}],
    "Rebalance":[{"name":"keeper","type":"address"},{"name":"router","type":"address"},{"name":"tokenIn","type":"address"},{"name":"tokenOut","type":"address"},{"name":"amountIn","type":"uint256"},{"name":"minOut","type":"uint256"},{"name":"deadline","type":"uint256"},{"name":"nonce","type":"uint256"}]
}


def connect():
    try:
        from web3 import Web3
    except ImportError as exc:
        raise SystemExit("Install packages/bots/requirements.txt") from exc
    rpc=os.getenv("BSC_RPC_URL","").strip()
    if not rpc:
        raise SystemExit("BSC_RPC_URL is required")
    w3=Web3(Web3.HTTPProvider(rpc,request_kwargs={"timeout":20}))
    if not w3.is_connected():
        raise SystemExit("BSC RPC connection failed")
    return w3


def derive_account(mnemonic: str, index: int):
    from eth_account import Account
    Account.enable_unaudited_hdwallet_features()
    return Account.from_mnemonic(mnemonic,account_path=f"m/44'/60'/0'/0/{index}")


def sign_arbitrage(master: Any, chain_id: int, vault: str, message: dict[str, Any]) -> bytes:
    from eth_account.messages import encode_typed_data
    typed={"types":ARBITRAGE_TYPES,"primaryType":"TriDexArbitrage","domain":{"name":"NanoMMVault","version":"1","chainId":chain_id,"verifyingContract":vault},"message":message}
    return master.sign_message(encode_typed_data(full_message=typed)).signature


def sign_rebalance(master: Any, chain_id: int, vault: str, message: dict[str, Any]) -> bytes:
    from eth_account.messages import encode_typed_data
    typed={
        "types":REBALANCE_TYPES,
        "primaryType":"Rebalance",
        "domain":{"name":"NanoMMVault","version":"1","chainId":chain_id,"verifyingContract":vault},
        "message":message
    }
    return master.sign_message(encode_typed_data(full_message=typed)).signature


def signed_send(w3, account, function, value: int = 0):
    tx=function.build_transaction({
        "from":account.address,
        "nonce":w3.eth.get_transaction_count(account.address),
        "chainId":w3.eth.chain_id,
        "gasPrice":w3.eth.gas_price,
        "value":value,
    })
    tx["gas"]=int(w3.eth.estimate_gas(tx)*1.20)
    signed=account.sign_transaction(tx)
    raw=getattr(signed,"raw_transaction",getattr(signed,"rawTransaction",None))
    tx_hash=w3.eth.send_raw_transaction(raw)
    return w3.eth.wait_for_transaction_receipt(tx_hash)


def run_once(w3, mnemonic: str, execute: bool, available_gas_usd: float) -> dict[str, Any]:
    from web3 import Web3
    token_address=Web3.to_checksum_address(os.environ["NANO_TOKEN_ADDRESS"])
    token=w3.eth.contract(address=token_address,abi=TOKEN_ABI)
    launched=bool(token.functions.tradingLaunched().call())
    mode=mode_for_market(launched)
    active=active_keeper_count(available_gas_usd)
    index,state=next_keeper_index(load_queue(),active)
    save_queue(state)
    keeper=derive_account(mnemonic,index)
    master=derive_account(mnemonic,0)
    result={"mode":mode,"keeperIndex":index,"keeper":keeper.address,"activeCount":active,"pacingSeconds":gas_scaled_pacing_seconds(available_gas_usd),"executed":False}

    if not launched:
        controller_address=os.getenv("NANO_MIGRATION_CONTROLLER_ADDRESS","").strip()
        if not controller_address:
            result["reason"]="NANO_MIGRATION_CONTROLLER_ADDRESS not configured"
            return result
        controller=w3.eth.contract(address=Web3.to_checksum_address(controller_address),abi=CURVE_ABI)
        value=int(os.getenv("CURVE_BOOSTER_BNB_WEI","1000000000000000"))
        result.update({"action":"curve_booster_buy","bnbWei":value,"feePolicy":"on-chain 1% curve fee: 30% NanoMMVault / 70% developer"})
        if execute:
            receipt=signed_send(w3,keeper,controller.functions.buy(0),value=value)
            result.update({"executed":True,"transactionHash":receipt.transactionHash.hex(),"blockNumber":receipt.blockNumber})
        return result

    vault_address=Web3.to_checksum_address(os.environ["NANO_MM_VAULT_ADDRESS"])
    vault=w3.eth.contract(address=vault_address,abi=VAULT_ABI)
    if vault.functions.keeperSigner().call().lower()!=master.address.lower():
        raise RuntimeError("NanoMMVault keeperSigner does not match mnemonic account index 0")
    token_in=Web3.to_checksum_address(os.getenv("KEEPER_TOKEN_IN",os.environ["NANO_TOKEN_ADDRESS"]))
    token_out=Web3.to_checksum_address(os.getenv("KEEPER_TOKEN_OUT",os.environ["NANO_WBNB_ADDRESS"]))
    amount=int(os.getenv("KEEPER_MAX_SWAP_AMOUNT","0"))
    if amount<=0:
        amount=w3.eth.contract(address=token_in,abi=ERC20_ABI).functions.balanceOf(vault_address).call()
    if amount<=0:
        result["reason"]="NanoMMVault has no configured input-token balance"
        return result
    router_values=[
        ("nano",os.getenv("NANO_NANOSWAP_ROUTER","")),
        ("pancakeswap",os.getenv("NANO_PANCAKE_ROUTER","")),
        ("biswap",os.getenv("NANO_BISWAP_ROUTER","")),
    ]
    venues=[]
    path=[token_in,token_out]
    for name,address in router_values:
        if not address:
            continue
        router_address=Web3.to_checksum_address(address)
        try:
            router=w3.eth.contract(address=router_address,abi=ROUTER_ABI)
            buy_quote=router.functions.getAmountsOut(amount,path).call()[-1]
            venues.append((name,router_address,router,buy_quote))
        except Exception as exc:
            LOG.warning("Venue quote failed venue=%s error=%s",name,type(exc).__name__)
    if not venues:
        result["reason"]="No DEX venue returned a valid buy quote"
        return result
    best_buy=max(venues,key=lambda item:item[3])
    best_buy_out=best_buy[3]
    reverse_path=[token_out,token_in]
    sell_quotes=[]
    for name,address,router,_ in venues:
        try:
            sell_quote=router.functions.getAmountsOut(best_buy_out,reverse_path).call()[-1]
            sell_quotes.append((sell_quote,name,address))
        except Exception as exc:
            LOG.warning("Reverse venue quote failed venue=%s error=%s",name,type(exc).__name__)
    if not sell_quotes:
        result["reason"]="No DEX venue returned a valid reverse quote"
        return result
    best_sell=max(sell_quotes,key=lambda item:item[0])
    min_profit=max(1,amount*int(os.getenv("KEEPER_MIN_PROFIT_BPS","25"))//10_000)
    if best_sell[0] < amount+min_profit:
        result.update({"reason":"No profitable cross-DEX round trip","bestBuyVenue":best_buy[0],"bestSellVenue":best_sell[1],"estimatedProfit":best_sell[0]-amount})
        return result
    deadline=int(time.time())+180
    nonce=vault.functions.keeperNonces(keeper.address).call()
    message={"keeper":keeper.address,"tokenA":token_in,"tokenB":token_out,"amountIn":amount,"minProfit":min_profit,"deadline":deadline,"nonce":nonce}
    signature=sign_arbitrage(master,w3.eth.chain_id,vault_address,message)
    result.update({"action":"signed_tri_dex_arbitrage","buyVenue":best_buy[0],"sellVenue":best_sell[1],"amountIn":amount,"quotedBuyOut":best_buy_out,"quotedSellOut":best_sell[0],"minProfit":min_profit,"nonce":nonce})
    if execute:
        receipt=signed_send(w3,keeper,vault.functions.executeSignedTriDexArbitrage(keeper.address,token_in,token_out,amount,min_profit,deadline,nonce,signature))
        result.update({"executed":True,"transactionHash":receipt.transactionHash.hex(),"blockNumber":receipt.blockNumber})
    return result


def main() -> None:
    load_env_file()
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--execute",action="store_true",help="submit a transaction; default is dry-run")
    parser.add_argument("--loop",action="store_true",help="repeat until interrupted")
    parser.add_argument("--gas-usd",type=float,default=float(os.getenv("AVAILABLE_GAS_USD","0.30")))
    args=parser.parse_args()
    mnemonic=os.getenv("MASTER_KEEPER_MNEMONIC","").strip()
    if not mnemonic:
        raise SystemExit("MASTER_KEEPER_MNEMONIC is required in .env/environment")
    w3=connect()
    while True:
        result=run_once(w3,mnemonic,args.execute,args.gas_usd)
        LOG.info("keeper_cycle %s",json.dumps(result,sort_keys=True))
        if not args.loop:
            break
        time.sleep(result["pacingSeconds"])


if __name__=="__main__":
    logging.basicConfig(level=os.getenv("LOG_LEVEL","INFO"),format="%(asctime)s %(levelname)s %(message)s")
    main()
