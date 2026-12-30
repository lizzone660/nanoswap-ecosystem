// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface INanoV3FeeSink { function notifyFee(address asset,uint256 amount) external; }
interface INanoV3OracleFeed { function latestRoundData() external view returns(uint80,int256,uint256,uint256,uint80); }

/// @notice Signed RFQ intents, isolated cross-margin subaccounts and scheduled whale execution.
contract NanoV3DerivativesAndIntents is Ownable,ReentrancyGuard {
 using SafeERC20 for IERC20;
 using ECDSA for bytes32; using MessageHashUtils for bytes32;
 uint256 public constant BPS=10_000;
 uint256 public constant PERP_FEE_UNITS=35; // 0.035% in 1e5 units.
 uint256 public constant MAX_LEVERAGE=50;
 address public immutable wbnb;
 address public immutable treasury;
 address public immutable oracleSigner;
 uint256 public nextOrderId=1;
 struct Intent { address owner; address tokenIn; address tokenOut; uint128 amountIn; uint128 minOut; uint64 deadline; uint64 nonce; bool filled; }
 struct Position { address trader; uint32 subId; uint128 collateral; uint128 notional; uint8 leverage; bool isLong; bool open; uint128 entryPriceWbnb; }
 struct WhaleOrder { address owner; address token; address recipient; uint128 remainingAmount; uint128 slice; uint64 interval; uint64 nextAt; uint32 remaining; bool active; }
 struct OptionSeries { address writer; address buyer; address asset; uint128 amount; uint128 strikeWbnb; uint128 premiumWbnb; uint64 expiry; bool isCall; bool purchased; bool settled; }
 mapping(bytes32=>bool) public usedIntent;
 mapping(address=>uint256) public nonces;
 mapping(address=>mapping(uint256=>bool)) public usedNonces;
 bytes32 private constant RFQ_TYPEHASH=keccak256("RfqIntent(address maker,address tokenIn,address tokenOut,uint128 amountIn,uint128 minOut,uint128 minSolverOut,uint256 nonce,uint256 deadline,uint256 chainId,address verifyingContract)");
 bytes32 private immutable DOMAIN_SEPARATOR;

 mapping(bytes32=>Position) public positions;
 mapping(address=>bool) public authorizedHedgeAdapters;
 uint256 public oraclePriceWbnb;
 address public oracleFeed;
 uint256 public constant MAX_ORACLE_AGE=3600;
 uint256 public nextHedgeNonce=1;
 mapping(bytes32=>uint256) public subAccountMargin;
 mapping(uint256=>WhaleOrder) public whaleOrders;
 mapping(address=>uint256) public optionCollateral;
 mapping(uint256=>OptionSeries) public options; mapping(address=>uint256) public settlementPriceWbnb; uint256 public nextOptionId=1;
 event IntentFilled(bytes32 indexed digest,address indexed owner,address indexed solver,uint256 amountIn,uint256 amountOut,uint256 fee);
 event PositionOpened(bytes32 indexed key,address indexed trader,uint8 leverage,bool isLong,uint256 collateral,uint256 notional,uint256 fee);
 event PositionClosed(bytes32 indexed key,address indexed trader,uint256 payout,int256 pnl);
 event MarginDeposited(bytes32 indexed account,address indexed trader,uint256 amount);
 event WhaleOrderCreated(uint256 indexed id,address indexed owner,uint256 total,uint32 slices);
 event WhaleSliceExecuted(uint256 indexed id,uint256 amount,uint32 remaining);
 event OptionCollateralDeposited(address indexed owner,uint256 amount);
 event CoveredOptionWritten(uint256 indexed id,address indexed writer,address indexed asset,uint256 amount,uint256 strikeWbnb,bool isCall,uint64 expiry);
 event CoveredOptionPurchased(uint256 indexed id,address indexed buyer,uint256 premiumWbnb,uint256 feeWbnb);
 event CoveredOptionExercised(uint256 indexed id,address indexed buyer,uint256 payoutWbnb);
 event CoveredOptionExpired(uint256 indexed id);
 constructor(address wrapped,address feeTreasury,address signer) Ownable(msg.sender){require(wrapped.code.length>0&&feeTreasury.code.length>0&&signer!=address(0),"CONFIG");wbnb=wrapped;treasury=feeTreasury;oracleSigner=signer;DOMAIN_SEPARATOR=keccak256(abi.encode(keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),keccak256("NanoSwap V3 RFQ"),keccak256("1"),block.chainid,address(this)));}
 function fillIntent(address owner,address tokenIn,address tokenOut,uint128 amountIn,uint128 minOut,uint64 deadline,uint64 nonce,bytes calldata signature,uint256 amountOut) external nonReentrant {
  require(block.timestamp<=deadline&&nonce==nonces[owner]&&owner!=address(0),"INTENT_EXPIRED");
  bytes32 digest=keccak256(abi.encode(address(this),block.chainid,owner,tokenIn,tokenOut,amountIn,minOut,deadline,nonce)).toEthSignedMessageHash();
  require(!usedIntent[digest]&&digest.recover(signature)==owner,"BAD_SIGNATURE");
  require(amountIn>0&&amountOut>=minOut,"QUOTE");
  usedIntent[digest]=true;nonces[owner]++;
  IERC20(tokenIn).safeTransferFrom(owner,msg.sender,amountIn);
  IERC20(tokenOut).safeTransferFrom(msg.sender,owner,amountOut);
  uint256 fee=tokenOut==wbnb?amountOut*25/100_000:0;
  if(fee>0){IERC20(wbnb).safeTransferFrom(msg.sender,treasury,fee);INanoV3FeeSink(treasury).notifyFee(wbnb,fee);}
  emit IntentFilled(digest,owner,msg.sender,amountIn,amountOut,fee);
 }
 function fillSignedRfqIntent(address maker,address tokenIn,address tokenOut,uint128 amountIn,uint128 minOut,uint128 minSolverOut,uint256 nonce,uint256 deadline,bytes calldata signature,uint256 solverOut) external nonReentrant {
  require(maker!=address(0)&&tokenIn!=address(0)&&tokenOut!=address(0)&&amountIn>0&&block.timestamp<=deadline,"RFQ_EXPIRED");
  require(!usedNonces[maker][nonce]&&solverOut>=minOut&&solverOut>=minSolverOut,"RFQ_QUOTE");
  bytes32 structHash=keccak256(abi.encode(RFQ_TYPEHASH,maker,tokenIn,tokenOut,amountIn,minOut,minSolverOut,nonce,deadline,block.chainid,address(this)));
  bytes32 digest=keccak256(abi.encodePacked("\x19\x01",DOMAIN_SEPARATOR,structHash));
  require(digest.recover(signature)==maker,"RFQ_SIGNATURE");
  usedNonces[maker][nonce]=true;
  IERC20(tokenIn).safeTransferFrom(maker,msg.sender,amountIn);
  IERC20(tokenOut).safeTransferFrom(msg.sender,maker,solverOut);
  uint256 fee=tokenOut==wbnb?solverOut*25/100_000:0;
  if(fee>0){IERC20(wbnb).safeTransferFrom(msg.sender,treasury,fee);INanoV3FeeSink(treasury).notifyFee(wbnb,fee);}
  emit IntentFilled(digest,maker,msg.sender,amountIn,solverOut,fee);
 }
 function accountKey(address trader,uint32 subId) public pure returns(bytes32){return keccak256(abi.encode(trader,subId));}
 function depositMargin(uint32 subId,uint256 amount) external {require(amount>0,"AMOUNT");bytes32 key=accountKey(msg.sender,subId);IERC20(wbnb).safeTransferFrom(msg.sender,address(this),amount);subAccountMargin[key]+=amount;emit MarginDeposited(key,msg.sender,amount);}
 function depositMarginFor(address account,uint32 subId,uint256 amount) external {
  require(authorizedHedgeAdapters[msg.sender]&&account!=address(0)&&amount>0,"HEDGE_ADAPTER");
  bytes32 key=accountKey(account,subId); IERC20(wbnb).safeTransferFrom(msg.sender,address(this),amount);
  subAccountMargin[key]+=amount; emit MarginDeposited(key,msg.sender,amount);
 }
 function withdrawMargin(uint32 subId,uint256 amount) external nonReentrant {
  bytes32 key=accountKey(msg.sender,subId);require(amount>0&&subAccountMargin[key]>=amount,"MARGIN");
  subAccountMargin[key]-=amount;IERC20(wbnb).safeTransfer(msg.sender,amount);
 }
 function setAuthorizedHedgeAdapter(address adapter,bool allowed) external onlyOwner { require(adapter!=address(0),"ADAPTER"); authorizedHedgeAdapters[adapter]=allowed; }
 function setOraclePriceWbnb(uint256 priceWbnb) external { require(msg.sender==oracleSigner&&priceWbnb>0,"ORACLE_ONLY"); oraclePriceWbnb=priceWbnb; }
 function setOracleFeed(address feed) external onlyOwner { require(feed.code.length>0,"ORACLE_FEED"); oracleFeed=feed; }
 function refreshOraclePriceWbnb() public returns(uint256 price) {
  require(oracleFeed!=address(0),"NO_ORACLE_FEED");
  (uint80 roundId,int256 answer,,uint256 updatedAt,uint80 answeredInRound)=INanoV3OracleFeed(oracleFeed).latestRoundData();
  require(answer>0&&updatedAt>0&&updatedAt<=block.timestamp&&block.timestamp-updatedAt<=MAX_ORACLE_AGE&&answeredInRound>=roundId,"STALE_ORACLE");
  price=uint256(answer); require(price<=type(uint128).max,"ORACLE_RANGE"); oraclePriceWbnb=price;
 }
 function openPerp(uint32 subId,uint128 notional,uint8 leverage,bool isLong) external nonReentrant returns(bytes32 key){
  require(leverage>0&&leverage<=MAX_LEVERAGE&&notional>0,"RISK");key=accountKey(msg.sender,subId);
  uint256 required=(uint256(notional)+leverage-1)/leverage;require(subAccountMargin[key]>=required,"MARGIN");
  bytes32 posKey=keccak256(abi.encode(key,block.number,notional));require(!positions[posKey].open,"EXISTS");
  uint256 fee=uint256(notional)*PERP_FEE_UNITS/100_000;require(subAccountMargin[key]>=required+fee,"FEE");
  subAccountMargin[key]-=required+fee;IERC20(wbnb).safeTransfer(treasury,fee);INanoV3FeeSink(treasury).notifyFee(wbnb,fee);
  positions[posKey]=Position(msg.sender,subId,uint128(required),notional,leverage,isLong,true,0);emit PositionOpened(posKey,msg.sender,leverage,isLong,required,notional,fee);
 }
 function closePerp(bytes32 key,int128 pnl) external nonReentrant {
  require(msg.sender==oracleSigner,"ORACLE_ONLY"); _closePosition(key,pnl);
 }
 function _closePosition(bytes32 key,int128 pnl) internal {
  Position storage p=positions[key]; require(p.open,"POSITION"); p.open=false;
  uint256 payout=uint256(p.collateral);
  if(pnl<0){uint256 loss=uint256(uint128(-pnl));payout=loss>=payout?0:payout-loss;}else payout+=uint256(uint128(pnl));
  require(IERC20(wbnb).balanceOf(address(this))>=payout,"INSUFFICIENT_MARGIN_POOL");
  subAccountMargin[accountKey(p.trader,p.subId)]+=payout; emit PositionClosed(key,p.trader,payout,pnl);
 }
 function _openHedge(address account,uint32 subId,uint128 notional,uint8 leverage,bool isLong) internal returns(bytes32 key) {
  require(account!=address(0)&&oraclePriceWbnb>0&&leverage>0&&leverage<=MAX_LEVERAGE&&notional>0,"HEDGE_RISK");
  bytes32 marginKey=accountKey(account,subId); uint256 required=(uint256(notional)+leverage-1)/leverage;
  require(subAccountMargin[marginKey]>=required,"MARGIN");
  uint256 fee=uint256(notional)*PERP_FEE_UNITS/100_000; require(subAccountMargin[marginKey]>=required+fee,"FEE");
  subAccountMargin[marginKey]-=required+fee;
  if(fee>0){IERC20(wbnb).safeTransfer(treasury,fee);INanoV3FeeSink(treasury).notifyFee(wbnb,fee);}
  key=keccak256(abi.encode(address(this),account,subId,block.chainid,nextHedgeNonce++));
  positions[key]=Position(account,subId,uint128(required),notional,leverage,isLong,true,uint128(oraclePriceWbnb));
  emit PositionOpened(key,account,leverage,isLong,required,notional,fee);
 }
 function openHedge(address account,uint32 subId,uint128 notional,uint8 leverage,bool isLong) external nonReentrant returns(bytes32 key) {
  require(authorizedHedgeAdapters[msg.sender],"HEDGE_ADAPTER"); key=_openHedge(account,subId,notional,leverage,isLong);
 }
 function _oraclePnl(Position storage p) internal view returns(int128 pnl) {
  require(oraclePriceWbnb>0&&p.entryPriceWbnb>0,"NO_ORACLE_PRICE");
  uint256 delta=oraclePriceWbnb>p.entryPriceWbnb?oraclePriceWbnb-p.entryPriceWbnb:p.entryPriceWbnb-oraclePriceWbnb;
  uint256 amount=uint256(p.notional)*delta/p.entryPriceWbnb; require(amount<=uint256(uint128(type(int128).max)),"PNL_RANGE");
  bool positive=p.isLong?(oraclePriceWbnb>=p.entryPriceWbnb):(oraclePriceWbnb<=p.entryPriceWbnb);
  pnl=positive?int128(uint128(amount)):-int128(uint128(amount));
 }
 function closeHedge(bytes32 key) external nonReentrant returns(int128 pnl) {
  require(authorizedHedgeAdapters[msg.sender],"HEDGE_ADAPTER"); Position storage p=positions[key];
  require(p.open,"POSITION"); pnl=_oraclePnl(p); _closePosition(key,pnl);
 }
 function adjustHedge(bytes32 key,uint128 newNotional,uint8 newLeverage,bool newIsLong) external nonReentrant returns(bytes32 newKey) {
  require(authorizedHedgeAdapters[msg.sender],"HEDGE_ADAPTER"); Position storage p=positions[key]; require(p.open,"POSITION");
  address account=p.trader; uint32 subId=p.subId; int128 pnl=_oraclePnl(p); _closePosition(key,pnl);
  newKey=_openHedge(account,subId,newNotional,newLeverage,newIsLong);
 }
 function createWhaleOrder(address token,address recipient,uint128 total,uint32 slices,uint64 interval) external returns(uint256 id){
  require(token!=address(0)&&recipient!=address(0)&&total>0&&slices>0&&slices<=total&&slices<=10_000&&interval>0,"ORDER");
  IERC20(token).safeTransferFrom(msg.sender,address(this),total);id=nextOrderId++;
  whaleOrders[id]=WhaleOrder(msg.sender,token,recipient,total,uint128(uint256(total)/slices),interval,uint64(block.timestamp),slices,true);
  emit WhaleOrderCreated(id,msg.sender,total,slices);
 }
 function executeWhaleSlice(uint256 id) external nonReentrant {
  WhaleOrder storage o=whaleOrders[id];require(o.active&&block.timestamp>=o.nextAt&&o.remaining>0,"NOT_DUE");
  uint256 amount=o.remaining==1?o.remainingAmount:o.slice;
  o.remainingAmount-=uint128(amount);o.remaining--;o.nextAt=uint64(block.timestamp)+o.interval;if(o.remaining==0)o.active=false;
  IERC20(o.token).safeTransfer(o.recipient,amount);emit WhaleSliceExecuted(id,amount,o.remaining);
 }
 function depositCoveredOptionCollateral(uint256 amount) external {require(amount>0,"AMOUNT");IERC20(wbnb).safeTransferFrom(msg.sender,address(this),amount);optionCollateral[msg.sender]+=amount;emit OptionCollateralDeposited(msg.sender,amount);}
 function writeCoveredOption(address asset,uint128 amount,uint128 strikeWbnb,uint64 expiry,bool isCall,uint128 premiumWbnb) external returns(uint256 id){
  require(asset.code.length>0&&amount>0&&strikeWbnb>0&&expiry>block.timestamp&&premiumWbnb>0,"OPTION");
  uint256 collateral=isCall?amount:uint256(strikeWbnb)*amount/1 ether;
  IERC20(isCall?asset:wbnb).safeTransferFrom(msg.sender,address(this),collateral);
  id=nextOptionId++;options[id]=OptionSeries(msg.sender,address(0),asset,amount,strikeWbnb,premiumWbnb,expiry,isCall,false,false);
  emit CoveredOptionWritten(id,msg.sender,asset,amount,strikeWbnb,isCall,expiry);
 }
 function buyCoveredOption(uint256 id) external nonReentrant {
  OptionSeries storage o=options[id];require(o.writer!=address(0)&&!o.purchased&&block.timestamp<o.expiry&&msg.sender!=o.writer,"OPTION");
  uint256 fee=uint256(o.premiumWbnb)*35/100_000;
  IERC20(wbnb).safeTransferFrom(msg.sender,o.writer,o.premiumWbnb);
  if(fee>0){IERC20(wbnb).safeTransferFrom(msg.sender,treasury,fee);INanoV3FeeSink(treasury).notifyFee(wbnb,fee);}
  o.buyer=msg.sender;o.purchased=true;emit CoveredOptionPurchased(id,msg.sender,o.premiumWbnb,fee);
 }
 function setOptionSettlementPrice(address asset,uint256 priceWbnb) external {
  require(msg.sender==oracleSigner&&asset!=address(0)&&priceWbnb>0,"ORACLE_ONLY");settlementPriceWbnb[asset]=priceWbnb;
 }
 function exerciseCoveredOption(uint256 id) external nonReentrant {
  OptionSeries storage o=options[id];require(o.purchased&&!o.settled&&msg.sender==o.buyer&&block.timestamp>=o.expiry,"OPTION");
  uint256 price=settlementPriceWbnb[o.asset];require(price>0,"NO_PRICE");
  bool itm=o.isCall?price>o.strikeWbnb:price<o.strikeWbnb;require(itm,"OUT_OF_MONEY");
  o.settled=true;uint256 strikeValue=uint256(o.strikeWbnb)*o.amount/1 ether;
  if(o.isCall){IERC20(wbnb).safeTransferFrom(msg.sender,o.writer,strikeValue);IERC20(o.asset).safeTransfer(msg.sender,o.amount);}
  else{IERC20(o.asset).safeTransferFrom(msg.sender,o.writer,o.amount);IERC20(wbnb).safeTransfer(msg.sender,strikeValue);}
  emit CoveredOptionExercised(id,msg.sender,strikeValue);
 }
 function expireCoveredOption(uint256 id) external nonReentrant {
  OptionSeries storage o=options[id];require(o.writer==msg.sender&&!o.settled&&block.timestamp>=o.expiry,"OPTION");
  if(o.purchased){uint256 price=settlementPriceWbnb[o.asset];require(price>0,"NO_PRICE");require(o.isCall?price<=o.strikeWbnb:price>=o.strikeWbnb,"OPTION_ITM");}
  o.settled=true;uint256 collateral=o.isCall?o.amount:uint256(o.strikeWbnb)*o.amount/1 ether;
  IERC20(o.isCall?o.asset:wbnb).safeTransfer(o.writer,collateral);emit CoveredOptionExpired(id);
 }
}