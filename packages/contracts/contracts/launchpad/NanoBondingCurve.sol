// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
interface IPriceFeed {function latestRoundData() external view returns(uint80,int256,uint256,uint256,uint80);function decimals() external view returns(uint8);}
interface ICurveMigrationAdapter {function addLiquidityNative(address token,uint256 tokenAmount,address recipient) external payable returns(uint256,uint256,uint256);function pairForToken(address token) external view returns(address);function wbnb() external view returns(address);}
interface ICurveTokenPairRegistrar {function registerDexPair(address pair,address wbnb) external;}
interface IRegisteredDexPair { function token0() external view returns(address); function token1() external view returns(address); }
interface INanoCurveBurnReserve { function initialize(address token,uint256 amount) external; function burnForMilestone(uint256 milestone,uint256 amount) external; function fundedTokens() external view returns(uint256); function burnedTokens() external view returns(uint256); function lastMilestone() external view returns(uint256); }
interface INanoCurveTokenBurnHooks { function setBurnReserve(address reserve) external; function burnFromReserve(uint256 amount) external; }
interface INanoTreasuryFeeQueue { function notifyERC20Fee(address asset,uint256 amount) external; }
contract NanoCurveToken is ERC20 {
 using SafeERC20 for IERC20;
 address public immutable creator; address public immutable curve; address public immutable treasury;
 uint16 public immutable buyTaxBps; uint16 public immutable sellTaxBps; uint16 public immutable protocolTaxBps; uint16 public immutable maxWalletBps;
 uint256 public immutable maxWallet; uint256 public immutable maxTx; bool public creatorInitialBuyComplete;
 mapping(address=>bool) public taxExempt; mapping(address=>bool) public walletExempt; mapping(address=>bool) public isDexPair; mapping(address=>bool) public verifiedInfrastructureExempt;
 address public primaryDexPair; address public registeredWbnb; uint8 public activeDexPairCount; address public burnReserve;
 event ExemptionSet(address indexed account,bool exempt);
 event DexPairRegistered(address indexed pair,address indexed wbnb,uint8 indexed dexIndex,bool primary);
 event TradingTaxCollected(address indexed pair,address indexed trader,uint256 protocolTax,uint256 creatorTax,address treasuryRecipient,address creatorRecipient);
 constructor(string memory n,string memory s,uint256 supply,address c,address curve_,address sink,uint16 bt,uint16 st,uint16 maxBps,address[3] memory venueExempt) ERC20(n,s) {
  require(c!=address(0)&&curve_!=address(0)&&sink!=address(0)&&bt<=500&&st<=500&&maxBps<=10_000,"ARGS");
  creator=c;curve=curve_;treasury=sink;buyTaxBps=bt;sellTaxBps=st;protocolTaxBps=80;maxWalletBps=200;
  maxWallet=Math.mulDiv(supply,200,10_000);maxTx=Math.mulDiv(supply,200,10_000);
  taxExempt[c]=true;taxExempt[sink]=true;walletExempt[c]=true;walletExempt[curve_]=true;walletExempt[sink]=true;verifiedInfrastructureExempt[curve_]=true;verifiedInfrastructureExempt[sink]=true;
  for(uint256 i;i<3;i++){if(venueExempt[i]!=address(0)){taxExempt[venueExempt[i]]=true;walletExempt[venueExempt[i]]=true;verifiedInfrastructureExempt[venueExempt[i]]=true;}}
  _mint(curve_,supply);
 }
 function setBurnReserve(address reserve) external {
  require(msg.sender==curve&&burnReserve==address(0)&&reserve.code.length>0,"BURN_RESERVE");
  burnReserve=reserve;taxExempt[reserve]=true;walletExempt[reserve]=true;verifiedInfrastructureExempt[reserve]=true;
 }
 function burnFromReserve(uint256 amount) external {
  require(msg.sender==burnReserve&&burnReserve!=address(0)&&amount>0,"BURN_ONLY");
  _burn(burnReserve,amount);
 }
 function registerDexPair(address pair,address wbnb) external {
  require(msg.sender==curve,"CURVE_ONLY");
  require(pair!=address(0)&&pair.code.length>0&&wbnb!=address(0)&&!isDexPair[pair]&&activeDexPairCount<3,"PAIR_ARGS");
  address a=IRegisteredDexPair(pair).token0();address b=IRegisteredDexPair(pair).token1();
  require((a==address(this)&&b==wbnb)||(b==address(this)&&a==wbnb),"PAIR_ASSETS");
  if(registeredWbnb==address(0))registeredWbnb=wbnb;else require(registeredWbnb==wbnb,"WBNB_MISMATCH");
  isDexPair[pair]=true;activeDexPairCount++;
  bool primary=primaryDexPair==address(0);if(primary)primaryDexPair=pair;
  emit DexPairRegistered(pair,wbnb,activeDexPairCount,primary);
 }
 function setExempt(address account,bool yes) external {
  require(msg.sender==creator&&account!=address(0)&&account!=creator&&account!=msg.sender&&verifiedInfrastructureExempt[account]&&!isDexPair[account],"INFRA_ONLY");
  taxExempt[account]=yes;walletExempt[account]=yes;emit ExemptionSet(account,yes);
 }
 function setTaxExempt(address account,bool yes) external {
  require(msg.sender==creator&&account!=address(0)&&account!=creator&&account!=msg.sender&&verifiedInfrastructureExempt[account]&&!isDexPair[account],"INFRA_ONLY");
  taxExempt[account]=yes;emit ExemptionSet(account,yes);
 }
 function setWalletExempt(address account,bool yes) external {
  require(msg.sender==creator&&account!=address(0)&&account!=creator&&verifiedInfrastructureExempt[account]&&!isDexPair[account],"INFRA_ONLY");
  walletExempt[account]=yes;emit ExemptionSet(account,yes);
 }
 function _routeTax(address from,address to,address pair,uint256 protocolTax,uint256 creatorTax) private {
  uint256 total=protocolTax+creatorTax;if(total==0)return;
  // Protocol tax is always 80 bps: one DEX sends all to treasury; with
  // two or three DEXes every active pair routes 40 bps to each recipient.
  // Any optional creator-configured tax is additional and always creator-owned.
  uint256 protocolCreatorPart=activeDexPairCount>1?protocolTax/2:0;
  uint256 treasuryPart=protocolTax-protocolCreatorPart;
  uint256 creatorPart=protocolCreatorPart+creatorTax;
  if(treasuryPart>0){
   super._update(from,treasury,treasuryPart);
   // Best-effort accounting notification: tax transfers must never fail because
   // an older or partially configured treasury does not expose the hook yet.
   if(treasury.code.length>0) {
    try INanoTreasuryFeeQueue(treasury).notifyERC20Fee(address(this),treasuryPart) {} catch {}
   }
  }
  if(creatorPart>0)super._update(from,creator,creatorPart);
  emit TradingTaxCollected(pair,from==pair?to:from,protocolTax,creatorTax,treasury,creatorPart>0?creator:address(0));
 }
 function _update(address from,address to,uint256 value) internal override {
  address pair=isDexPair[from]?from:(isDexPair[to]?to:address(0));
  bool dexTrade=pair!=address(0)&&from!=address(0)&&to!=address(0);
  bool curveTrade=((from==curve&&to!=address(0))||(to==curve&&from!=address(0)))&&from!=address(0)&&to!=address(0);
  uint256 protocolTax;uint256 creatorTax;
  if(dexTrade) {
   // Treasury-originated conversion swaps must not recursively tax their own
   // protocol-fee inventory when the splitter sells it for WBNB.
   if(from!=treasury) protocolTax=Math.mulDiv(value,protocolTaxBps,10_000);
   uint16 dexCreatorBps=from==pair?buyTaxBps:sellTaxBps;
   if(!taxExempt[from]&&!taxExempt[to]&&dexCreatorBps>0)creatorTax=Math.mulDiv(value,dexCreatorBps,10_000);
  } else if(curveTrade) {
   uint16 curveCreatorBps=from==curve?buyTaxBps:sellTaxBps;
   if(!taxExempt[from]&&!taxExempt[to]&&curveCreatorBps>0)creatorTax=Math.mulDiv(value,curveCreatorBps,10_000);
  }
  uint256 totalTax=protocolTax+creatorTax;
  if(totalTax>0){require(totalTax<value,"TAX_EXCEEDS_TRANSFER");_routeTax(from,to,pair,protocolTax,creatorTax);value-=totalTax;}
  bool creatorInitialBuy=from==curve&&to==creator&&!creatorInitialBuyComplete;
  if(from!=address(0)&&to!=address(0)&&!walletExempt[from]&&!walletExempt[to])require(value<=maxTx,"MAX_TX");
  bool publicCurveBuy=from==curve&&to!=address(0)&&!walletExempt[to]&&!creatorInitialBuy;
  bool publicCurveSell=to==curve&&from!=address(0)&&!walletExempt[from];
  if(publicCurveBuy||publicCurveSell)require(value<=maxTx,"MAX_TX");
  if(to!=address(0)&&to.code.length==0&&!walletExempt[to])require(balanceOf(to)+value<=maxWallet,"MAX_WALLET");
  super._update(from,to,value);
  if(creatorInitialBuy){creatorInitialBuyComplete=true;walletExempt[creator]=false;taxExempt[creator]=false;}
 }
}
contract NanoBondingCurve is Ownable,ReentrancyGuard {
 using SafeERC20 for IERC20;
 uint256 public constant BPS=10_000;uint256 public constant VIRTUAL_BNB=1 ether;uint256 public constant VIRTUAL_TOKEN=1_000_000_000 ether;uint256 public constant TARGET_RESERVE=24 ether;
 uint256 public constant BURN_RESERVE_BPS=100;uint256 public constant BURN_MILESTONE_WEI=0.01 ether;uint256 public constant BURN_MILESTONES=TARGET_RESERVE/BURN_MILESTONE_WEI;
 INanoCurveBurnReserve public immutable burnReserve;uint256 public reserveHighWaterWei;
 address public treasury;address public immutable priceFeed;address public token;uint16 public immutable curveFeeBps;uint256 public immutable migrationFeeUsdE8;
 uint256 public constant IGNITION_WINDOW_BLOCKS=5;uint256 public constant IGNITION_BUY_CAP_BPS=200;
 bool public promotionalLaunch;address public launchCreator;uint256 public ignitionBlock;uint256 public ignitionWalletBuyCap;
 mapping(address=>uint256) public ignitionBought;mapping(address=>uint256) public lastBuyBlock;
 uint256 public reserveWei;uint256 public virtualBnbReserve=VIRTUAL_BNB;uint256 public virtualTokenReserve=VIRTUAL_TOKEN;address[3] public adapters;uint8 public selectedDexMask=7;bool public graduated;
 event Bought(address indexed buyer,uint256 bnbIn,uint256 tokensOut,uint256 fee);event Sold(address indexed seller,uint256 tokensIn,uint256 bnbOut,uint256 fee);event Graduated(uint256 feeWei,uint256 liquidityWei);
 constructor(address sink,address feed,uint16 feeBps,uint256 migrationUsdE8,address[3] memory venues) Ownable(msg.sender) {
  require(sink!=address(0)&&feed!=address(0)&&feeBps<=25&&migrationUsdE8>0,"ARGS");treasury=sink;priceFeed=feed;curveFeeBps=feeBps;migrationFeeUsdE8=migrationUsdE8;adapters=venues;burnReserve=INanoCurveBurnReserve(address(new NanoCurveBurnReserve(address(this))));
 }
 function bindToken(address t,bool promotional_,address creator_) external onlyOwner {
  require(token==address(0)&&t!=address(0)&&creator_!=address(0),"BOUND");token=t;promotionalLaunch=promotional_;launchCreator=creator_;
  ignitionWalletBuyCap=Math.mulDiv(IERC20(t).totalSupply(),IGNITION_BUY_CAP_BPS,BPS);require(ignitionWalletBuyCap>0,"IGNITION_CAP");
  uint256 reserveTokens=Math.mulDiv(IERC20(t).totalSupply(),BURN_RESERVE_BPS,BPS);require(reserveTokens>0,"BURN_RESERVE_TOO_SMALL");
  INanoCurveTokenBurnHooks(t).setBurnReserve(address(burnReserve));IERC20(t).safeTransfer(address(burnReserve),reserveTokens);burnReserve.initialize(t,reserveTokens);
 }
 function setSelectedDexMask(uint8 mask) external onlyOwner {require(!graduated&&mask>0&&mask<=7,"DEX_MASK");selectedDexMask=mask;}
 function quoteBuy(uint256 amount) public view returns(uint256){return Math.mulDiv(virtualTokenReserve,amount,virtualBnbReserve+amount);}
 function quoteSell(uint256 amount) public view returns(uint256){return Math.mulDiv(virtualBnbReserve,amount,virtualTokenReserve+amount);}
 function buy(uint256 minTokensOut) external payable nonReentrant returns(uint256){return _buy(msg.sender,minTokensOut);}
 function buyFor(address receiver,uint256 minTokensOut) external payable nonReentrant returns(uint256){require(receiver!=address(0),"RECEIVER");return _buy(receiver,minTokensOut);}
 function _buy(address receiver,uint256 minOut) private returns(uint256 received) {
  require(!graduated&&token!=address(0)&&msg.value>0,"STATE");if(ignitionBlock==0)ignitionBlock=block.number;uint256 fee=Math.mulDiv(msg.value,curveFeeBps,BPS);uint256 netBnb=msg.value-fee;uint256 grossTokens=quoteBuy(netBnb);
  require(grossTokens>0&&IERC20(token).balanceOf(address(this))>=grossTokens,"INVENTORY");
  virtualBnbReserve+=netBnb;virtualTokenReserve-=grossTokens;reserveWei+=netBnb;_advanceBurnHighWater();
  if(fee>0){(bool ok,)=payable(treasury).call{value:fee}("");require(ok,"FEE_TRANSFER");}
  uint256 beforeBal=IERC20(token).balanceOf(receiver);IERC20(token).safeTransfer(receiver,grossTokens);received=IERC20(token).balanceOf(receiver)-beforeBal;
  require(received>=minOut,"MIN_TOKENS_OUT");
  if(promotionalLaunch&&receiver!=launchCreator&&block.number<ignitionBlock+IGNITION_WINDOW_BLOCKS){uint256 nextBought=ignitionBought[receiver]+received;require(nextBought<=ignitionWalletBuyCap,"IGNITION_MAX_BUY");ignitionBought[receiver]=nextBought;}
  lastBuyBlock[receiver]=block.number;emit Bought(receiver,msg.value,received,fee);
  if(reserveWei>=TARGET_RESERVE)_graduate();
 }
 function _advanceBurnHighWater() private {
  if(reserveWei>reserveHighWaterWei)reserveHighWaterWei=reserveWei;
  uint256 milestone=reserveHighWaterWei/BURN_MILESTONE_WEI;
  if(milestone>BURN_MILESTONES)milestone=BURN_MILESTONES;
  uint256 previous=burnReserve.lastMilestone();
  if(milestone>previous){
   uint256 targetBurned=milestone==BURN_MILESTONES?burnReserve.fundedTokens():Math.mulDiv(burnReserve.fundedTokens(),milestone,BURN_MILESTONES);
   uint256 amount=targetBurned-burnReserve.burnedTokens();
   burnReserve.burnForMilestone(milestone,amount);
  }
 }
 function sell(uint256 amount,uint256 minBnbOut) external nonReentrant returns(uint256 out) {
  require(!graduated&&token!=address(0)&&amount>0,"STATE");require(lastBuyBlock[msg.sender]!=block.number,"SAME_BLOCK_DUMP");uint256 beforeBal=IERC20(token).balanceOf(address(this));IERC20(token).safeTransferFrom(msg.sender,address(this),amount);uint256 curveTokens=IERC20(token).balanceOf(address(this))-beforeBal;
  require(curveTokens>0,"ZERO_CURVE_INPUT");uint256 grossBnb=quoteSell(curveTokens);uint256 fee=Math.mulDiv(grossBnb,curveFeeBps,BPS);out=grossBnb-fee;
  require(grossBnb<=reserveWei&&out>=minBnbOut&&grossBnb<=address(this).balance,"MIN_BNB_OUT");
  virtualTokenReserve+=curveTokens;virtualBnbReserve-=grossBnb;reserveWei-=grossBnb;
  if(fee>0){(bool feeOk,)=payable(treasury).call{value:fee}("");require(feeOk,"FEE_TRANSFER");}
  (bool ok,)=payable(msg.sender).call{value:out}("");require(ok,"PAYOUT");emit Sold(msg.sender,amount,out,fee);
 }
 function migrationFeeWei() public view returns(uint256) {
  (uint80 roundId,int256 answer,,uint256 updated,uint80 answeredInRound)=IPriceFeed(priceFeed).latestRoundData();require(answer>0&&updated>0&&updated<=block.timestamp&&block.timestamp-updated<=1 days&&answeredInRound>=roundId,"BAD_ORACLE");
  uint8 d=IPriceFeed(priceFeed).decimals();require(d<=18,"FEED_DECIMALS");uint256 priceE8=d==8?uint256(answer):(d<8?uint256(answer)*(10**(8-d)):uint256(answer)/(10**(d-8)));
  return Math.mulDiv(migrationFeeUsdE8,1e18,priceE8);
 }
 function _graduate() private {
  require(!graduated,"GRADUATED");uint256 fee=migrationFeeWei();require(reserveWei>fee,"MIGRATION_FUNDS");
  uint256 selectedCount;
  for(uint256 i;i<3;i++)if((selectedDexMask&(uint8(1)<<i))!=0){require(adapters[i]!=address(0),"ADAPTER_MISSING");++selectedCount;}
  require(selectedCount>0,"NO_DEX_SELECTED");
  graduated=true;uint256 liquidity=reserveWei-fee;reserveWei=0;
  (bool ok,)=payable(treasury).call{value:fee}("");require(ok,"MIGRATION_FEE");
  uint256 tokenBal=IERC20(token).balanceOf(address(this));
  uint256 bnbShare=liquidity/selectedCount;uint256 bnbRemainder=liquidity-bnbShare*selectedCount;
  uint256 tokenShare=tokenBal/selectedCount;uint256 tokenRemainder=tokenBal-tokenShare*selectedCount;
  if(tokenRemainder>0)IERC20(token).safeTransfer(0x000000000000000000000000000000000000dEaD,tokenRemainder);
  bool first=true;
  for(uint256 i;i<3;i++)if((selectedDexMask&(uint8(1)<<i))!=0){
   uint256 bnbAmount=bnbShare;if(first){bnbAmount+=bnbRemainder;first=false;}
   IERC20(token).forceApprove(adapters[i],tokenShare);
   ICurveMigrationAdapter(adapters[i]).addLiquidityNative{value:bnbAmount}(token,tokenShare,0x000000000000000000000000000000000000dEaD);
   address pair=ICurveMigrationAdapter(adapters[i]).pairForToken(token);address wrapped=ICurveMigrationAdapter(adapters[i]).wbnb();require(pair!=address(0)&&wrapped!=address(0),"PAIR_NOT_CREATED");ICurveTokenPairRegistrar(token).registerDexPair(pair,wrapped);
   IERC20(token).forceApprove(adapters[i],0);
  }
  uint256 dust=address(this).balance;if(dust>0){(bool sent,)=payable(treasury).call{value:dust}("");require(sent,"BNB_DUST");}
  uint256 tokenDust=IERC20(token).balanceOf(address(this));if(tokenDust>0)IERC20(token).safeTransfer(treasury,tokenDust);
  emit Graduated(fee,liquidity);
 }
 receive() external payable {}
}

contract NanoCurveBurnReserve {
 using SafeERC20 for IERC20;
 address public immutable curve;
 address public token;
 uint256 public fundedTokens;
 uint256 public burnedTokens;
 uint256 public lastMilestone;
 event ReserveFunded(address indexed token,uint256 amount);
 event MilestoneBurned(uint256 indexed milestone,uint256 amount,uint256 cumulativeBurned);
 modifier onlyCurve(){require(msg.sender==curve,"CURVE_ONLY");_;}
 constructor(address curve_){require(curve_!=address(0),"CURVE");curve=curve_;}
 function initialize(address token_,uint256 amount) external onlyCurve {
  require(token==address(0)&&token_.code.length>0&&amount>0,"INITIALIZED");
  require(IERC20(token_).balanceOf(address(this))>=amount,"RESERVE_NOT_FUNDED");
  token=token_;fundedTokens=amount;emit ReserveFunded(token_,amount);
 }
 function burnForMilestone(uint256 milestone,uint256 amount) external onlyCurve {
  require(token!=address(0)&&milestone>lastMilestone&&amount<=fundedTokens-burnedTokens,"MILESTONE");
  lastMilestone=milestone;
  if(amount>0){burnedTokens+=amount;INanoCurveTokenBurnHooks(token).burnFromReserve(amount);}
  emit MilestoneBurned(milestone,amount,burnedTokens);
 }
}
