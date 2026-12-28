// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
interface INanoV2Factory { function getPair(address,address) external view returns(address); }
interface INanoV2Router {
 function factory() external view returns(address);
 function getAmountsOut(uint256,address[] calldata) external view returns(uint256[] memory);
 function swapExactTokensForTokens(uint256,uint256,address[] calldata,address,uint256) external returns(uint256[] memory);
 function addLiquidity(address,address,uint256,uint256,uint256,uint256,address,uint256) external returns(uint256,uint256,uint256);
}
interface INanoCustomRouter {
 function addLiquidity(address,address,uint256,uint256,address) external returns(uint256);
}
interface IWrappedNative is IERC20 { function deposit() external payable; function withdraw(uint256) external; }
contract TriDexRouterAdapter is Ownable,ReentrancyGuard {
 using SafeERC20 for IERC20;
 address public immutable router; address public immutable nano; address public immutable wbnb; address public immutable treasury;
 bool public immutable customNanoRouter; uint16 public slippageBps=100;
 address public constant DEAD=0x000000000000000000000000000000000000dEaD;
 event TreasuryLiquidity(address indexed asset,uint256 assetUsed,uint256 nanoUsed,address indexed lpRecipient);
 event NativeLiquidity(address indexed token,uint256 tokenUsed,uint256 bnbUsed,address indexed lpRecipient);
 constructor(address r,address n,address w,address t,bool customRouter) Ownable(msg.sender) {
  require(r!=address(0)&&n!=address(0)&&w!=address(0)&&t!=address(0),"ARGS"); router=r;nano=n;wbnb=w;treasury=t;customNanoRouter=customRouter;
 }
 modifier onlyTreasury(){require(msg.sender==treasury,"TREASURY_ONLY");_;}
 function setSlippageBps(uint16 value) external onlyOwner {require(value<=1000,"SLIPPAGE");slippageBps=value;}
 function pairForToken(address token) external view returns(address pair) { require(token!=address(0),"TOKEN"); address f=INanoV2Router(router).factory(); require(f!=address(0),"FACTORY"); pair=INanoV2Factory(f).getPair(token,wbnb); require(pair!=address(0)&&pair.code.length>0,"PAIR_MISSING"); }
 function addLiquidityFromTreasury(address asset,uint256 amount,address recipient) external onlyTreasury nonReentrant returns(uint256 usedAsset,uint256 usedNano) {
  require(asset!=address(0)&&asset!=nano&&asset!=wbnb&&amount>1&&recipient==DEAD,"ARGS");
  IERC20(asset).safeTransferFrom(msg.sender,address(this),amount);
  uint256 nanoInput=amount/2;uint256 bnbInput=amount-nanoInput;
  address[] memory nanoPath=new address[](2);nanoPath[0]=asset;nanoPath[1]=nano;
  address[] memory bnbPath=new address[](2);bnbPath[0]=asset;bnbPath[1]=wbnb;
  IERC20(asset).forceApprove(router,amount);
  uint256[] memory nq=INanoV2Router(router).getAmountsOut(nanoInput,nanoPath);
  uint256[] memory bq=INanoV2Router(router).getAmountsOut(bnbInput,bnbPath);
  require(nq.length==2&&bq.length==2&&nq[1]>0&&bq[1]>0,"NO_ROUTE");
  uint256[] memory nr=INanoV2Router(router).swapExactTokensForTokens(nanoInput,nq[1]*(10_000-slippageBps)/10_000,nanoPath,address(this),block.timestamp);
  uint256[] memory br=INanoV2Router(router).swapExactTokensForTokens(bnbInput,bq[1]*(10_000-slippageBps)/10_000,bnbPath,address(this),block.timestamp);
  IERC20(asset).forceApprove(router,0);
  uint256 nanoAmount=nr[nr.length-1];uint256 wbnbAmount=br[br.length-1];
  IERC20(nano).forceApprove(router,nanoAmount);IERC20(wbnb).forceApprove(router,wbnbAmount);
  if(customNanoRouter) {
   INanoCustomRouter(router).addLiquidity(nano,wbnb,nanoAmount,wbnbAmount,recipient);
   usedNano=nanoAmount;usedAsset=amount;
  } else {
   (usedNano,,)=INanoV2Router(router).addLiquidity(nano,wbnb,nanoAmount,wbnbAmount,nanoAmount*(10_000-slippageBps)/10_000,wbnbAmount*(10_000-slippageBps)/10_000,recipient,block.timestamp);
   usedAsset=amount;
  }
  IERC20(nano).forceApprove(router,0);IERC20(wbnb).forceApprove(router,0);
  uint256 nanoDust=IERC20(nano).balanceOf(address(this));uint256 wbnbDust=IERC20(wbnb).balanceOf(address(this));
  if(nanoDust>0) IERC20(nano).safeTransfer(treasury,nanoDust);
  if(wbnbDust>0) IERC20(wbnb).safeTransfer(treasury,wbnbDust);
  emit TreasuryLiquidity(asset,usedAsset,usedNano,recipient);
 }
 function addLiquidityNative(address token,uint256 tokenAmount,address recipient) external payable nonReentrant returns(uint256 usedToken,uint256 usedWbnb,uint256 liquidity) {
  require(token!=address(0)&&token!=wbnb&&tokenAmount>0&&recipient==DEAD&&msg.value>0,"ARGS");
  IERC20(token).safeTransferFrom(msg.sender,address(this),tokenAmount);
  IWrappedNative(wbnb).deposit{value:msg.value}();
  IERC20(token).forceApprove(router,tokenAmount);IERC20(wbnb).forceApprove(router,msg.value);
  if(customNanoRouter) {
   INanoCustomRouter(router).addLiquidity(token,wbnb,tokenAmount,msg.value,recipient);
   usedToken=tokenAmount;usedWbnb=msg.value;
  } else {
   (usedToken,usedWbnb,liquidity)=INanoV2Router(router).addLiquidity(token,wbnb,tokenAmount,msg.value,tokenAmount*(10_000-slippageBps)/10_000,msg.value*(10_000-slippageBps)/10_000,recipient,block.timestamp);
  }
  IERC20(token).forceApprove(router,0);IERC20(wbnb).forceApprove(router,0);
  uint256 tokenDust=IERC20(token).balanceOf(address(this));uint256 wbnbDust=IERC20(wbnb).balanceOf(address(this));
  if(tokenDust>0) IERC20(token).safeTransfer(msg.sender,tokenDust);
  if(wbnbDust>0){IWrappedNative(wbnb).withdraw(wbnbDust);(bool ok,)=payable(msg.sender).call{value:wbnbDust}("");require(ok,"BNB_REFUND");}
  emit NativeLiquidity(token,usedToken,usedWbnb,recipient);
 }
 receive() external payable {}
}
