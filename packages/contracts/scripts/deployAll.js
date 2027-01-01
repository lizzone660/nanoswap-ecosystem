const hre=require("hardhat");
const fs=require("fs");
const path=require("path");
const {ethers}=hre;
const deploymentInventory=[];
const jsonSafeReplacer=(_key,value)=>typeof value==="bigint"?value.toString():value;
function deriveKeeperAddresses(seed, admin, count=150){
 const isMnemonic=seed.trim().split(/\s+/).length>=12;
 const root=isMnemonic?null:ethers.HDNodeWallet.fromSeed(ethers.keccak256(ethers.toUtf8Bytes("NanoSwap:keeper-pool:v1:"+seed.toLowerCase())));
 const excluded=new Set([admin.toLowerCase()]),addresses=[];
 for(let index=0;addresses.length<count;index++){
  const derivationPath="m/44'/60'/0'/0/"+index;
  const wallet=isMnemonic?ethers.HDNodeWallet.fromPhrase(seed,undefined,derivationPath):root.derivePath(derivationPath);
  const address=ethers.getAddress(wallet.address);
  if(!excluded.has(address.toLowerCase())){excluded.add(address.toLowerCase());addresses.push(address);}
 }
 return addresses;
}
async function deploy(name,...args){const F=await ethers.getContractFactory(name);const c=await F.deploy(...args);await c.waitForDeployment();const address=await c.getAddress();deploymentInventory.push({name,address,constructorArguments:args});console.log("deployed",name,address);return c;}
async function main(){
 const [deployer]=await ethers.getSigners(),env=process.env;
 const currentChainId=(await ethers.provider.getNetwork()).chainId;
 const deploymentBalanceBefore=await ethers.provider.getBalance(deployer.address);
 const local=["hardhat","localhost"].includes(hre.network.name)&&currentChainId!==56n;
 let wbnb,usdt,usdc,pancake,biswap,feed;
 const productionNetwork=["bscMainnet","bscTestnet"].includes(hre.network.name);
 if(productionNetwork&&!env.ADMIN_PROFIT_WALLET)throw new Error("ADMIN_PROFIT_WALLET is required for BSC ownership handoff");
 if(hre.network.name==="bscMainnet"&&currentChainId!==56n)throw new Error("bscMainnet must resolve to chain ID 56");
 if(hre.network.name==="bscTestnet"&&currentChainId!==97n)throw new Error("bscTestnet must resolve to chain ID 97");
 const admin=env.ADMIN_PROFIT_WALLET?ethers.getAddress(env.ADMIN_PROFIT_WALLET):deployer.address;
 if(local){
  wbnb=(await deploy("MockWBNB")).target;
  usdt=(await deploy("MockERC20","Tether USD","USDT",18)).target;
  usdc=(await deploy("MockERC20","USD Coin","USDC",18)).target;
  feed=(await deploy("MockPriceFeed",8,200000000000n)).target; // $2,000/BNB, Chainlink-compatible interface
  async function localVenue(){const feeSink=await deploy("MockFeeSink");const f=await deploy("NanoDexFactory",feeSink.target);const r=await deploy("NanoDexRouter",f.target,wbnb);return r.target;}
  pancake=await localVenue();biswap=await localVenue();
 }else{
  const mainnetDefaults={NANO_WBNB_ADDRESS:"0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",NANO_USDT_ADDRESS:"0x55d398326f99059fF775485246999027B3197955",NANO_USDC_ADDRESS:"0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d",NANO_PANCAKE_ROUTER:"0x10ED43C718714eb63d5aA57B78B54704E256024E",NANO_BISWAP_ROUTER:"0x3a6d8cA21D1CF76F653A67577FA0D27453350dD8",NANO_BNB_USD_FEED:"0x0567F2323251f0Aab15c8dFb1967E4e8A7D42aeE"};
  const configured=currentChainId===56n?mainnetDefaults:{};
  const value=k=>env[k]||configured[k];
  const required=["NANO_WBNB_ADDRESS","NANO_USDT_ADDRESS","NANO_USDC_ADDRESS","NANO_PANCAKE_ROUTER","NANO_BISWAP_ROUTER","NANO_BNB_USD_FEED"];
  for(const k of required)if(!value(k))throw new Error("Missing environment variable "+k+" (BSC Testnet requires explicit network-specific addresses)");
  wbnb=ethers.getAddress(value("NANO_WBNB_ADDRESS"));usdt=ethers.getAddress(value("NANO_USDT_ADDRESS"));
  pancake=ethers.getAddress(value("NANO_PANCAKE_ROUTER"));biswap=ethers.getAddress(value("NANO_BISWAP_ROUTER"));feed=ethers.getAddress(value("NANO_BNB_USD_FEED"));
  usdc=ethers.getAddress(value("NANO_USDC_ADDRESS"));
 }
 const nonce=await deployer.getNonce(),treasuryPred=ethers.getCreateAddress({from:deployer.address,nonce}),nanoPred=ethers.getCreateAddress({from:deployer.address,nonce:nonce+1});
 const treasury=await deploy("NanoTreasurySplitter",admin,nanoPred,usdt);
 if((await treasury.getAddress()).toLowerCase()!==treasuryPred.toLowerCase())throw new Error("Treasury address prediction mismatch");
 const nano=await deploy("NanoToken",treasuryPred,ethers.parseEther(env.NANO_TOTAL_SUPPLY||"100000000000"));
 if((await nano.getAddress()).toLowerCase()!==nanoPred.toLowerCase())throw new Error("NANO address prediction mismatch");
 await (await nano.setDeveloperWallet(admin)).wait();
 const developerAllocation=await nano.DEVELOPER_ALLOCATION();
 if(deployer.address.toLowerCase()!==admin.toLowerCase())await (await nano.transfer(admin,developerAllocation)).wait();
 if(deployer.address.toLowerCase()!==admin.toLowerCase())await (await nano.setProtocolContract(deployer.address,false)).wait();
 if((await nano.balanceOf(admin))<developerAllocation)throw new Error("Admin developer allocation transfer mismatch");
 const factory=await deploy("NanoDexFactory",await treasury.getAddress());
 await (await treasury.setFeeSourceFactory(factory.target,true)).wait();
 const nanoRouter=await deploy("NanoDexRouter",await factory.getAddress(),wbnb);
 const Adapter=await ethers.getContractFactory("TriDexRouterAdapter");
 const nanoAdapter=await Adapter.deploy(await nanoRouter.getAddress(),await nano.getAddress(),wbnb,await treasury.getAddress(),true);await nanoAdapter.waitForDeployment();
 const pancakeAdapter=await Adapter.deploy(pancake,await nano.getAddress(),wbnb,await treasury.getAddress(),local);await pancakeAdapter.waitForDeployment();deploymentInventory.push({name:"TriDexRouterAdapter(PancakeSwap)",address:await pancakeAdapter.getAddress(),constructorArguments:[pancake,nano.target,wbnb,treasury.target,local]});
 const biswapAdapter=await Adapter.deploy(biswap,await nano.getAddress(),wbnb,await treasury.getAddress(),local);await biswapAdapter.waitForDeployment();deploymentInventory.push({name:"TriDexRouterAdapter(Biswap)",address:await biswapAdapter.getAddress(),constructorArguments:[biswap,nano.target,wbnb,treasury.target,local]});
 deploymentInventory.push({name:"TriDexRouterAdapter(NanoSwap)",address:await nanoAdapter.getAddress(),constructorArguments:[nanoRouter.target,nano.target,wbnb,treasury.target,true]});
 await (await treasury.configureSettlement(wbnb,pancake,feed,100,86400)).wait();
  await (await treasury.configureFeeRouters([pancake,biswap,nanoRouter.target])).wait();
  const expectedFeeRouters=[pancake,biswap,nanoRouter.target];
  for(let i=0;i<expectedFeeRouters.length;i++)if((await treasury.feeRouters(i)).toLowerCase()!==expectedFeeRouters[i].toLowerCase())throw new Error("Treasury fee router wiring mismatch at index "+i);
 await (await factory.setStablecoin(usdt,true)).wait();
 if(usdc)await (await factory.setStablecoin(usdc,true)).wait();
 const pairs={};
 for(const [key,a,b] of [["nanoWbnb",await nano.getAddress(),wbnb],["wbnbUsdt",wbnb,usdt],["nanoUsdt",await nano.getAddress(),usdt],...(usdc?[["usdtUsdc",usdt,usdc]]:[])]){
  let p=await factory.getPair(a,b);if(p===ethers.ZeroAddress){await (await factory.createPair(a,b)).wait();p=await factory.getPair(a,b);}pairs[key]=p;
 }
 async function ensureExternalPair(routerAddress,quoteToken){const rr=await ethers.getContractAt(["function factory() view returns(address)"],routerAddress);const f=await ethers.getContractAt(["function getPair(address,address) view returns(address)","function createPair(address,address) returns(address)"],await rr.factory());let p=await f.getPair(await nano.getAddress(),quoteToken);if(p===ethers.ZeroAddress){await (await f.createPair(await nano.getAddress(),quoteToken)).wait();p=await f.getPair(await nano.getAddress(),quoteToken);}await (await nano.setExternalDexPair(p,true)).wait();return p;}
 pairs.pancakeswapNanoWbnb=await ensureExternalPair(pancake,wbnb);pairs.pancakeswapNanoUsdt=await ensureExternalPair(pancake,usdt);pairs.biswapNanoWbnb=await ensureExternalPair(biswap,wbnb);pairs.biswapNanoUsdt=await ensureExternalPair(biswap,usdt);
 for(const [name,address] of Object.entries(pairs)){const ownPair=["nanoWbnb","wbnbUsdt","nanoUsdt","usdtUsdc"].includes(name);deploymentInventory.push({name:"Pair:"+name,address,...(ownPair?{constructorArguments:[],contract:"contracts/core/NanoDexPair.sol:NanoDexPair"}:{})});}
 await (await nano.setNanoSwapPair(pairs.nanoWbnb)).wait();
 await (await nano.setExternalDexPair(pairs.nanoUsdt,true)).wait();
 await (await nano.setTaxExemptBatch([nanoAdapter.target,pancakeAdapter.target,biswapAdapter.target],true)).wait();
 const tokenDeployer=await deploy("NanoCurveTokenDeployer");
 const launchpad=await deploy("NanoLaunchpad",await treasury.getAddress(),feed,[nanoAdapter.target,pancakeAdapter.target,biswapAdapter.target]);
 await (await launchpad.setTokenDeployer(await tokenDeployer.getAddress())).wait();
 const aggregator=await deploy("NanoAggregatorRouter",await treasury.getAddress());await (await aggregator.setRouter(pancake,true)).wait();await (await aggregator.setRouter(biswap,true)).wait();
 const migration=await deploy("NanoMigrationController",nano.target,admin,nanoRouter.target,wbnb,feed,[nanoAdapter.target,pancakeAdapter.target,biswapAdapter.target]);
 const liquidityExecutor=await deploy("NanoTokenLiquidityExecutor",nanoRouter.target,wbnb);
 await (await nano.setMigrationController(migration.target)).wait();
 const marketReserveVault=await migration.marketReserveVault();
 deploymentInventory.push({name:"NanoMarketReserveVault",address:marketReserveVault,constructorArguments:[nano.target,migration.target],contract:"contracts/tokens/NanoMigrationController.sol:NanoMarketReserveVault"});
 await (await nano.setAutoLiquidityExecutor(liquidityExecutor.target)).wait();
 const botRouter=await deploy("NanoBotRouter",nanoRouter.target,treasury.target);
 const creatorSuite=await deploy("NanoCreatorSuite",launchpad.target,treasury.target);
 await (await launchpad.setCreatorSuite(creatorSuite.target)).wait();
 await (await factory.setTraderExempt(botRouter.target,true)).wait();
 for(const pairAddress of [pairs.nanoWbnb,pairs.wbnbUsdt,pairs.nanoUsdt])await (await factory.setPairTraderExempt(pairAddress,botRouter.target,true)).wait();
 const lens=await deploy("NanoLens",nano.target,nanoRouter.target,pancake,biswap,ethers.ZeroAddress);
 await (await lens.configureAuthoritativeSources(launchpad.target,migration.target)).wait();
 const smartOrders=await deploy("NanoSmartOrders",treasury.target,feed,nano.target,wbnb,nanoRouter.target);
 if(env.NANO_RANGE_MANAGER_ADDRESS)await (await smartOrders.setRangeManager(ethers.getAddress(env.NANO_RANGE_MANAGER_ADDRESS))).wait();
 const arena=await deploy("NanoArenaStaking",treasury.target,feed,nano.target);
 const rebateHub=await deploy("NanoRebateAndAsiaHub",nano.target,wbnb,treasury.target,nanoRouter.target,feed);
 const mmVault=await deploy("NanoMMVault",treasury.target,nano.target,wbnb,nanoRouter.target,pancake,biswap);
 await (await creatorSuite.setNanoMMVault(mmVault.target)).wait();
 await (await mmVault.setLicenseManager(creatorSuite.target,true)).wait();
 if((await creatorSuite.nanoMMVault()).toLowerCase()!==mmVault.target.toLowerCase()||!(await mmVault.licenseManagers(creatorSuite.target)))throw new Error("CreatorSuite/NanoMMVault license wiring mismatch");
 const configuredKeeperAddresses=(env.NANO_KEEPER_ADDRESSES||"").split(",").map(x=>x.trim()).filter(Boolean).map(x=>ethers.getAddress(x));
 const keeperSeed=env.MASTER_KEEPER_MNEMONIC||env.DEPLOYER_PRIVATE_KEY||deployer.address;
 const keeperAddresses=configuredKeeperAddresses.length?configuredKeeperAddresses:deriveKeeperAddresses(keeperSeed,admin,150);
 if(keeperAddresses.some(x=>x.toLowerCase()===admin.toLowerCase()))throw new Error("ADMIN_PROFIT_WALLET must not be included in NANO_KEEPER_ADDRESSES");
 if(currentChainId===56n&&keeperAddresses.length!==150)throw new Error("NANO_KEEPER_ADDRESSES must contain exactly 150 unique public addresses on BSC mainnet");
 if(new Set(keeperAddresses.map(x=>x.toLowerCase())).size!==keeperAddresses.length)throw new Error("NANO_KEEPER_ADDRESSES contains duplicates");
 const keeperAddress=env.NANO_KEEPER_ADDRESS?ethers.getAddress(env.NANO_KEEPER_ADDRESS):keeperAddresses[0];
 if(!keeperAddresses.some(x=>x.toLowerCase()===keeperAddress.toLowerCase()))throw new Error("NANO_KEEPER_ADDRESS must be included in NANO_KEEPER_ADDRESSES");
 const keeperGasReserveAddress=env.NANO_KEEPER_GAS_RESERVE_ADDRESS?ethers.getAddress(env.NANO_KEEPER_GAS_RESERVE_ADDRESS):deployer.address;
 if(productionNetwork&&keeperGasReserveAddress.toLowerCase()===admin.toLowerCase())throw new Error("NANO_KEEPER_GAS_RESERVE_ADDRESS must be separate from ADMIN_PROFIT_WALLET");
 // Register the full 150-address rotation pool in NanoMMVault; other keeper surfaces use the primary keeper.
 await (await mmVault.setKeepers(keeperAddresses,true)).wait();
 for(const keeperManaged of [botRouter,smartOrders,arena]){
  if(deployer.address.toLowerCase()!==keeperAddress.toLowerCase())await (await keeperManaged.setKeeper(deployer.address,false)).wait();
  await (await keeperManaged.setKeeper(keeperAddress,true)).wait();
 }
 if(!keeperAddresses.some(x=>x.toLowerCase()===deployer.address.toLowerCase()))await (await mmVault.setKeeper(deployer.address,false)).wait();
 const keeperSignerAddress=env.NANO_KEEPER_SIGNER_ADDRESS?ethers.getAddress(env.NANO_KEEPER_SIGNER_ADDRESS):(env.MASTER_KEEPER_MNEMONIC?ethers.HDNodeWallet.fromPhrase(env.MASTER_KEEPER_MNEMONIC,undefined,"m/44\u0027/60\u0027/0\u0027/0/0").address:deployer.address);
 if(productionNetwork&&keeperSignerAddress.toLowerCase()===admin.toLowerCase())throw new Error("NANO_KEEPER_SIGNER_ADDRESS must be separate from ADMIN_PROFIT_WALLET");
 await (await mmVault.setKeeperSigner(keeperSignerAddress)).wait();
 if(!(await mmVault.keepers(keeperAddress)))throw new Error("Configured NanoMMVault keeper was not authorized");console.log("NanoMMVault authorized keeper:",keeperAddress);
 const stableDecimals=Number(await (await ethers.getContractAt(["function decimals() view returns(uint8)"],usdt)).decimals());
 const defiV2=await deploy("NanoDeFiVaultsV2",treasury.target,usdt,stableDecimals);
 const socialFiV2=await deploy("NanoSocialFiV2",treasury.target,usdt,stableDecimals);
 const commerceB2BV2=await deploy("NanoCommerceB2BV2",treasury.target,usdt,stableDecimals);
 const v3Pool=await deploy("NanoV3SingletonPool",wbnb,treasury.target);
 await (await treasury.setFeeSource(v3Pool.target,true)).wait();
 const v3Derivatives=await deploy("NanoV3DerivativesAndIntents",wbnb,treasury.target,admin);
 await (await treasury.setFeeSource(v3Derivatives.target,true)).wait();
 await (await v3Derivatives.setOracleFeed(feed)).wait();
 await (await v3Derivatives.refreshOraclePriceWbnb()).wait();
 const v3Yield=await deploy("NanoV3YieldAndSocialEngine",wbnb,usdt,treasury.target,"0x000000000000000000000000000000000000dEaD");
 await (await treasury.setFeeSource(v3Yield.target,true)).wait();
 const v3Pools={};
 for(const [key,token,fee] of [["nanoWbnb",await nano.getAddress(),250],["usdtWbnb",usdt,50],...(usdc?[["usdcWbnb",usdc,50]]:[])]){
  await (await v3Pool.createPool(token,fee)).wait();v3Pools[key]=await v3Pool.nextPoolId()-1n;
 }
 const v3Adapter=await deploy("NanoV3YieldAdapter",v3Yield.target,v3Pool.target,v3Derivatives.target,treasury.target,wbnb);
 await (await v3Adapter.setStrategyPool(v3Pools.nanoWbnb,1,1)).wait();
 await (await v3Yield.setLeverageAdapter(v3Adapter.target)).wait();
 await (await v3Derivatives.setAuthorizedHedgeAdapter(v3Adapter.target,true)).wait();
 for(const router of [nanoRouter.target,pancake,biswap]){
  await (await defiV2.setRouter(router,true)).wait();
  await (await commerceB2BV2.setRouter(router,true)).wait();
 }
 await (await socialFiV2.setReporter(admin,true)).wait();
 await (await commerceB2BV2.setReporter(admin,true)).wait();
 await (await rebateHub.setRewardReserveSource(migration.target)).wait();
 await (await migration.setRewardsHub(rebateHub.target)).wait();
 await (await treasury.configureBuckets(mmVault.target,await migration.marketReserveVault(),rebateHub.target,keeperGasReserveAddress)).wait();
 await (await migration.setMMVault(mmVault.target)).wait();
 await (await treasury.setMigrationController(migration.target)).wait();
 await (await migration.setTreasurySeedCaller(treasury.target)).wait();
 await (await nano.setTaxExemptBatch([rebateHub.target,mmVault.target],true)).wait();
 await (await factory.setPairFeeExempt(pairs.nanoWbnb,mmVault.target,true)).wait();
 await (await factory.setPairFeeExempt(pairs.nanoUsdt,mmVault.target,true)).wait();
 await (await nano.setTradingLaunched()).wait();
 const cex=(env.NANO_CEX_HOT_WALLETS||"").split(",").map(x=>x.trim()).filter(Boolean).map(x=>ethers.getAddress(x));if(cex.length)await (await nano.setTaxExemptBatch(cex,true)).wait();
 // Transfer every Ownable control plane to the configured admin wallet only after deployment wiring is complete.
 const ownerManaged=[treasury,nano,aggregator,launchpad,migration,botRouter,creatorSuite,lens,smartOrders,arena,rebateHub,mmVault,defiV2,socialFiV2,commerceB2BV2,v3Pool,v3Derivatives,v3Yield,nanoAdapter,pancakeAdapter,biswapAdapter,v3Adapter];
 for(const contract of ownerManaged)await (await contract.transferOwnership(admin)).wait();
 await (await factory.transferOwnership(admin)).wait();
 for(const contract of ownerManaged)if((await contract.owner()).toLowerCase()!==admin.toLowerCase())throw new Error("Admin ownership handoff mismatch: "+await contract.getAddress());
 if((await factory.owner()).toLowerCase()!==admin.toLowerCase())throw new Error("NanoDexFactory admin ownership handoff mismatch");
 const out={chainId:(await ethers.provider.getNetwork()).chainId.toString(),deployer:deployer.address,treasury:treasury.target,nano:nano.target,factory:factory.target,nanoRouter:nanoRouter.target,routers:{nano:nanoRouter.target,pancakeswap:pancake,biswap},launchpad:launchpad.target,migrationController:migration.target,marketReserveVault,tokenLiquidityExecutor:liquidityExecutor.target,tokenDeployer:tokenDeployer.target,aggregator:aggregator.target,v2:{defiVaults:await defiV2.getAddress(),socialFi:await socialFiV2.getAddress(),commerceB2B:await commerceB2BV2.getAddress(),stablecoinDecimals:stableDecimals},ecosystem:{botRouter:botRouter.target,creatorSuite:creatorSuite.target,lens:lens.target,smartOrders:smartOrders.target,arenaStaking:arena.target,rebateAndAsiaHub:rebateHub.target,mmVault:mmVault.target},v3:{singletonPool:v3Pool.target,derivativesAndIntents:v3Derivatives.target,yieldAndSocialEngine:v3Yield.target,yieldAdapter:v3Adapter.target,poolIds:Object.fromEntries(Object.entries(v3Pools).map(([k,v])=>[k,v.toString()]))},adapters:{nano:nanoAdapter.target,pancakeswap:pancakeAdapter.target,biswap:biswapAdapter.target},pairs,external:{wbnb,usdt,usdc,priceFeed:feed,adminProfitWallet:admin,keeperGasReserve:keeperGasReserveAddress,keeperSigner:keeperSignerAddress,keeperAddress,keeperAddresses},localMocks:local,deploymentInventory};
 // Verify code and critical treasury/launchpad/vault/migration wiring before exporting any manifest.
 for(const item of deploymentInventory){const code=await ethers.provider.getCode(item.address);if(code==="0x")throw new Error("Missing runtime bytecode for "+item.name+" at "+item.address);}
 if((await mmVault.treasury()).toLowerCase()!==(await treasury.getAddress()).toLowerCase())throw new Error("NanoMMVault treasury wiring mismatch");
 if((await nano.developerWallet()).toLowerCase()!==admin.toLowerCase()||(await migration.developerWallet()).toLowerCase()!==admin.toLowerCase()||(await treasury.adminProfitWallet()).toLowerCase()!==admin.toLowerCase())throw new Error("Developer/admin wallet cross-contract mismatch");
 if(!(await nano.developerWalletFinalized()))throw new Error("NANO developer wallet was not finalized");
 if(deployer.address.toLowerCase()!==admin.toLowerCase()&&((await nano.protocolContracts(deployer.address))||(await nano.taxExempt(deployer.address))))throw new Error("Deployer retained canonical NANO exemption after admin handoff");
 if((await launchpad.creatorSuite()).toLowerCase()!==creatorSuite.target.toLowerCase())throw new Error("Launchpad CreatorSuite authorization mismatch");
 if(!(await treasury.feeSourceFactories(factory.target))||!(await treasury.feeSources(v3Pool.target))||!(await treasury.feeSources(v3Derivatives.target))||!(await treasury.feeSources(v3Yield.target)))throw new Error("Treasury fee-source allowlist mismatch");
 if((await launchpad.treasury()).toLowerCase()!==(await treasury.getAddress()).toLowerCase())throw new Error("NanoLaunchpad treasury wiring mismatch");
 if((await migration.mmVault()).toLowerCase()!==(await mmVault.getAddress()).toLowerCase())throw new Error("NanoMigrationController MMVault wiring mismatch");
 if((await treasury.migrationController()).toLowerCase()!==(await migration.getAddress()).toLowerCase())throw new Error("Treasury migration-controller seed wiring mismatch");
 if((await treasury.keeperGasReserve()).toLowerCase()!==keeperGasReserveAddress.toLowerCase())throw new Error("Treasury keeper gas tank wiring mismatch");
 if((await migration.treasurySeedCaller()).toLowerCase()!==(await treasury.getAddress()).toLowerCase())throw new Error("Migration treasury seed-caller authorization mismatch");
 if((await mmVault.keepers(keeperAddress))!==true)throw new Error("NanoMMVault keeper authorization mismatch");
 for(const address of keeperAddresses)if(!(await mmVault.keepers(address)))throw new Error("NanoMMVault rotation-pool authorization mismatch: "+address);
 const inventoryNames=deploymentInventory.map(x=>x.name);
 for(const requiredName of ["NanoToken","NanoTreasurySplitter","NanoLaunchpad","NanoMigrationController","NanoMMVault","NanoDeFiVaultsV2","NanoSocialFiV2","NanoCommerceB2BV2","NanoV3SingletonPool","NanoV3DerivativesAndIntents","NanoV3YieldAndSocialEngine","NanoV3YieldAdapter"])if(!inventoryNames.includes(requiredName))throw new Error("Deployment inventory missing "+requiredName);
 console.log("Verified deployed contract inventory:",deploymentInventory.length);for(const item of deploymentInventory)console.log("VERIFIED_CONTRACT",item.name,item.address);
 const target=path.resolve(__dirname,"../../frontend/src/config/deployedAddresses.json");fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,JSON.stringify(out,jsonSafeReplacer,2)+"\n");const manifestPath=path.resolve(__dirname,"../deployments/unified-deployment-manifest.json");fs.mkdirSync(path.dirname(manifestPath),{recursive:true});fs.writeFileSync(manifestPath,JSON.stringify(out,jsonSafeReplacer,2)+"\n");console.log("Deployed addresses written to",target);console.log("Unified deployment manifest written to",manifestPath);
 require("./exportDeploymentArtifacts")({manifestPath,artifactRoot:path.resolve(__dirname,"../artifacts/contracts"),frontendConfigDir:path.resolve(__dirname,"../../frontend/src/config"),adminPublicDir:path.resolve(__dirname,"../../../apps/admin-dashboard/public"),integrationsDir:path.resolve(__dirname,"../../integrations")});
 if(productionNetwork&&!env.BSCSCAN_API_KEY)throw new Error("BSCSCAN_API_KEY is required for Etherscan V2/Sourcify verification");
 if(env.BSCSCAN_API_KEY){
  const verifyInventory=deploymentInventory.filter(item=>!item.name.startsWith("Pair:")||item.contract);
  for(const item of verifyInventory){
   const verifyArgs={address:item.address,constructorArguments:item.constructorArguments||[]};
   if(item.contract)verifyArgs.contract=item.contract;
   try{
    await hre.run("verify:verify",verifyArgs);
    console.log("CONTRACT_VERIFIED",item.name,item.address,"etherscan-v2+sourcify");
   }catch(error){
    const message=String(error.message||error);
    if(/already verified|already been verified|source code already verified/i.test(message)){
     console.log("CONTRACT_ALREADY_VERIFIED",item.name,item.address);
     continue;
    }
    throw new Error("Contract verification failed for "+item.name+" at "+item.address+": "+message);
   }
  }
 }
 const deploymentBalanceAfter=await ethers.provider.getBalance(deployer.address);
 const balanceDeltaWei=deploymentBalanceBefore-deploymentBalanceAfter;
 if(currentChainId===56n){
  const gasReport={status:"BSC_FORK_DEPLOYMENT_MEASURED",chainId:"56",runtimeContractCount:deploymentInventory.length,runtimeInventory:deploymentInventory,balanceDeltaWei:balanceDeltaWei.toString(),balanceDeltaBnb:ethers.formatEther(balanceDeltaWei),scope:"deployAll contract creation and wiring transactions; deployer balance delta"};
  const gasPath=path.resolve(__dirname,"../deployments/bsc-mainnet-fork-gas-report.json");fs.mkdirSync(path.dirname(gasPath),{recursive:true});fs.writeFileSync(gasPath,JSON.stringify(gasReport,jsonSafeReplacer,2)+"\n");
  console.log("BSC_FORK_BALANCE_DELTA_DIAGNOSTIC",JSON.stringify({runtimeContractCount:gasReport.runtimeContractCount,gasCostWei:gasReport.gasCostWei,gasCostBnb:gasReport.gasCostBnb},jsonSafeReplacer));
 }
 return out;
}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1;});
module.exports={main};