// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/access/Ownable.sol";

interface INanoLensPair { function token0() external view returns(address); function token1() external view returns(address); function getReserves() external view returns(uint112,uint112,uint32); }
interface INanoLensRouter { function getAmountsOut(uint amountIn,address[] calldata path) external view returns(uint[] memory amounts); }

contract NanoLens is Ownable {
 struct PoolData { address pair; address token0; address token1; uint112 reserve0; uint112 reserve1; uint32 updatedAt; }
 struct Snapshot { PoolData[] pools; uint256 curveRaisedUsd; uint256 curveTargetUsd; uint256 promoSpotsRemaining; uint256 nanoSwapPrice; uint256 pancakePrice; uint256 biswapPrice; int256 pancakeSpreadBps; int256 biswapSpreadBps; }
 address public nanoToken; address public nanoRouter; address public pancakeRouter; address public biswapRouter; address public curve;
 bytes4 public curveRaisedSelector; uint256 public constant CURVE_TARGET_USD=51_000e18; uint256 public constant PROMO_LIMIT=250; uint256 public promoCreated;
 event SourcesConfigured(address indexed nano,address indexed curve_);
 constructor(address nano,address nr,address pr,address br,address curve_) Ownable(msg.sender) { configure(nano,nr,pr,br,curve_); }
 function configure(address nano,address nr,address pr,address br,address curve_) public onlyOwner {
  require(nano!=address(0) && nr.code.length>0 && pr.code.length>0 && br.code.length>0,"CONFIG"); nanoToken=nano;nanoRouter=nr;pancakeRouter=pr;biswapRouter=br;curve=curve_;emit SourcesConfigured(nano,curve_);
 }
 function setCurveRaisedSelector(bytes4 selector) external onlyOwner { curveRaisedSelector=selector; }
 function setPromoCreated(uint256 count) external onlyOwner { require(count<=PROMO_LIMIT,"PROMO");promoCreated=count; }
 function snapshot(address[] calldata pairs,address quoteToken,uint256 quoteAmount) external view returns(Snapshot memory s) {
  require(pairs.length<=30,"TOO_MANY"); s.pools=new PoolData[](pairs.length);
  for(uint256 i;i<pairs.length;i++){ INanoLensPair p=INanoLensPair(pairs[i]); (uint112 r0,uint112 r1,uint32 ts)=p.getReserves();s.pools[i]=PoolData(pairs[i],p.token0(),p.token1(),r0,r1,ts); }
  s.curveTargetUsd=CURVE_TARGET_USD;s.promoSpotsRemaining=PROMO_LIMIT-promoCreated;
  if(curve!=address(0) && curveRaisedSelector!=bytes4(0)){ (bool ok,bytes memory data)=curve.staticcall(abi.encodeWithSelector(curveRaisedSelector)); if(ok && data.length>=32)s.curveRaisedUsd=abi.decode(data,(uint256)); }
  if(quoteToken!=address(0) && quoteAmount>0){ s.nanoSwapPrice=_quote(nanoRouter,quoteToken,quoteAmount);s.pancakePrice=_quote(pancakeRouter,quoteToken,quoteAmount);s.biswapPrice=_quote(biswapRouter,quoteToken,quoteAmount);
   if(s.nanoSwapPrice>0){s.pancakeSpreadBps=(int256(s.pancakePrice)-int256(s.nanoSwapPrice))*10_000/int256(s.nanoSwapPrice);s.biswapSpreadBps=(int256(s.biswapPrice)-int256(s.nanoSwapPrice))*10_000/int256(s.nanoSwapPrice);}
  }
 }
 function _quote(address router,address token,uint256 amount) private view returns(uint256) { address[] memory path=new address[](2);path[0]=token;path[1]=nanoToken;try INanoLensRouter(router).getAmountsOut(amount,path) returns(uint[] memory a){return a.length==2?a[1]:0;}catch{return 0;} }
}