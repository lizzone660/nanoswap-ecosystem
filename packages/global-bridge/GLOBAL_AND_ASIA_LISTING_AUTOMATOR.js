#!/usr/bin/env node
"use strict";
const fs=require("fs");
const path=require("path");
const configPath=process.argv[2]||process.env.NANO_LISTING_CONFIG||"nanoswap.listing.config.json";
if(!fs.existsSync(configPath))throw new Error("Provide a JSON config path or NANO_LISTING_CONFIG.");
const c=JSON.parse(fs.readFileSync(configPath,"utf8"));
const required=["chainId","tokenAddress","symbol","name","decimals","logoURI"];
for(const k of required)if(c[k]===undefined||c[k]===null||c[k]==="")throw new Error("Missing config field: "+k);
if(!/^0x[a-fA-F0-9]{40}$/.test(c.tokenAddress))throw new Error("Invalid tokenAddress");
const now=new Date().toISOString();
const token={chainId:Number(c.chainId),address:c.tokenAddress,symbol:c.symbol,name:c.name,decimals:Number(c.decimals),logoURI:c.logoURI};
const list={name:"NanoSwap Token List",timestamp:now,version:{major:1,minor:0,patch:0},keywords:["nanoswap","nano","bnb-chain","defi"],tokens:[token],logoURI:c.logoURI};
const providers=["1inch","LI.FI","OpenOcean","DexScreener","Ave.ai","GMGN.ai","TokenPocket","Bitget Wallet","Binance Web3","OKX Web3"];
const payloads=providers.map(provider=>({provider,chainId:token.chainId,token,project:{name:"NanoSwap",website:c.website||"",whitepaper:c.whitepaper||"",explorer:c.explorer||"",contact:c.contact||""},submission:{status:"prepared_not_submitted",note:"Review the provider's current listing criteria and submit through its official portal/API."}}));
const out=path.resolve(c.outputDir||".");fs.mkdirSync(out,{recursive:true});
fs.writeFileSync(path.join(out,"nanoswap.tokenlist.json"),JSON.stringify(list,null,2)+"\n");
fs.writeFileSync(path.join(out,"registry-submissions.json"),JSON.stringify({generatedAt:now,network:token.chainId===56?"BSC Mainnet":"Chain "+token.chainId,submissions:payloads},null,2)+"\n");
console.log("Generated nanoswap.tokenlist.json and registry-submissions.json in "+out);
