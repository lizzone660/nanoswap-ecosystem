// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/Strings.sol";
import "./NanoV3ReceiptToken.sol";

interface INanoV3PoolAdapter {
 function flashLoan(address receiver,address token,uint256 amount,bytes calldata data) external;
 function flashContextSwapExactInput(uint256 id,bool wbnbForToken,uint256 amountIn,uint256 minOut,address recipient) external returns(uint256);
 function swapExactInput(uint256 id,bool wbnbForToken,uint256 amountIn,uint256 minOut,address recipient) external returns(uint256);
 function poolState(uint256 id) external view returns (address token,uint112 wbnbReserve,uint112 tokenReserve,uint24 fee,uint24 volatilityFee,bool enabled);
}
interface INanoV3FlashCallback {
 function onNanoV3FlashLoan(address initiator,address token,uint256 amount,uint256 fee,bytes calldata data) external returns(bytes32);
}
interface INanoV3EngineAdapter {
 function compoundAlmYield(uint256 id) external returns(uint256);
 function vaults(uint256 id) external view returns(address asset,address manager,uint128 totalAssets,uint128 totalShares,bool enabled);
}
interface INanoV3DerivativesAdapter {
 function depositMarginFor(address account,uint32 subId,uint256 amount) external;
 function openHedge(address account,uint32 subId,uint128 notional,uint8 leverage,bool isLong) external returns(bytes32);
 function adjustHedge(bytes32 key,uint128 notional,uint8 leverage,bool isLong) external returns(bytes32);
 function closeHedge(bytes32 key) external returns(int128);
 function oracleFeed() external view returns(address);
 function refreshOraclePriceWbnb() external returns(uint256);
}
interface INanoV3ReceiptMinter {
 function mint(address to,uint256 amount) external;
 function burn(address from,uint256 amount) external;
}

/// @notice Self-contained V3 execution adapter for flash routing, PT/YT receipts, buybacks and hedges.
contract NanoV3YieldAdapter is Ownable,ReentrancyGuard,INanoV3FlashCallback {
 using SafeERC20 for IERC20;
 using Strings for uint256;
 bytes32 public constant CALLBACK_SUCCESS=keccak256("NanoV3FlashLoan.success");
 address public immutable engine;
 address public immutable pool;
 address public immutable derivatives;
 address public immutable treasury;
 address public immutable wbnb;
 address public constant DEAD=0x000000000000000000000000000000000000dEaD;
 uint256 public strategyPoolId;
 uint256 public minTokenOut=1;
 uint256 public minWbnbOut=1;
 uint256 public lendingReserve;
 bool private _flashActive;
 struct ReceiptPair { address asset; address pt; address yt; bool exists; }
 mapping(uint256=>ReceiptPair) public receiptPairs;
 mapping(uint256=>bytes32) public hedgePosition;
 event ReserveFunded(address indexed from,uint256 amount);
 event FlashLoopExecuted(uint256 indexed poolId,uint8 loops,uint256 exposure,uint256 flashDebt,uint256 fee);
 event BuybackBurned(uint256 indexed poolId,address indexed token,uint256 wbnbIn,uint256 tokenBurned);
 event ReceiptPairCreated(uint256 indexed vaultId,address pt,address yt);
 event ReceiptsMinted(uint256 indexed vaultId,address indexed user,uint256 amount);
 event ReceiptsRedeemed(uint256 indexed vaultId,address indexed user,uint256 amount);
 event HedgeRebalanced(uint256 indexed vaultId,address indexed account,bytes32 positionKey,bool isLong,uint256 notional);
 constructor(address engine_,address pool_,address derivatives_,address treasury_,address wbnb_) Ownable(msg.sender) {
  require(engine_.code.length>0&&pool_.code.length>0&&derivatives_.code.length>0&&treasury_.code.length>0&&wbnb_.code.length>0,"CONFIG");
  engine=engine_;pool=pool_;derivatives=derivatives_;treasury=treasury_;wbnb=wbnb_;
 }
 function setStrategyPool(uint256 id,uint256 minToken,uint256 minWrapped) external onlyOwner {
  require(id>0&&minToken>0&&minWrapped>0,"POOL_CONFIG");
  strategyPoolId=id;minTokenOut=minToken;minWbnbOut=minWrapped;
 }
 function depositLendingReserve(uint256 amount) external nonReentrant {
  require(amount>0,"AMOUNT");IERC20(wbnb).safeTransferFrom(msg.sender,address(this),amount);
  lendingReserve+=amount;emit ReserveFunded(msg.sender,amount);
 }
 function withdrawLendingReserve(uint256 amount,address to) external onlyOwner nonReentrant {
  require(to!=address(0)&&amount>0&&amount<=lendingReserve,"RESERVE");
  lendingReserve-=amount;IERC20(wbnb).safeTransfer(to,amount);
 }
 /// @dev Called by the yield engine after it transfers initial WBNB to this adapter.
 function executeLoop(address token,uint256 initialAmount,uint8 loops) external nonReentrant returns(uint256 collateralValue,uint256 debtValue) {
  require(msg.sender==engine&&token==wbnb&&initialAmount>0&&loops>=2&&loops<=5&&strategyPoolId>0,"LOOP");
  uint256 flashAmount=initialAmount*(loops-1);
  uint256 beforeBalance=IERC20(wbnb).balanceOf(address(this));
  require(beforeBalance>=initialAmount+lendingReserve,"RESERVE");
  bytes memory data=abi.encode(strategyPoolId,loops,minTokenOut,minWbnbOut);
  _flashActive=true;
  INanoV3PoolAdapter(pool).flashLoan(address(this),wbnb,flashAmount,data);
  _flashActive=false;
  uint256 afterBalance=IERC20(wbnb).balanceOf(address(this));
  require(afterBalance>=initialAmount,"RESERVE_LOSS");
  uint256 reserveNow=afterBalance-initialAmount;
  if(reserveNow<lendingReserve) lendingReserve=reserveNow;
  else if(reserveNow>lendingReserve) lendingReserve=reserveNow;
  IERC20(wbnb).safeTransfer(engine,initialAmount);
  collateralValue=initialAmount+flashAmount;
  debtValue=flashAmount;
  require(collateralValue*10_000/debtValue>=12_000,"HEALTH_FACTOR");
 }
 function onNanoV3FlashLoan(address,address token,uint256 amount,uint256 fee,bytes calldata data) external returns(bytes32) {
  require(msg.sender==pool&&_flashActive&&token==wbnb,"FLASH_ONLY");
  (uint256 id,uint8 loops,uint256 minToken,uint256 minWrapped)=abi.decode(data,(uint256,uint8,uint256,uint256));
  (address target,,,,,bool enabled)=INanoV3PoolAdapter(pool).poolState(id);require(enabled,"POOL");
  IERC20(wbnb).forceApprove(pool,type(uint256).max);
  IERC20(target).forceApprove(pool,type(uint256).max);
  uint256 running=amount;
  for(uint256 i;i<loops;i++){
   uint256 bought=INanoV3PoolAdapter(pool).flashContextSwapExactInput(id,true,running,minToken,address(this));
   running=INanoV3PoolAdapter(pool).flashContextSwapExactInput(id,false,bought,minWrapped,address(this));
  }
  require(IERC20(wbnb).balanceOf(address(this))>=amount+fee,"FLASH_REPAYMENT");
  IERC20(wbnb).safeTransfer(pool,amount+fee);
  return CALLBACK_SUCCESS;
 }
 function buybackAndBurn(uint256 poolId,uint256 wbnbAmount,uint256 minAmountOut) public nonReentrant returns(uint256 burned) {
  require(wbnbAmount>0&&minAmountOut>0,"BUYBACK");
  (address target,,,,,bool enabled)=INanoV3PoolAdapter(pool).poolState(poolId);require(enabled,"POOL");
  IERC20(wbnb).safeTransferFrom(msg.sender,address(this),wbnbAmount);
  IERC20(wbnb).forceApprove(pool,wbnbAmount);
  burned=INanoV3PoolAdapter(pool).swapExactInput(poolId,true,wbnbAmount,minAmountOut,address(this));
  IERC20(target).safeTransfer(DEAD,burned);emit BuybackBurned(poolId,target,wbnbAmount,burned);
 }
 function settleBuybackAuction(uint256 poolId,uint256 wbnbAmount,uint256 minAmountOut) external returns(uint256) {
  return buybackAndBurn(poolId,wbnbAmount,minAmountOut);
 }
 function createReceiptPair(uint256 vaultId) external nonReentrant returns(address pt,address yt) {
  require(!receiptPairs[vaultId].exists,"RECEIPTS");
  (address asset,,,,bool enabled)=INanoV3EngineAdapter(engine).vaults(vaultId);require(enabled&&asset.code.length>0,"VAULT");
  pt=address(new NanoV3ReceiptToken(string.concat("Nano Principal ",vaultId.toString()),string.concat("nPT-",vaultId.toString()),address(this)));
  yt=address(new NanoV3ReceiptToken(string.concat("Nano Yield ",vaultId.toString()),string.concat("nYT-",vaultId.toString()),address(this)));
  receiptPairs[vaultId]=ReceiptPair(asset,pt,yt,true);emit ReceiptPairCreated(vaultId,pt,yt);
 }
 function depositPtYt(uint256 vaultId,uint256 amount) external nonReentrant {
  ReceiptPair memory p=receiptPairs[vaultId];require(p.exists&&amount>0,"RECEIPTS");
  IERC20(p.asset).safeTransferFrom(msg.sender,address(this),amount);
  INanoV3ReceiptMinter(p.pt).mint(msg.sender,amount);INanoV3ReceiptMinter(p.yt).mint(msg.sender,amount);
  emit ReceiptsMinted(vaultId,msg.sender,amount);
 }
 function redeemPtYt(uint256 vaultId,uint256 amount) external nonReentrant {
  ReceiptPair memory p=receiptPairs[vaultId];require(p.exists&&amount>0,"RECEIPTS");
  INanoV3ReceiptMinter(p.pt).burn(msg.sender,amount);INanoV3ReceiptMinter(p.yt).burn(msg.sender,amount);
  IERC20(p.asset).safeTransfer(msg.sender,amount);emit ReceiptsRedeemed(vaultId,msg.sender,amount);
 }
 function compoundAlmYield(uint256 vaultId) external nonReentrant returns(uint256) {
  return INanoV3EngineAdapter(engine).compoundAlmYield(vaultId);
 }
 function rebalanceDeltaNeutral(uint256 vaultId,address account,uint32 subId,uint256 margin,uint128 notional,uint8 leverage,bool spotIsLong) external nonReentrant returns(bytes32 key) {
  require(account!=address(0)&&margin>0&&notional>0,"HEDGE");
  if(INanoV3DerivativesAdapter(derivatives).oracleFeed()!=address(0)) INanoV3DerivativesAdapter(derivatives).refreshOraclePriceWbnb();
  IERC20(wbnb).safeTransferFrom(msg.sender,address(this),margin);IERC20(wbnb).forceApprove(derivatives,margin);
  INanoV3DerivativesAdapter(derivatives).depositMarginFor(account,subId,margin);
  bool hedgeLong=!spotIsLong;bytes32 old=hedgePosition[vaultId];
  if(old!=bytes32(0)) key=INanoV3DerivativesAdapter(derivatives).adjustHedge(old,notional,leverage,hedgeLong);
  else key=INanoV3DerivativesAdapter(derivatives).openHedge(account,subId,notional,leverage,hedgeLong);
  hedgePosition[vaultId]=key;emit HedgeRebalanced(vaultId,account,key,hedgeLong,notional);
 }
 function closeDeltaNeutralHedge(uint256 vaultId) external nonReentrant {
  bytes32 key=hedgePosition[vaultId];require(key!=bytes32(0),"HEDGE");
  if(INanoV3DerivativesAdapter(derivatives).oracleFeed()!=address(0)) INanoV3DerivativesAdapter(derivatives).refreshOraclePriceWbnb();
  INanoV3DerivativesAdapter(derivatives).closeHedge(key);delete hedgePosition[vaultId];
 }
}
