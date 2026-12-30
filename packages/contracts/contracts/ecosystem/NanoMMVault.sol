// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
interface INanoMMRouter {
 function factory() external view returns(address);
 function getAmountsOut(uint256,address[] calldata) external view returns(uint256[] memory);
}
interface INanoMMFactory { function getPair(address,address) external view returns(address); }
interface INanoMMPair {
 function token0() external view returns(address);
 function token1() external view returns(address);
 function getReserves() external view returns(uint112,uint112,uint32);
 function swapFeeBps() external view returns(uint16);
 function feeExempt(address) external view returns(bool);
 function treasury() external view returns(address);
 function swap(address,uint256,address,address) external returns(uint256);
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
 mapping(address=>uint256) public tokenWbnbReserves; mapping(address=>uint256) public tokenAssetReserves; uint256 public totalAllocatedWbnb;
 event KeeperSet(address indexed keeper,bool allowed); event KeeperSignerSet(address indexed signer);
 event TokenReserveAllocated(address indexed token,uint256 wbnbAmount,uint256 totalTokenReserve);
 event TokenHeartbeatOrArbitrage(address indexed keeper,address indexed token,address indexed buyRouter,address sellRouter,uint256 wbnbIn,uint256 assetOut,uint256 wbnbOut,uint256 profit,uint256 remainingWbnbReserve,uint256 remainingAssetReserve);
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
  uint256 initialA=IERC20(tokenA).balanceOf(address(this));uint256 reservedA=tokenA==wbnb?totalAllocatedWbnb:tokenAssetReserves[tokenA];require(initialA>=reservedA&&amountIn<=initialA-reservedA,"VAULT_BALANCE_OR_RESERVED");
  address[3] memory venues=[nanoRouter,pancakeRouter,biswapRouter];
  address buyRouter;address sellRouter;uint256 bestBuyOut;uint256 bestSellOut;
  address[] memory path=new address[](2);path[0]=tokenA;path[1]=tokenB;
  for(uint256 i;i<3;i++){uint256[] memory q=INanoMMRouter(venues[i]).getAmountsOut(amountIn,path);require(q.length==2,"BUY_QUOTE");if(q[1]>bestBuyOut){bestBuyOut=q[1];buyRouter=venues[i];}}
  path[0]=tokenB;path[1]=tokenA;
  for(uint256 i;i<3;i++){uint256[] memory q=INanoMMRouter(venues[i]).getAmountsOut(bestBuyOut,path);require(q.length==2,"SELL_QUOTE");if(q[1]>bestSellOut){bestSellOut=q[1];sellRouter=venues[i];}}
  require(bestBuyOut>0&&bestSellOut>=amountIn+minProfit,"NO_ARBITRAGE");
  uint256 beforeB=IERC20(tokenB).balanceOf(address(this));
  IERC20(tokenA).forceApprove(buyRouter,amountIn);
  _swapRouter(buyRouter,tokenA,tokenB,amountIn,bestBuyOut*9200/10000,deadline);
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
 // Owner allocates already-funded WBNB to one token bucket. Allocations cannot exceed unassigned WBNB.
 function allocateTokenReserve(address token,uint256 wbnbAmount) external onlyOwner nonReentrant {
  require(token!=address(0)&&token!=wbnb&&wbnbAmount>0,"RESERVE_ARGS");
  uint256 balance=IERC20(wbnb).balanceOf(address(this));
  require(balance>=totalAllocatedWbnb&&wbnbAmount<=balance-totalAllocatedWbnb,"UNALLOCATED_WBNB");
  tokenWbnbReserves[token]+=wbnbAmount;totalAllocatedWbnb+=wbnbAmount;
  emit TokenReserveAllocated(token,wbnbAmount,tokenWbnbReserves[token]);
 }
 // Heartbeat mode (wbnbIn>0,minProfitOut=0) buys and isolates token inventory.
 // Close mode (wbnbIn=0) sells only that token's tracked inventory.
 // Arbitrage mode (both values >0) performs a two-router round trip and retains verified profit.
 function executeTokenHeartbeatOrArbitrage(address token,address buyRouter,address sellRouter,uint256 wbnbIn,uint256 minProfitOut) external onlyKeeper nonReentrant returns(uint256 wbnbOut){
  require(token!=address(0)&&token!=wbnb&&_allowedRouter(buyRouter)&&_allowedRouter(sellRouter),"TOKEN_TRADE_ARGS");
  uint256 reserve=tokenWbnbReserves[token];uint256 assetReserve=tokenAssetReserves[token];
  if(wbnbIn>0){
   require(wbnbIn<=reserve,"TOKEN_RESERVE");
   uint256 beforeAsset=IERC20(token).balanceOf(address(this));
   IERC20(wbnb).forceApprove(buyRouter,wbnbIn);
   uint256[] memory q=INanoMMRouter(buyRouter).getAmountsOut(wbnbIn,_path(wbnb,token));require(q.length==2&&q[1]>0,"TOKEN_BUY_QUOTE");
   _swapRouter(buyRouter,wbnb,token,wbnbIn,q[1]*9200/10000,block.timestamp+300);
   IERC20(wbnb).forceApprove(buyRouter,0);
   uint256 bought=IERC20(token).balanceOf(address(this))-beforeAsset;require(bought>0,"TOKEN_BUY_ZERO");
   tokenWbnbReserves[token]=reserve-wbnbIn;totalAllocatedWbnb-=wbnbIn;tokenAssetReserves[token]=assetReserve+bought;
   if(minProfitOut==0){emit TokenHeartbeatOrArbitrage(msg.sender,token,buyRouter,sellRouter,wbnbIn,bought,0,0,tokenWbnbReserves[token],tokenAssetReserves[token]);return 0;}
   uint256 beforeWbnb=IERC20(wbnb).balanceOf(address(this));
   IERC20(token).forceApprove(sellRouter,bought);
   uint256[] memory sellQuote=INanoMMRouter(sellRouter).getAmountsOut(bought,_path(token,wbnb));require(sellQuote.length==2,"TOKEN_SELL_QUOTE");
   _swapRouter(sellRouter,token,wbnb,bought,wbnbIn+minProfitOut,block.timestamp+300);IERC20(token).forceApprove(sellRouter,0);
   wbnbOut=IERC20(wbnb).balanceOf(address(this))-beforeWbnb;require(wbnbOut>=wbnbIn+minProfitOut,"TOKEN_PROFIT");
   tokenAssetReserves[token]=assetReserve;tokenWbnbReserves[token]+=wbnbOut;totalAllocatedWbnb+=wbnbOut;
   emit TokenHeartbeatOrArbitrage(msg.sender,token,buyRouter,sellRouter,wbnbIn,bought,wbnbOut,wbnbOut-wbnbIn,tokenWbnbReserves[token],tokenAssetReserves[token]);
   return wbnbOut;
  }
  require(assetReserve>0,"NO_TOKEN_INVENTORY");
  uint256 beforeOut=IERC20(wbnb).balanceOf(address(this));
  IERC20(token).forceApprove(sellRouter,assetReserve);
  _swapRouter(sellRouter,token,wbnb,assetReserve,minProfitOut,block.timestamp+300);IERC20(token).forceApprove(sellRouter,0);
  wbnbOut=IERC20(wbnb).balanceOf(address(this))-beforeOut;require(wbnbOut>=minProfitOut,"TOKEN_SELL_MIN");
  tokenAssetReserves[token]=0;tokenWbnbReserves[token]+=wbnbOut;totalAllocatedWbnb+=wbnbOut;
  emit TokenHeartbeatOrArbitrage(msg.sender,token,buyRouter,sellRouter,0,assetReserve,wbnbOut,0,tokenWbnbReserves[token],0);
 }
 function _allowedRouter(address r) private view returns(bool){return r==nanoRouter||r==pancakeRouter||r==biswapRouter;}
 function _path(address a,address b) private pure returns(address[] memory p){p=new address[](2);p[0]=a;p[1]=b;}
 function _rebalance(address k,address r,address ti,address to,uint256 a,uint256 m,uint256 d) private returns(uint256 out){
  require(r==nanoRouter||r==pancakeRouter||r==biswapRouter,"ROUTER_NOT_ALLOWED");
  require(ti!=address(0)&&to!=address(0)&&ti!=to&&a>0&&d>=block.timestamp&&d<=block.timestamp+300,"TRADE_ARGS");
  uint256 balanceIn=IERC20(ti).balanceOf(address(this));uint256 reservedIn=ti==wbnb?totalAllocatedWbnb:tokenAssetReserves[ti];require(balanceIn>=reservedIn&&a<=balanceIn-reservedIn,"RESERVED_BALANCE");
  IERC20(ti).forceApprove(r,a);out=_swapRouter(r,ti,to,a,m,d);IERC20(ti).forceApprove(r,0);
  require(out>=m,"MIN_OUT");emit Rebalanced(k,r,ti,to,a,out);
 }
 function _swapRouter(address r,address ti,address to,uint256 amount,uint256 minOut,uint256 deadline) private returns(uint256 out){
  require(block.timestamp<=deadline&&amount>0&&ti!=to,"SWAP_ARGS");
  (bool factoryOk,bytes memory factoryData)=r.staticcall(abi.encodeWithSignature("factory()"));
  if(!factoryOk||factoryData.length<32){
   uint256 beforeLegacyOut=IERC20(to).balanceOf(address(this));
   (bool legacyOk,bytes memory legacyData)=r.call(abi.encodeWithSignature("swapExactTokensForTokens(uint256,uint256,address[],address,uint256)",amount,minOut,_path(ti,to),address(this),deadline));
   if(!legacyOk){assembly{revert(add(legacyData,32),mload(legacyData))}}
   if(legacyData.length==32)out=abi.decode(legacyData,(uint256));
   else if(legacyData.length>=96){uint256[] memory legacyAmounts=abi.decode(legacyData,(uint256[]));require(legacyAmounts.length>=2,"ROUTER_RESULT");out=legacyAmounts[legacyAmounts.length-1];}
   else out=IERC20(to).balanceOf(address(this))-beforeLegacyOut;
   require(out>=minOut,"SLIPPAGE");return out;
  }
  address pair=INanoMMFactory(abi.decode(factoryData,(address))).getPair(ti,to);require(pair!=address(0),"PAIR");
  (bool customPair,bytes memory feeProbe)=pair.staticcall(abi.encodeWithSignature("swapFeeBps()"));
  if(!customPair||feeProbe.length<32){
   uint256 beforeExternalOut=IERC20(to).balanceOf(address(this));
   (bool ok,bytes memory data)=r.call(abi.encodeWithSignature("swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256,uint256,address[],address,uint256)",amount,minOut,_path(ti,to),address(this),deadline));
   if(!ok){assembly{revert(add(data,32),mload(data))}}
   out=IERC20(to).balanceOf(address(this))-beforeExternalOut;require(out>=minOut,"SLIPPAGE");return out;
  }
  uint256 beforeOut=IERC20(to).balanceOf(address(this));
  // Transfer first, then read reserves: taxed-token hooks may route treasury fees through this pair.
  IERC20(ti).safeTransfer(pair,amount);
  (uint112 reserve0,uint112 reserve1,)=INanoMMPair(pair).getReserves();
  address token0=INanoMMPair(pair).token0();
  uint256 reserveIn=ti==token0?uint256(reserve0):uint256(reserve1);
  uint256 reserveOut=ti==token0?uint256(reserve1):uint256(reserve0);
  require((ti==token0||ti==INanoMMPair(pair).token1())&&reserveIn>0&&reserveOut>0,"PAIR_RESERVES");
  uint256 pairBalance=IERC20(ti).balanceOf(pair);require(pairBalance>reserveIn,"NO_INPUT");
  uint256 actualIn=pairBalance-reserveIn;
  address feeAsset=ti;(bool feeAssetOk,bytes memory feeAssetData)=INanoMMPair(pair).treasury().staticcall(abi.encodeWithSignature("wbnb()"));if(feeAssetOk&&feeAssetData.length>=32)feeAsset=abi.decode(feeAssetData,(address));uint256 feeBps=(ti==feeAsset&&!INanoMMPair(pair).feeExempt(address(this)))?INanoMMPair(pair).swapFeeBps():0;
  uint256 fee=actualIn*feeBps/10_000;
  uint256 netIn=actualIn-fee;
  uint256 amountOut=netIn*reserveOut/(reserveIn+netIn);
  require(amountOut>0&&amountOut>=minOut,"SLIPPAGE");
  INanoMMPair(pair).swap(ti,amountOut,address(this),address(this));
  out=IERC20(to).balanceOf(address(this))-beforeOut;
  require(out>=minOut,"SLIPPAGE");
 }
 receive() external payable {}
}
