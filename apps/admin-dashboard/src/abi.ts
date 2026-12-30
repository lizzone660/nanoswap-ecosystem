export const treasuryAbi = [
 {type:"function",name:"adminProfitWallet",stateMutability:"view",inputs:[],outputs:[{type:"address"}]},
 {type:"function",name:"wbnb",stateMutability:"view",inputs:[],outputs:[{type:"address"}]},
 {type:"function",name:"devAccruedWbnb",stateMutability:"view",inputs:[],outputs:[{type:"uint256"}]},
 {type:"function",name:"ecosystemAccruedWbnb",stateMutability:"view",inputs:[],outputs:[{type:"uint256"}]},
 {type:"function",name:"devAccruedUsdE8",stateMutability:"view",inputs:[],outputs:[{type:"uint256"}]},
 {type:"function",name:"ecosystemAccruedUsdE8",stateMutability:"view",inputs:[],outputs:[{type:"uint256"}]},
 {type:"function",name:"nanoMMVault",stateMutability:"view",inputs:[],outputs:[{type:"address"}]},
 {type:"function",name:"liquidityBuybackReserve",stateMutability:"view",inputs:[],outputs:[{type:"address"}]},
 {type:"function",name:"asiaRebateHub",stateMutability:"view",inputs:[],outputs:[{type:"address"}]},
 {type:"function",name:"keeperGasReserve",stateMutability:"view",inputs:[],outputs:[{type:"address"}]},
 {type:"function",name:"claimDevRevenue",stateMutability:"nonpayable",inputs:[],outputs:[]},
 {type:"function",name:"checkAndSweep",stateMutability:"nonpayable",inputs:[],outputs:[]},
 {type:"event",name:"LedgerCredited",inputs:[{indexed:true,name:"source",type:"address"},{indexed:true,name:"asset",type:"address"},{indexed:false,name:"amount",type:"uint256"},{indexed:false,name:"wbnbReceived",type:"uint256"},{indexed:false,name:"devShare",type:"uint256"},{indexed:false,name:"ecosystemShare",type:"uint256"}]},
 {type:"event",name:"DevPaid",inputs:[{indexed:true,name:"recipient",type:"address"},{indexed:false,name:"wbnbAmount",type:"uint256"},{indexed:false,name:"usdE8",type:"uint256"},{indexed:false,name:"automatic",type:"bool"}]},
 {type:"event",name:"EcosystemSwept",inputs:[{indexed:false,name:"totalWbnb",type:"uint256"},{indexed:false,name:"allocations",type:"uint256[4]"}]}
] as const;
export const erc20Abi=[{type:"function",name:"balanceOf",stateMutability:"view",inputs:[{name:"account",type:"address"}],outputs:[{type:"uint256"}]},{type:"function",name:"symbol",stateMutability:"view",inputs:[],outputs:[{type:"string"}]}] as const;
export const pairAbi=[{type:"function",name:"getReserves",stateMutability:"view",inputs:[],outputs:[{type:"uint112"},{type:"uint112"},{type:"uint32"}]},{type:"function",name:"token0",stateMutability:"view",inputs:[],outputs:[{type:"address"}]},{type:"function",name:"token1",stateMutability:"view",inputs:[],outputs:[{type:"address"}]}] as const;

export const priceFeedAbi=[{type:"function",name:"latestRoundData",stateMutability:"view",inputs:[],outputs:[{type:"uint80"},{type:"int256"},{type:"uint256"},{type:"uint256"},{type:"uint80"}]},{type:"function",name:"decimals",stateMutability:"view",inputs:[],outputs:[{type:"uint8"}]}] as const;
