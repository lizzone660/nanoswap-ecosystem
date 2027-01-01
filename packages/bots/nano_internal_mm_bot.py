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
    queue_lock,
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
    {"type":"function","name":"keepers","stateMutability":"view","inputs":[{"name":"keeper","type":"address"}],"outputs":[{"type":"bool"}]},
    {"type":"function","name":"strategies","stateMutability":"view","inputs":[{"name":"user","type":"address"},{"name":"token","type":"address"}],"outputs":[{"name":"wbnbBalance","type":"uint256"},{"name":"tokenInventory","type":"uint256"},{"name":"costBasisWbnb","type":"uint256"},{"name":"realizedProfit","type":"uint256"},{"name":"purchasedTokenInventory","type":"uint256"},{"name":"active","type":"bool"},{"name":"licensedTier","type":"uint8"}]},
    {"type":"function","name":"executeStrategyTrade","stateMutability":"nonpayable","inputs":[{"name":"user","type":"address"},{"name":"token","type":"address"},{"name":"router","type":"address"},{"name":"buy","type":"bool"},{"name":"amountIn","type":"uint256"},{"name":"minOut","type":"uint256"}],"outputs":[{"type":"uint256"}]},
    {"type":"event","name":"StrategyConfigured","anonymous":false,"inputs":[{"indexed":true,"name":"user","type":"address"},{"indexed":true,"name":"token","type":"address"},{"indexed":false,"name":"licensedTier","type":"uint8"},{"indexed":false,"name":"active","type":"bool"}]}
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
    with queue_lock():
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
    if not vault.functions.keepers(keeper.address).call():
        raise RuntimeError(f"Selected keeper {keeper.address} is not authorized in NanoMMVault")
    from_block=int(os.getenv("NANO_MM_VAULT_DEPLOY_BLOCK","0"))
    configured=vault.events.StrategyConfigured().get_logs(from_block=from_block,to_block="latest")
    # Latest event per (owner, token) is the source of discovery; the mapping is authoritative.
    latest={}
    for event in configured:
        owner=Web3.to_checksum_address(event["args"]["user"])
        ca=Web3.to_checksum_address(event["args"]["token"])
        latest[(owner,ca)]=event["args"]
    strategies=[]
    for (owner,ca),_event in latest.items():
        ledger=vault.functions.strategies(owner,ca).call()
        wbnb_balance,token_inventory,_basis,_profit,_purchased,is_active,tier=ledger
        if is_active and tier>0 and (wbnb_balance>0 or token_inventory>0):
            strategies.append((owner,ca,int(wbnb_balance),int(token_inventory),int(tier)))
    if not strategies:
        result["reason"]="No active funded (user, token) strategies discovered from vault events"
        return result
    # Deterministic rotation across discovered customer strategies; the keeper queue is independently randomized.
    strategy_index=(int(time.time())//max(1,int(result["pacingSeconds"])))%len(strategies)
    owner,token_ca,wbnb_balance,token_inventory,tier=strategies[strategy_index]
    routers=[(name,Web3.to_checksum_address(address)) for name,address in [
        ("nano",os.getenv("NANO_NANOSWAP_ROUTER","")),
        ("pancakeswap",os.getenv("NANO_PANCAKE_ROUTER","")),
        ("biswap",os.getenv("NANO_BISWAP_ROUTER",""))] if address]
    wbnb=Web3.to_checksum_address(os.environ["NANO_WBNB_ADDRESS"])
    buy=wbnb_balance>0 and (token_inventory==0 or os.getenv("KEEPER_PREFER_BUY","0")=="1")
    token_in,token_out=(wbnb,token_ca) if buy else (token_ca,wbnb)
    available=wbnb_balance if buy else token_inventory
    amount_cap=int(os.getenv("KEEPER_MAX_SWAP_AMOUNT","0"))
    amount=min(available,amount_cap) if amount_cap>0 else available
    if amount<=0:
        result["reason"]="Selected strategy has no spendable balance"
        return result
    quotes=[]
    for name,address in routers:
        try:
            router=w3.eth.contract(address=address,abi=ROUTER_ABI)
            quoted=int(router.functions.getAmountsOut(amount,[token_in,token_out]).call()[-1])
            quotes.append((quoted,name,address))
        except Exception as exc:
            LOG.warning("Strategy quote failed venue=%s error=%s",name,type(exc).__name__)
    if not quotes:
        result["reason"]="No DEX venue returned a valid strategy quote"
        return result
    quoted,name,router_address=max(quotes,key=lambda row:row[0])
    slippage_bps=int(os.getenv("KEEPER_SLIPPAGE_BPS","100"))
    min_out=quoted*(10_000-slippage_bps)//10_000
    result.update({"action":"isolated_strategy_buy" if buy else "isolated_strategy_sell","strategyOwner":owner,"token":token_ca,"licensedTier":tier,"router":router_address,"amountIn":amount,"quotedOut":quoted,"minOut":min_out,"discoveredStrategies":len(strategies)})
    if execute:
        receipt=signed_send(w3,keeper,vault.functions.executeStrategyTrade(owner,token_ca,router_address,buy,amount,min_out))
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
