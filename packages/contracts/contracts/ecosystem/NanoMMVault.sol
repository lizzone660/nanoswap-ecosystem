// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
interface INanoMMRouter {
 function getAmountsOut(uint256,address[] calldata) external view returns(uint256[] memory);

}
contract NanoMMVault is Ownable,ReentrancyGuard {
 using SafeERC20 for IERC20;
 bytes32 private constant DOMAIN_TYPEHASH=keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
 bytes32 private constant TYPEHASH=keccak256("Rebalance(address keeper,address router,address tokenIn,address tokenOut,uint256 amountIn,uint256 minOut,uint256 deadline,uint256 nonce)");
 bytes32 private constant ARBITRAGE_TYPEHASH=keccak256("TriDexArbitrage(address keeper,address tokenA,address tokenB,uint256 amountIn,uint256 minProfit,uint256 deadline,uint256 nonce)");
 bytes32 private constant NAME_HASH=keccak256("NanoMMVault");
 bytes32 private constant VERSION_HASH=keccak256("1");
 address public immutable treasury; address public immutable nano; address public immutable wbnb;
 address public immutable nanoRouter; address public immutable pancakeRouter; address public immutable biswapRouter;
 address public keeperSigner; mapping(address=>bool) public keepers; mapping(address=>uint256) public keeperNonces;
 event KeeperSet(address indexed keeper,bool allowed); event KeeperSignerSet(address indexed signer);
 event Rebalanced(address indexed keeper,address indexed router,address indexed tokenIn,address tokenOut,uint256 amountIn,uint256 amountOut);
 event TriDexArbitrageExecuted(address indexed keeper,address indexed buyRouter,address indexed sellRouter,address tokenA,address tokenB,uint256 amountIn,uint256 amountOut,uint256 profit);
 constructor(address t,address n,address w,address nr,address pr,address br) Ownable(msg.sender) {
  require(t!=address(0)&&n!=address(0)&&w!=address(0),"ARGS");require(nr.code.length>0&&pr.code.length>0&&br.code.length>0,"ROUTER");
  treasury=t;nano=n;wbnb=w;nanoRouter=nr;pancakeRouter=pr;biswapRouter=br;keeperSigner=msg.sender;keepers[msg.sender]=true;
 }
 modifier onlyKeeper(){require(keepers[msg.sender],"KEEPER");_;}
 function setKeeper(address k,bool yes) external onlyOwner{require(k!=address(0),"KEEPER");keepers[k]=yes;emit KeeperSet(k,yes);}
 function setKeeperSigner(address s) external onlyOwner{require(s!=address(0),"SIGNER");keeperSigner=s;emit KeeperSignerSet(s);}
 function domainSeparator() public view returns(bytes32){return keccak256(abi.encode(DOMAIN_TYPEHASH,NAME_HASH,VERSION_HASH,block.chainid,address(this)));}
 function rebalanceSwap(address r,address ti,address to,uint256 a,uint256 m,uint256 d) external onlyKeeper nonReentrant returns(uint256){return _rebalance(msg.sender,r,ti,to,a,m,d);}
 function executeSignedRebalance(address k,address r,address ti,address to,uint256 a,uint256 m,uint256 d,uint256 nonce,bytes calldata sig) external nonReentrant returns(uint256){
  require(k!=address(0)&&msg.sender==k,"KEEPER_CALLER");require(nonce==keeperNonces[k],"NONCE");
  bytes32 h=keccak256(abi.encode(TYPEHASH,k,r,ti,to,a,m,d,nonce));address signer=ECDSA.recover(keccak256(abi.encodePacked("\x19\x01",domainSeparator(),h)),sig);
  require(signer==keeperSigner,"BAD_SIGNATURE");keeperNonces[k]=nonce+1;return _rebalance(k,r,ti,to,a,m,d);
 }
 // Signed two-leg arbitrage: buy tokenB at the best of three venues, then sell it at the best reverse quote.
 function executeSignedTriDexArbitrage(address k,address tokenA,address tokenB,uint256 amountIn,uint256 minProfit,uint256 deadline,uint256 nonce,bytes calldata sig) external nonReentrant returns(uint256 profit){
  require(k!=address(0)&&msg.sender==k,"KEEPER_CALLER");require(nonce==keeperNonces[k],"NONCE");
  bytes32 h=keccak256(abi.encode(ARBITRAGE_TYPEHASH,k,tokenA,tokenB,amountIn,minProfit,deadline,nonce));
  address signer=ECDSA.recover(keccak256(abi.encodePacked("\x19\x01",domainSeparator(),h)),sig);
  require(signer==keeperSigner,"BAD_SIGNATURE");
  require(tokenA!=address(0)&&tokenB!=address(0)&&tokenA!=tokenB&&amountIn>0&&deadline>=block.timestamp&&deadline<=block.timestamp+300,"ARBITRAGE_ARGS");
  uint256 initialA=IERC20(tokenA).balanceOf(address(this));require(initialA>=amountIn,"VAULT_BALANCE");
  address[3] memory venues=[nanoRouter,pancakeRouter,biswapRouter];
  address buyRouter;address sellRouter;uint256 bestBuyOut;uint256 bestSellOut;
  address[] memory path=new address[](2);path[0]=tokenA;path[1]=tokenB;
  for(uint256 i;i<3;i++){uint256[] memory q=INanoMMRouter(venues[i]).getAmountsOut(amountIn,path);require(q.length==2,"BUY_QUOTE");if(q[1]>bestBuyOut){bestBuyOut=q[1];buyRouter=venues[i];}}
  path[0]=tokenB;path[1]=tokenA;
  for(uint256 i;i<3;i++){uint256[] memory q=INanoMMRouter(venues[i]).getAmountsOut(bestBuyOut,path);require(q.length==2,"SELL_QUOTE");if(q[1]>bestSellOut){bestSellOut=q[1];sellRouter=venues[i];}}
  require(bestBuyOut>0&&bestSellOut>=amountIn+minProfit,"NO_ARBITRAGE");
  uint256 beforeB=IERC20(tokenB).balanceOf(address(this));
  IERC20(tokenA).forceApprove(buyRouter,amountIn);
  _swapRouter(buyRouter,tokenA,tokenB,amountIn,bestBuyOut*9950/10000,deadline);
  IERC20(tokenA).forceApprove(buyRouter,0);
  uint256 bought=IERC20(tokenB).balanceOf(address(this))-beforeB;require(bought>0,"ZERO_BUY");
  IERC20(tokenB).forceApprove(sellRouter,bought);
  _swapRouter(sellRouter,tokenB,tokenA,bought,amountIn+minProfit,deadline);
  IERC20(tokenB).forceApprove(sellRouter,0);
  uint256 finalA=IERC20(tokenA).balanceOf(address(this));
  require(finalA>=initialA+minProfit,"PROFIT_CHECK");
  profit=finalA-initialA;keeperNonces[k]=nonce+1;
  emit TriDexArbitrageExecuted(k,buyRouter,sellRouter,tokenA,tokenB,amountIn,finalA,profit);
 }
 function _path(address a,address b) private pure returns(address[] memory p){p=new address[](2);p[0]=a;p[1]=b;}
 function _rebalance(address k,address r,address ti,address to,uint256 a,uint256 m,uint256 d) private returns(uint256 out){
  require(r==nanoRouter||r==pancakeRouter||r==biswapRouter,"ROUTER_NOT_ALLOWED");
  require(ti!=address(0)&&to!=address(0)&&ti!=to&&a>0&&d>=block.timestamp&&d<=block.timestamp+300,"TRADE_ARGS");
  IERC20(ti).forceApprove(r,a);out=_swapRouter(r,ti,to,a,m,d);IERC20(ti).forceApprove(r,0);
  require(out>=m,"MIN_OUT");emit Rebalanced(k,r,ti,to,a,out);
 }
 function _swapRouter(address r,address ti,address to,uint256 amount,uint256 minOut,uint256 deadline) private returns(uint256 out){
  (bool ok,bytes memory data)=r.call(abi.encodeWithSignature("swapExactTokensForTokens(uint256,uint256,address[],address,uint256)",amount,minOut,_path(ti,to),address(this),deadline));
  if(!ok){assembly{revert(add(data,32),mload(data))}}
  if(data.length==32) out=abi.decode(data,(uint256));
  else {uint256[] memory amounts=abi.decode(data,(uint256[]));require(amounts.length>=2,"ROUTER_RESULT");out=amounts[amounts.length-1];}
 }
 receive() external payable {}
}
