"use strict";
const fs=require("node:fs"),path=require("node:path"),hre=require("hardhat"),{spawnSync}=require("node:child_process");
const {ethers}=hre;

const DEPLOYER_ADDRESS=ethers.getAddress("0xC6F6eD4b7B489E1755551F628E02eE90d92C8a2C");
const RECOVERY_WINDOW_START=Math.floor(Date.UTC(2027,0,1,11,12,0)/1000);
const RECOVERY_WINDOW_END=Math.floor(Date.UTC(2027,0,1,11,16,0)/1000);
function encodeConstructorArguments(artifact,args){return new ethers.Interface(artifact.abi).encodeDeploy(args||[]);}
async function findBlockAtTimestamp(provider,timestamp,latestBlock){
 let low=0,high=latestBlock;
 while(low<high){const mid=Math.floor((low+high)/2),b=await provider.getBlock(mid);if(!b)throw Error("BSC RPC returned no block at "+mid);if(Number(b.timestamp)<timestamp)low=mid+1;else high=mid;}
 return low;
}
async function scanCreationTransactions(provider,options={}){
 const deployer=ethers.getAddress(options.deployer||DEPLOYER_ADDRESS).toLowerCase();
 const startTime=Number(options.startTimestamp??RECOVERY_WINDOW_START),endTime=Number(options.endTimestamp??RECOVERY_WINDOW_END);
 if(!Number.isSafeInteger(startTime)||!Number.isSafeInteger(endTime)||startTime>=endTime)throw Error("Invalid bounded recovery timestamp window");
 const latest=await provider.getBlockNumber();
 const startBlock=options.startBlock??await findBlockAtTimestamp(provider,startTime,latest);
 const endBlock=options.endBlock??await findBlockAtTimestamp(provider,endTime,latest);
 if(endBlock<startBlock||endBlock-startBlock>5000)throw Error("Unsafe or unavailable BSC recovery block window: "+startBlock+".."+endBlock);
 const creations=new Map(),seen=[];
 for(let n=startBlock;n<=endBlock;n++){
  const block=await provider.getBlock(n,true);if(!block)throw Error("Missing BSC block "+n);
  for(const tx of block.prefetchedTransactions||block.transactions||[]){
   const from=String(tx.from||"").toLowerCase();if(from!==deployer)continue;
   const hash=tx.hash||tx;
   const txObj=typeof tx==="string"?await provider.getTransaction(tx):tx;
   if(!txObj)throw Error("Unable to load deployer transaction "+hash);
   const record={txHash:txObj.hash,nonce:Number(txObj.nonce),blockNumber:n,from:txObj.from,to:txObj.to||null};
   seen.push(record);
   if(txObj.to!==null&&txObj.to!==undefined)continue;
   const receipt=await provider.getTransactionReceipt(txObj.hash);
   if(!receipt)throw Error("Missing receipt for deployer creation transaction "+txObj.hash);
   if(receipt.contractAddress)creations.set(receipt.contractAddress.toLowerCase(),{txHash:txObj.hash,input:txObj.data,nonce:Number(txObj.nonce),blockNumber:n,creator:txObj.from,type:"direct"});
  }
 }
 seen.sort((a,b)=>a.nonce-b.nonce);
 console.log("RPC_DEPLOYER_SCAN",JSON.stringify({deployer,startBlock,endBlock,startTimestamp:startTime,endTimestamp:endTime,deployerTransactionCount:seen.length,creationTransactionCount:creations.size,nonces:seen.map(x=>x.nonce)}));
 return {creations,transactions:seen,startBlock,endBlock};
}
function walkBuildInfo(root,artifact){
 if(!fs.existsSync(root))throw Error("Hardhat build-info directory missing: "+root);
 for(const name of fs.readdirSync(root)){
  if(!name.endsWith(".json"))continue;
  const full=path.join(root,name);const info=JSON.parse(fs.readFileSync(full,"utf8"));
  if(info.input&&info.output&&info.output.contracts&&info.output.contracts[artifact.sourceName]&&info.output.contracts[artifact.sourceName][artifact.contractName]){
   const input={language:info.input.language,sources:info.input.sources,settings:info.input.settings};
   return {id:path.basename(name,".json"),compilerVersion:info.solcLongVersion||info.solcVersion,input};
  }
 }
 throw Error("No Hardhat build-info entry for "+artifact.sourceName+":"+artifact.contractName);
}
async function submitSourcifyV2(address,artifact,args,creationTxHash,buildInfo){
 const url="https://sourcify.dev/server/v2/verify/56/"+address;
 const body={stdJsonInput:buildInfo.input,compilerVersion:buildInfo.compilerVersion,contractIdentifier:artifact.sourceName+":"+artifact.contractName};
 if(creationTxHash)body.creationTransactionHash=creationTxHash;
 try{
  const response=await fetch(url,{method:"POST",headers:{"content-type":"application/json","user-agent":"NanoSwap-Mainnet-Recovery/1.0 (+https://nanoswapp.netlify.app)"},body:JSON.stringify(body)});
  const payload=await response.json().catch(()=>({message:"non-JSON response"}));
  if(response.status===202)return {status:"submitted",verificationId:payload.verificationId||null,httpStatus:202};
  if(response.status===409||/already verified/i.test(JSON.stringify(payload)))return {status:"already-verified",httpStatus:response.status,detail:payload};
  return {status:"non-fatal-failure",httpStatus:response.status,detail:payload};
 }catch(error){return {status:"non-fatal-failure",detail:String(error.message||error)};}
}
function safeFileName(value){return String(value).replace(/[^a-zA-Z0-9._-]+/g,"_");}

const CONTRACTS=[
["NanoTreasurySplitter","NanoTreasurySplitter"],["NanoToken","NanoToken"],["NanoDexFactory","NanoDexFactory"],["NanoDexRouter","NanoDexRouter"],
["TriDexRouterAdapter(PancakeSwap)","TriDexRouterAdapter"],["TriDexRouterAdapter(Biswap)","TriDexRouterAdapter"],["TriDexRouterAdapter(NanoSwap)","TriDexRouterAdapter"],
["NanoCurveTokenDeployer","NanoCurveTokenDeployer"],["NanoLaunchpad","NanoLaunchpad"],["NanoAggregatorRouter","NanoAggregatorRouter"],
["NanoMigrationController","NanoMigrationController"],["NanoTokenLiquidityExecutor","NanoTokenLiquidityExecutor"],["NanoMarketReserveVault","NanoMarketReserveVault"],
["NanoBotRouter","NanoBotRouter"],["NanoCreatorSuite","NanoCreatorSuite"],["NanoLens","NanoLens"],["NanoSmartOrders","NanoSmartOrders"],
["NanoArenaStaking","NanoArenaStaking"],["NanoRebateAndAsiaHub","NanoRebateAndAsiaHub"],["NanoMMVault","NanoMMVault"],
["NanoDeFiVaultsV2","NanoDeFiVaultsV2"],["NanoSocialFiV2","NanoSocialFiV2"],["NanoCommerceB2BV2","NanoCommerceB2BV2"],
["NanoV3SingletonPool","NanoV3SingletonPool"],["NanoV3DerivativesAndIntents","NanoV3DerivativesAndIntents"],
["NanoV3YieldAndSocialEngine","NanoV3YieldAndSocialEngine"],["NanoV3YieldAdapter","NanoV3YieldAdapter"]
].map(([name,artifactName])=>({name,artifactName}));
const ADDRESSES={
NanoTreasurySplitter:"0x77C55F3366Ec2042a5F2971A2B0f027508E11164",NanoToken:"0x3AE1c22CCf1d572b51610714F2050e2ADeab30E4",
NanoDexFactory:"0x654A6999869CeF78Ab903A934FCEAC7D43f993eB",NanoDexRouter:"0xBFF6a9b960ca821f79379747eB3c8B0A12F3D386",
"TriDexRouterAdapter(PancakeSwap)":"0xc575708aC5E107972eB91d8FfA3Aa415B8EfB9b5","TriDexRouterAdapter(Biswap)":"0xb9bea90Bd5f5cADa20a20512645defa628eE4c64",
"TriDexRouterAdapter(NanoSwap)":"0x2c9106Fb53862cadb520088C56111DEDdf768416",NanoCurveTokenDeployer:"0x90e6D8Df37C26d372Cc6e74208297023e9a4Cc87",
NanoLaunchpad:"0xCC541b50B5525e0f2399679CAEAA41B44aAaf4EB",NanoAggregatorRouter:"0xf7158E96C487234F1D81Ad46D70D444EC9268F60",
NanoMigrationController:"0xD4A54b0077b7e77e8B485d1b33D6bA272eb8Fc1B",NanoTokenLiquidityExecutor:"0x37064BE76577B3653EB313982860D0b6d59Dbcf6",
NanoMarketReserveVault:"0x0dB286BcD31bbf39F63D3A5acF9770A61d352A2F",NanoBotRouter:"0x06cF1602Ca886B7527aE918AC4f1A5fF094BABE6",
NanoCreatorSuite:"0xdE7430D387697eAA427EB7EFd1c3B17EF51ea4Da",NanoLens:"0x1779E786BfF2D33c8e3D049E55E5Fc322E1846CF",
NanoSmartOrders:"0xcEbc217Ff4bEF7A6aB976Ee0e8f63f0A29B91556",NanoArenaStaking:"0x325Ba418f3C14388D39e7D8C706F30f0DDCCA67a",
NanoRebateAndAsiaHub:"0x5A49AaC8fAF69293D27a0706D37848ECc139a21e",NanoMMVault:"0xaF64bffE8Bb4b69b1624246c5435EE4fD599103B",
NanoDeFiVaultsV2:"0x4f6d6f6D1E4256Ed612FD1B9b205CbeF2BAECD0A",NanoSocialFiV2:"0x85B96246f27AA2c58Aab5499980b0A3707F88D2A",
NanoCommerceB2BV2:"0x96a7322F5AA9ffEa39BFE8227BEC1324C0291390",NanoV3SingletonPool:"0x138Bd972Ff01f42C0aB5fd757Cbe40D1b942Cd3e",
NanoV3DerivativesAndIntents:"0x4A83772326bc0E8b0c0Bd70f37f62F345121AA63",NanoV3YieldAndSocialEngine:"0x24D4b992D0C37191715CebB56D5195682F505aF6",
NanoV3YieldAdapter:"0xFd4A8471975664B5869521f260774E010738d892"};
const PAIRS={
nanoWbnb:{address:"0x738d1Dc5950bFa4602d384d7702e092D98a1afc5",classification:"nanoswap-factory"},
wbnbUsdt:{address:"0xE21080F4e6BBfdB3d5806E9834b21601011B7ffB",classification:"nanoswap-factory"},
nanoUsdt:{address:"0xbE369489D8b1FbDC92902904c6fbC9E648e3f3B8",classification:"nanoswap-factory"},
usdtUsdc:{address:"0x8cEC97893162B66b655aF73086D64B3c41E91efD",classification:"nanoswap-factory"},
pancakeswapNanoWbnb:{address:"0xf950b00FC0a782963dc47150502F637F9289d633",classification:"external-dex"},
pancakeswapNanoUsdt:{address:"0xAE80B1eF5641fE0f3DA3f62390Cb1b9A083bFEE8",classification:"external-dex"},
biswapNanoWbnb:{address:"0x9B76661DFC57810cA0E21411CA70BAAe5f5E3080",classification:"external-dex"},
biswapNanoUsdt:{address:"0x44c0cceFd904450af3249d1F14baDEFeb7a8023b",classification:"external-dex"}};
function walkArtifacts(root,out=[]){if(!fs.existsSync(root))return out;for(const e of fs.readdirSync(root,{withFileTypes:true})){const p=path.join(root,e.name);if(e.isDirectory())walkArtifacts(p,out);else if(e.isFile()&&e.name.endsWith(".json")&&!e.name.endsWith(".dbg.json")){const a=JSON.parse(fs.readFileSync(p,"utf8"));if(a.contractName&&a.abi&&a.bytecode)out.push({...a,__path:p});}}return out;}
function matchCreationInput(input,artifact){input=String(input||"").toLowerCase();const bytecode=String(artifact.bytecode||"").toLowerCase();if(!/^0x[0-9a-f]*$/.test(input)||!/^0x[0-9a-f]*$/.test(bytecode)||bytecode==="0x")throw Error("malformed/unlinked creation input or artifact bytecode");if(!input.startsWith(bytecode))return null;const iface=new ethers.Interface(artifact.abi);const encodedArgs="0x"+input.slice(bytecode.length);return Array.from(ethers.AbiCoder.defaultAbiCoder().decode(iface.deploy.inputs,encodedArgs));}
function walkTraceCalls(call,target){if(!call||typeof call!=="object")return null;const t=String(call.type||"").toUpperCase(),to=call.to||call.createdAddress||call.address;if((t==="CREATE"||t==="CREATE2")&&to&&String(to).toLowerCase()===target.toLowerCase()&&call.input)return{input:call.input,type:"internal"};for(const c of call.calls||[]){const m=walkTraceCalls(c,target);if(m)return m;}return null;}
async function getCreationInput(address,record,provider){if(!record)throw Error("Missing RPC creation record: "+address);return record;}
async function verifyOne(address,contract,args){try{await hre.run("verify:verify",{address,contract,constructorArguments:args});console.log("RECOVERY_BSCSCAN_VERIFIED",contract,address);}catch(e){const m=String(e.message||e);if(/already verified|already been verified|source code already verified/i.test(m)){console.log("RECOVERY_BSCSCAN_ALREADY_VERIFIED",contract,address);return;}throw Error("BscScan verification failed for "+address+": "+m);}}
const safe=(_k,v)=>typeof v==="bigint"?v.toString():v;

async function recoverMainnetDeployment(options={}){
 if(process.env.PRIVATE_KEY||process.env.DEPLOYER_PRIVATE_KEY)throw Error("Read-only recovery refuses private-key environment variables");
 const provider=options.provider||ethers.provider,net=await provider.getNetwork();
 if(net.chainId!==56n)throw Error("Expected BSC Mainnet chainId 56, received "+net.chainId);
 const root=options.artifactRoot||path.resolve(__dirname,"../artifacts/contracts");
 const buildInfoRoot=options.buildInfoRoot||path.resolve(__dirname,"../artifacts/build-info");
 const manifestPath=options.manifestPath||path.resolve(__dirname,"../deployments/unified-deployment-manifest.json");
 const all=walkArtifacts(root),byName=new Map();
 for(const artifact of all){if(!byName.has(artifact.contractName))byName.set(artifact.contractName,[]);byName.get(artifact.contractName).push(artifact);}
 const scan=await scanCreationTransactions(provider,options.scan||{}),records=scan.creations,inventory=[];
 const a=n=>ethers.getAddress(ADDRESSES[n]);let deployer=DEPLOYER_ADDRESS;
 for(const item of CONTRACTS){
  const address=ethers.getAddress(ADDRESSES[item.name]),code=await provider.getCode(address);
  if(!code||code==="0x")throw Error("Missing BSC runtime bytecode: "+item.name+" "+address);
  const candidates=byName.get(item.artifactName)||[];
  if(!candidates.length)throw Error("Missing compiled artifact: "+item.artifactName);
  let creation,args,artifact;
  if(item.name==="NanoMarketReserveVault"){
   const parent=inventory.find(x=>x.name==="NanoMigrationController");
   if(!parent)throw Error("NanoMigrationController creation transaction must be recovered before its internal vault");
   artifact=candidates.find(x=>x.sourceName==="contracts/tokens/NanoMigrationController.sol")||candidates[0];
   args=[a("NanoToken"),a("NanoMigrationController")];
   creation={txHash:parent.creationTxHash,nonce:parent.deployerNonce,blockNumber:parent.blockNumber,creator:deployer,type:"internal-create"};
   const encoded=encodeConstructorArguments(artifact,args);
   const decoded=matchCreationInput(artifact.bytecode+encoded.slice(2),artifact);
   if(decoded.length!==args.length||decoded.some((v,i)=>String(v).toLowerCase()!==String(args[i]).toLowerCase()))throw Error("Internal NanoMarketReserveVault constructor argument self-check failed");
  }else{
   creation=await getCreationInput(address,records.get(address.toLowerCase()),provider);
   const matches=[];
   for(const candidate of candidates){const decoded=matchCreationInput(creation.input,candidate);if(decoded!==null)matches.push({artifact:candidate,args:decoded});}
   if(matches.length!==1)throw Error("Expected one RPC creation bytecode/artifact match for "+item.name+"; found "+matches.length);
   ({artifact,args}=matches[0]);
  }
  const buildInfo=walkBuildInfo(buildInfoRoot,artifact);
  const source=artifact.sourceName+":"+artifact.contractName;
  const constructorArgsHex=encodeConstructorArguments(artifact,args);
  inventory.push({name:item.name,address,contract:source,constructorArguments:args,constructorArgsHex,creationTxHash:creation.txHash,creationType:creation.type,deployerNonce:creation.nonce,blockNumber:creation.blockNumber,artifact:path.relative(root,artifact.__path),buildInfoId:buildInfo.id,compilerVersion:buildInfo.compilerVersion});
  console.log("RECOVERED_CONSTRUCTOR",item.name,JSON.stringify(args,safe));
 }
 const pairs={};
 for(const [name,p] of Object.entries(PAIRS)){const address=ethers.getAddress(p.address),code=await provider.getCode(address);if(!code||code==="0x")throw Error("Missing pair bytecode: "+name);pairs[name]=address;}
 const manifest={chainId:"56",deployer,treasury:a("NanoTreasurySplitter"),nano:a("NanoToken"),factory:a("NanoDexFactory"),nanoRouter:a("NanoDexRouter"),routers:{nano:a("NanoDexRouter"),pancakeswap:"0x10ED43C718714eb63d5aA57B78B54704E256024E",biswap:"0x3a6d8cA21D1CF76F653A67577FA0D27453350dD8"},launchpad:a("NanoLaunchpad"),migrationController:a("NanoMigrationController"),marketReserveVault:a("NanoMarketReserveVault"),tokenLiquidityExecutor:a("NanoTokenLiquidityExecutor"),tokenDeployer:a("NanoCurveTokenDeployer"),aggregator:a("NanoAggregatorRouter"),ecosystem:{botRouter:a("NanoBotRouter"),creatorSuite:a("NanoCreatorSuite"),lens:a("NanoLens"),smartOrders:a("NanoSmartOrders"),arenaStaking:a("NanoArenaStaking"),rebateAndAsiaHub:a("NanoRebateAndAsiaHub"),mmVault:a("NanoMMVault")},v2:{defiVaults:a("NanoDeFiVaultsV2"),socialFi:a("NanoSocialFiV2"),commerceB2B:a("NanoCommerceB2BV2")},v3:{singletonPool:a("NanoV3SingletonPool"),derivativesAndIntents:a("NanoV3DerivativesAndIntents"),yieldAndSocialEngine:a("NanoV3YieldAndSocialEngine"),yieldAdapter:a("NanoV3YieldAdapter")},adapters:{nano:a("TriDexRouterAdapter(NanoSwap)"),pancakeswap:a("TriDexRouterAdapter(PancakeSwap)"),biswap:a("TriDexRouterAdapter(Biswap)")},pairs,external:{wbnb:"0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",usdt:"0x55d398326f99059fF775485246999027B3197955",usdc:"0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d",priceFeed:"0x0567F2323251f0Aab15c8dFb1967E4e8A7D42aeE"},deploymentInventory:inventory,pairInventory:Object.entries(PAIRS).map(([name,p])=>({name:"Pair:"+name,address:ethers.getAddress(p.address),classification:p.classification})),recovery:{sourceRunId:"53129750962",mode:"read-only-rpc-only",chainId:"56",deployer,scanStartBlock:scan.startBlock,scanEndBlock:scan.endBlock,deployerTransactionCount:scan.transactions.length,nanoSwapContractCount:inventory.length,pairCount:Object.keys(pairs).length,transactionBroadcasts:0,explorerApiCalls:0}};
 const exporter=require("./exportDeploymentArtifacts");
 const frontendConfigDir=options.frontendConfigDir||path.resolve(__dirname,"../../frontend/src/config");
 const adminPublicDir=options.adminPublicDir||path.resolve(__dirname,"../../../apps/admin-dashboard/public");
 const integrationsDir=options.integrationsDir||path.resolve(__dirname,"../../integrations");
 const bundleRoot=options.bundleRoot||path.resolve(__dirname,"../nanoswap-bsc-mainnet-recovery-bundle");
 fs.rmSync(bundleRoot,{recursive:true,force:true});
 for(const dir of ["standard-json-inputs","constructor-args","contracts","provider-integration-registry"])fs.mkdirSync(path.join(bundleRoot,dir),{recursive:true});
 let result;
 const standardInputs=new Map(),verification=[];
 for(const item of inventory){
  const artifact=all.find(x=>x.__path===path.resolve(root,item.artifact));
  const buildInfo=walkBuildInfo(buildInfoRoot,artifact);
  const stdFile="standard-json-inputs/"+buildInfo.id+".json";
  if(!standardInputs.has(buildInfo.id)){
   fs.writeFileSync(path.join(bundleRoot,stdFile),JSON.stringify(buildInfo.input,null,2)+"\n");
   standardInputs.set(buildInfo.id,{file:stdFile,input:buildInfo.input});
  }
  const argFile="constructor-args/"+safeFileName(item.name)+".hex";
  fs.writeFileSync(path.join(bundleRoot,argFile),item.constructorArgsHex+"\n");
  const contractRecord={name:item.name,address:item.address,contractIdentifier:item.contract,compilerVersion:item.compilerVersion,standardJsonInput:stdFile,constructorArgumentsHex:argFile,creationTransactionHash:item.creationTxHash,creationType:item.creationType,deployerNonce:item.deployerNonce,blockNumber:item.blockNumber};
  fs.writeFileSync(path.join(bundleRoot,"contracts",safeFileName(item.name)+".json"),JSON.stringify(contractRecord,null,2)+"\n");
  const status=await submitSourcifyV2(item.address,artifact,item.constructorArguments,item.creationType==="direct"?item.creationTxHash:null,buildInfo);
  Object.assign(item,{sourcifyV2:status,standardJsonInputFile:stdFile,constructorArgsHexFile:argFile});
  verification.push({...contractRecord,sourcifyV2:status});
  console.log("SOURCIFY_V2_"+status.status.toUpperCase().replace(/[^A-Z]+/g,"_"),item.name,item.address,JSON.stringify(status));
  if(options.enableBscScanVerify===true&&process.env.BSCSCAN_API_KEY){
   try{await hre.run("verify:verify",{address:item.address,contract:item.contract,constructorArguments:item.constructorArguments});console.log("BSCSCAN_VERIFIED",item.name);}
   catch(error){console.warn("BSCSCAN_NON_FATAL_FAILURE",item.name,String(error.message||error));}
  }
 }
 manifest.recovery.sourcifyVerification=verification;
 manifest.recovery.standardJsonInputs=Object.fromEntries([...standardInputs].map(([id,value])=>[id,{file:value.file,input:value.input}]));
 manifest.recovery.constructorArgumentsHex=Object.fromEntries(inventory.map(item=>[item.name,item.constructorArgsHex]));
 manifest.recovery.recoveryArtifactFiles=inventory.map(item=>({name:item.name,address:item.address,standardJsonInputFile:item.standardJsonInputFile,constructorArgsHexFile:item.constructorArgsHexFile,sourcifyVerificationId:item.sourcifyV2&&item.sourcifyV2.verificationId||null}));
 fs.mkdirSync(path.dirname(manifestPath),{recursive:true});
 fs.writeFileSync(manifestPath,JSON.stringify(manifest,safe,2)+"\n");
 result=exporter({manifestPath,artifactRoot:root,frontendConfigDir,adminPublicDir,integrationsDir});
 fs.copyFileSync(manifestPath,path.join(bundleRoot,"deployedAddresses.json"));
 fs.copyFileSync(path.join(frontendConfigDir,"abi.json"),path.join(bundleRoot,"abi.json"));
 for(const name of ["global-aggregator-registry.json","global-listing-registry.json",...fs.readdirSync(integrationsDir).filter(x=>x.endsWith(".template.json"))]){
  fs.copyFileSync(path.join(integrationsDir,name),path.join(bundleRoot,"provider-integration-registry",name));
 }
 const report={chainId:56,mode:"read-only-rpc-only",explorerApiCalls:0,contracts:inventory.length,pairs:Object.keys(pairs).length,scan:{startBlock:scan.startBlock,endBlock:scan.endBlock,deployerTransactionCount:scan.transactions.length,transactions:scan.transactions},sourcifyVerification:verification,optionalBscScanAttempted:options.enableBscScanVerify===true&&Boolean(process.env.BSCSCAN_API_KEY)};
 fs.writeFileSync(path.join(bundleRoot,"verification-jobs.json"),JSON.stringify(verification,null,2)+"\n");
 fs.writeFileSync(path.join(bundleRoot,"recovery-report.json"),JSON.stringify(report,safe,2)+"\n");
 fs.writeFileSync(path.join(bundleRoot,"README.txt"),"NanoSwap BSC Mainnet read-only recovery bundle\nChain ID: 56\nNo transactions were broadcast. No Etherscan API was called.\nSourcify v2 submissions are asynchronous; see verification-jobs.json for job IDs and outcomes.\nStandard JSON inputs and ABI-encoded constructor arguments are provided per contract.\n");
 console.log("MAINNET_RECOVERY_EXPORT_OK",JSON.stringify({manifestPath,bundleRoot,contracts:inventory.length,pairs:Object.keys(pairs).length,standardJsonInputs:standardInputs.size,result}));
 // Best-effort live transaction diagnostics: never fail the recovery/export job.
 try{
  const diagnosticPath=path.join(__dirname,"checkLiveTx.js");
  const diagnostic=spawnSync(process.execPath,[diagnosticPath],{
   cwd:path.resolve(__dirname,".."),encoding:"utf8",timeout:120000,maxBuffer:10*1024*1024
  });
  if(diagnostic.stdout)process.stdout.write(diagnostic.stdout.endsWith("\n")?diagnostic.stdout:diagnostic.stdout+"\n");
  if(diagnostic.stderr)process.stderr.write(diagnostic.stderr.endsWith("\n")?diagnostic.stderr:diagnostic.stderr+"\n");
  if(diagnostic.error)console.warn("NANOSWAP_LIVE_TX_DIAGNOSTIC_NON_FATAL_ERROR",String(diagnostic.error.message||diagnostic.error));
  else if(diagnostic.status!==0)console.warn("NANOSWAP_LIVE_TX_DIAGNOSTIC_NON_FATAL_EXIT",JSON.stringify({status:diagnostic.status,signal:diagnostic.signal}));
  else console.log("NANOSWAP_LIVE_TX_DIAGNOSTIC_COMPLETED");
 }catch(diagnosticError){
  console.warn("NANOSWAP_LIVE_TX_DIAGNOSTIC_NON_FATAL_EXCEPTION",String(diagnosticError.message||diagnosticError));
 }
 return manifest;
}

if(require.main===module)recoverMainnetDeployment().catch(e=>{console.error("MAINNET_RECOVERY_FAILED",e);process.exitCode=1;});
module.exports={CONTRACTS,ADDRESSES,PAIRS,DEPLOYER_ADDRESS,matchCreationInput,encodeConstructorArguments,walkTraceCalls,findBlockAtTimestamp,scanCreationTransactions,recoverMainnetDeployment};
