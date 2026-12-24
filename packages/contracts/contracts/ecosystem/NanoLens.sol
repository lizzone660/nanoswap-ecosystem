// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
interface INanoLensPair { function token0() external view returns(address); function token1() external view returns(address); function getReserves() external view returns(uint112,uint112,uint32); }
interface INanoLensRouter { function getAmountsOut(uint amountIn,address[] calldata path) external view returns(uint[] memory amounts); }
interface INanoLaunchpadViews { function totalCreated() external view returns(uint256); function PROMO_COUNT() external view returns(uint256); }
interface INanoMigrationViews { function reserveWei() external view returns(uint256); function targetBnbWei() external view returns(uint256); }
/// @custom:website https://nanoswapp.netlify.app
contract NanoLens is Ownable {
 struct PoolData { address pair; address token0; address token1; uint112 reserve0; uint112 reserve1; uint32 updatedAt; }
 struct Snapshot { PoolData[] pools; uint256 curveRaisedUsd; uint256 curveTargetUsd; uint256 promoSpotsRemaining; uint256 nanoSwapPrice; uint256 pancakePrice; uint256 biswapPrice; int256 pancakeSpreadBps; int256 biswapSpreadBps; }
 address public nanoToken; address public nanoRouter; address public pancakeRouter; address public biswapRouter; address public curve;
 address public launchpad; address public migrationController;
 uint256 public constant CURVE_TARGET_USD=51_000e18; uint256 public constant PROMO_LIMIT=5999;
 event SourcesConfigured(address indexed nano,address indexed launchpad,address indexed migrationController);
 constructor(address nano,address nr,address pr,address br,address curve_) Ownable(msg.sender){configure(nano,nr,pr,br,curve_);}
 function configure(address nano,address nr,address pr,address br,address curve_) public onlyOwner{
 require(nano!=address(0)&&nr.code.length>0&&pr.code.length>0&&br.code.length>0,"CONFIG");nanoToken=nano;nanoRouter=nr;pancakeRouter=pr;biswapRouter=br;curve=curve_;emit SourcesConfigured(nano,launchpad,migrationController);
 }
 function configureAuthoritativeSources(address launch,address migration) external onlyOwner{require(launch.code.length>0&&migration.code.length>0,"SOURCES");launchpad=launch;migrationController=migration;emit SourcesConfigured(nanoToken,launch,migration);}
 function snapshot(address[] calldata pairs,address quoteToken,uint256 quoteAmount) external view returns(Snapshot memory s){
 require(pairs.length<=30,"TOO_MANY");s.pools=new PoolData[](pairs.length);
 for(uint256 i;i<pairs.length;i++){INanoLensPair p=INanoLensPair(pairs[i]);(uint112 r0,uint112 r1,uint32 ts)=p.getReserves();s.pools[i]=PoolData(pairs[i],p.token0(),p.token1(),r0,r1,ts);}
 s.curveTargetUsd=CURVE_TARGET_USD;
 if(launchpad!=address(0)){uint256 created=INanoLaunchpadViews(launchpad).totalCreated();uint256 promo=INanoLaunchpadViews(launchpad).PROMO_COUNT();s.promoSpotsRemaining=created>=promo?0:promo-created;}
 if(migrationController!=address(0)){uint256 raised=INanoMigrationViews(migrationController).reserveWei();uint256 target=INanoMigrationViews(migrationController).targetBnbWei();if(target>0)s.curveRaisedUsd=Math.min(CURVE_TARGET_USD,Math.mulDiv(raised,CURVE_TARGET_USD,target));}
 if(quoteToken!=address(0)&&quoteAmount>0){s.nanoSwapPrice=_quote(nanoRouter,quoteToken,quoteAmount);s.pancakePrice=_quote(pancakeRouter,quoteToken,quoteAmount);s.biswapPrice=_quote(biswapRouter,quoteToken,quoteAmount);if(s.nanoSwapPrice>0){s.pancakeSpreadBps=(int256(s.pancakePrice)-int256(s.nanoSwapPrice))*10_000/int256(s.nanoSwapPrice);s.biswapSpreadBps=(int256(s.biswapPrice)-int256(s.nanoSwapPrice))*10_000/int256(s.nanoSwapPrice);}}
 }
 function _quote(address router,address token,uint256 amount) private view returns(uint256){address[] memory path=new address[](2);path[0]=token;path[1]=nanoToken;try INanoLensRouter(router).getAmountsOut(amount,path) returns(uint[] memory a){return a.length==2?a[1]:0;}catch{return 0;}}
}