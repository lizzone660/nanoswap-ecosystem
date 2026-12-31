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
 {type:"function",name:"migrationController",stateMutability:"view",inputs:[],outputs:[{type:"address"}]},
 {type:"function",name:"feeSources",stateMutability:"view",inputs:[{name:"source",type:"address"}],outputs:[{type:"bool"}]},
 {type:"function",name:"feeSourceFactories",stateMutability:"view",inputs:[{name:"factory",type:"address"}],outputs:[{type:"bool"}]},
 {type:"function",name:"setFeeSource",stateMutability:"nonpayable",inputs:[{name:"source",type:"address"},{name:"allowed",type:"bool"}],outputs:[]},
 {type:"function",name:"setFeeSourceFactory",stateMutability:"nonpayable",inputs:[{name:"factory",type:"address"},{name:"allowed",type:"bool"}],outputs:[]},
 {type:"function",name:"autoSeedAccumulatorWbnb",stateMutability:"view",inputs:[],outputs:[{type:"uint256"}]},
 {type:"function",name:"autoSeedUsdE8",stateMutability:"view",inputs:[],outputs:[{type:"uint256"}]},
 {type:"function",name:"AUTO_SEED_BATCH_USD_E8",stateMutability:"view",inputs:[],outputs:[{type:"uint256"}]},
 {type:"function",name:"AUTO_SEED_CAP_USD_E8",stateMutability:"view",inputs:[],outputs:[{type:"uint256"}]},
 {type:"event",name:"AutoSeedExecuted",inputs:[{indexed:true,name:"recipient",type:"address"},{indexed:false,name:"bnbAmount",type:"uint256"},{indexed:false,name:"cumulativeUsdE8",type:"uint256"},{indexed:false,name:"nanoOut",type:"uint256"}]},
 {type:"function",name:"claimDevRevenue",stateMutability:"nonpayable",inputs:[],outputs:[]},
 {type:"function",name:"checkAndSweep",stateMutability:"nonpayable",inputs:[],outputs:[]},
 {type:"event",name:"LedgerCredited",inputs:[{indexed:true,name:"source",type:"address"},{indexed:true,name:"asset",type:"address"},{indexed:false,name:"amount",type:"uint256"},{indexed:false,name:"wbnbReceived",type:"uint256"},{indexed:false,name:"devShare",type:"uint256"},{indexed:false,name:"ecosystemShare",type:"uint256"}]},
 {type:"event",name:"DevPaid",inputs:[{indexed:true,name:"recipient",type:"address"},{indexed:false,name:"wbnbAmount",type:"uint256"},{indexed:false,name:"usdE8",type:"uint256"},{indexed:false,name:"automatic",type:"bool"}]},
 {type:"event",name:"EcosystemSwept",inputs:[{indexed:false,name:"totalWbnb",type:"uint256"},{indexed:false,name:"allocations",type:"uint256[4]"}]}
] as const;
export const erc20Abi=[{type:"function",name:"balanceOf",stateMutability:"view",inputs:[{name:"account",type:"address"}],outputs:[{type:"uint256"}]},{type:"function",name:"symbol",stateMutability:"view",inputs:[],outputs:[{type:"string"}]},{type:"function",name:"decimals",stateMutability:"view",inputs:[],outputs:[{type:"uint8"}]}] as const;
export const pairAbi=[{type:"function",name:"getReserves",stateMutability:"view",inputs:[],outputs:[{type:"uint112"},{type:"uint112"},{type:"uint32"}]},{type:"function",name:"token0",stateMutability:"view",inputs:[],outputs:[{type:"address"}]},{type:"function",name:"token1",stateMutability:"view",inputs:[],outputs:[{type:"address"}]},{type:"event",name:"Swap",inputs:[{indexed:true,name:"sender",type:"address"},{indexed:true,name:"input",type:"address"},{indexed:false,name:"amountIn",type:"uint256"},{indexed:false,name:"amountOut",type:"uint256"},{indexed:true,name:"to",type:"address"},{indexed:false,name:"fee",type:"uint256"}]}] as const;
export const launchpadAbi=[{type:"function",name:"creatorSuite",stateMutability:"view",inputs:[],outputs:[{type:"address"}]},{type:"function",name:"setCreatorSuite",stateMutability:"nonpayable",inputs:[{name:"suite",type:"address"}],outputs:[]},{type:"function",name:"PROMO_COUNT",stateMutability:"view",inputs:[],outputs:[{type:"uint256"}]},{type:"function",name:"PROMO_MIN_INITIAL_BUY_USD_E8",stateMutability:"view",inputs:[],outputs:[{type:"uint256"}]},{type:"function",name:"MIN_DEV_BUY_USD_E8",stateMutability:"view",inputs:[],outputs:[{type:"uint256"}]},{type:"function",name:"minimumPromoDevBuyWei",stateMutability:"view",inputs:[],outputs:[{type:"uint256"}]},{type:"function",name:"minimumDevBuyWei",stateMutability:"view",inputs:[],outputs:[{type:"uint256"}]},{type:"function",name:"createTokenWithDexSelection",stateMutability:"payable",inputs:[{type:"string"},{type:"string"},{type:"uint256"},{type:"uint16"},{type:"uint16"},{type:"uint16"},{type:"uint8"}],outputs:[{type:"address"},{type:"address"}]},{type:"function",name:"createTokenForWithDexMask",stateMutability:"payable",inputs:[{type:"address"},{type:"string"},{type:"string"},{type:"uint256"},{type:"uint16"},{type:"uint16"},{type:"uint16"},{type:"uint8"}],outputs:[{type:"address"},{type:"address"}]},{type:"event",name:"CurveCreated",inputs:[{indexed:true,name:"creator",type:"address"},{indexed:true,name:"token",type:"address"},{indexed:false,name:"curve",type:"address"},{indexed:false,name:"index",type:"uint256"},{indexed:false,name:"promo",type:"bool"}]},{type:"event",name:"TokenLaunched",inputs:[{indexed:true,name:"creator",type:"address"},{indexed:true,name:"token",type:"address"},{indexed:true,name:"curve",type:"address"},{indexed:false,name:"index",type:"uint256"},{indexed:false,name:"promo",type:"bool"},{indexed:false,name:"platformUrl",type:"string"}]}] as const;
export const curveAbi=[{type:"event",name:"Bought",inputs:[{indexed:true,name:"buyer",type:"address"},{indexed:false,name:"bnbIn",type:"uint256"},{indexed:false,name:"tokensOut",type:"uint256"},{indexed:false,name:"fee",type:"uint256"}]},{type:"event",name:"Sold",inputs:[{indexed:true,name:"seller",type:"address"},{indexed:false,name:"tokensIn",type:"uint256"},{indexed:false,name:"bnbOut",type:"uint256"},{indexed:false,name:"fee",type:"uint256"}]},{type:"event",name:"TradingTaxCollected",inputs:[{indexed:true,name:"pair",type:"address"},{indexed:true,name:"trader",type:"address"},{indexed:false,name:"protocolTax",type:"uint256"},{indexed:false,name:"creatorTax",type:"uint256"},{indexed:false,name:"treasuryRecipient",type:"address"},{indexed:false,name:"creatorRecipient",type:"address"}]},{type:"event",name:"Graduated",inputs:[{indexed:false,name:"feeWei",type:"uint256"},{indexed:false,name:"liquidityWei",type:"uint256"}]}] as const;

export const priceFeedAbi=[{type:"function",name:"latestRoundData",stateMutability:"view",inputs:[],outputs:[{type:"uint80"},{type:"int256"},{type:"uint256"},{type:"uint256"},{type:"uint80"}]},{type:"function",name:"decimals",stateMutability:"view",inputs:[],outputs:[{type:"uint8"}]}] as const;


export const v3PoolAbi=[
 {type:"event",name:"PoolCreated",inputs:[{indexed:true,name:"poolId",type:"uint256"},{indexed:true,name:"token",type:"address"},{indexed:false,name:"fee",type:"uint24"}]},
 {type:"event",name:"Swap",inputs:[{indexed:true,name:"poolId",type:"uint256"},{indexed:true,name:"sender",type:"address"},{indexed:true,name:"recipient",type:"address"},{indexed:false,name:"wbnbForToken",type:"bool"},{indexed:false,name:"amountIn",type:"uint256"},{indexed:false,name:"amountOut",type:"uint256"},{indexed:false,name:"fee",type:"uint256"}]},
 {type:"event",name:"FlashLoan",inputs:[{indexed:true,name:"receiver",type:"address"},{indexed:true,name:"token",type:"address"},{indexed:false,name:"amount",type:"uint256"},{indexed:false,name:"fee",type:"uint256"}]}
] as const;
export const v3DerivativesAbi=[
 {type:"event",name:"IntentFilled",inputs:[{indexed:true,name:"digest",type:"bytes32"},{indexed:true,name:"owner",type:"address"},{indexed:true,name:"solver",type:"address"},{indexed:false,name:"amountIn",type:"uint256"},{indexed:false,name:"amountOut",type:"uint256"},{indexed:false,name:"fee",type:"uint256"}]},
 {type:"event",name:"PositionOpened",inputs:[{indexed:true,name:"key",type:"bytes32"},{indexed:true,name:"trader",type:"address"},{indexed:false,name:"leverage",type:"uint8"},{indexed:false,name:"isLong",type:"bool"},{indexed:false,name:"collateral",type:"uint256"},{indexed:false,name:"notional",type:"uint256"},{indexed:false,name:"fee",type:"uint256"}]},
 {type:"event",name:"WhaleSliceExecuted",inputs:[{indexed:true,name:"id",type:"uint256"},{indexed:false,name:"amount",type:"uint256"},{indexed:false,name:"remaining",type:"uint32"}]}
] as const;
export const v3YieldAbi=[
 {type:"event",name:"VaultDeposit",inputs:[{indexed:true,name:"id",type:"uint256"},{indexed:true,name:"user",type:"address"},{indexed:false,name:"assets",type:"uint256"},{indexed:false,name:"shares",type:"uint256"}]},
 {type:"event",name:"PredictionCreated",inputs:[{indexed:true,name:"id",type:"uint256"},{indexed:false,name:"closesAt",type:"uint64"}]},
 {type:"event",name:"AuctionFilled",inputs:[{indexed:true,name:"id",type:"uint256"},{indexed:true,name:"buyer",type:"address"},{indexed:false,name:"price",type:"uint256"}]},
 {type:"event",name:"GaslessExecuted",inputs:[{indexed:true,name:"user",type:"address"},{indexed:true,name:"relayer",type:"address"},{indexed:true,name:"target",type:"address"},{indexed:false,name:"nonce",type:"uint256"}]},
 {type:"event",name:"FeePaid",inputs:[{indexed:true,name:"source",type:"address"},{indexed:false,name:"amount",type:"uint256"}]}
] as const;
