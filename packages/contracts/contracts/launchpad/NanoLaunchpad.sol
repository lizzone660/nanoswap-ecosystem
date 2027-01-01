// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/Pausable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import "./NanoBondingCurve.sol";
interface INanoCurveTokenDeployer { function deploy(string calldata name_,string calldata symbol_,uint256 supply,address creator,address curve,address treasury,uint16 buyTaxBps,uint16 sellTaxBps,uint16 maxWalletBps,address[3] calldata venueExempt) external returns(address); }
/// @custom:website https://nanoswapp.netlify.app
contract NanoLaunchpad is Ownable,Pausable,ReentrancyGuard {
 uint256 public constant PROMO_COUNT=500;uint256 public constant PROMO_MIN_INITIAL_BUY_USD_E8=0;
 string public constant PLATFORM_URL = "https://nanoswapp.netlify.app";uint256 public constant FREE_PER_WALLET=2;uint256 public constant MIN_DEV_BUY_USD_E8=1_000_000_000;
 uint256 public totalCreated;uint256 public promoLaunchesUsed;address public treasury;address public immutable priceFeed;address public tokenDeployer;address public creatorSuite;address[3] public adapters;mapping(address=>uint256) public freeCreated;mapping(address=>uint256) public creatorPromoCount;address[] public curves;
 event CurveCreated(address indexed creator,address indexed token,address curve,uint256 index,bool promo);event DexSelection(address indexed curve,uint8 selectedDexMask);
 event TokenLaunched(address indexed creator,address indexed token,address indexed curve,uint256 index,bool promo,string platformUrl);
 constructor(address sink,address feed,address[3] memory venues) Ownable(msg.sender){require(sink!=address(0)&&feed!=address(0),"ARGS");treasury=sink;priceFeed=feed;adapters=venues;}
 function setTokenDeployer(address deployer) external onlyOwner {require(tokenDeployer==address(0)&&deployer.code.length>0,"TOKEN_DEPLOYER");tokenDeployer=deployer;}
 function setCreatorSuite(address suite) external onlyOwner {require(creatorSuite==address(0)&&suite.code.length>0,"CREATOR_SUITE");creatorSuite=suite;}
 function pause() external onlyOwner{_pause();}function unpause() external onlyOwner{_unpause();}
 function minimumDevBuyWei() public view returns(uint256){return _minimumBuyWei(MIN_DEV_BUY_USD_E8);}
 function minimumPromoDevBuyWei() public pure returns(uint256){return 0;}
 function _minimumBuyWei(uint256 usdE8) private view returns(uint256){(uint80 roundId,int256 answer,,uint256 updated,uint80 answeredInRound)=IPriceFeed(priceFeed).latestRoundData();require(answer>0&&updated>0&&updated<=block.timestamp&&block.timestamp-updated<=1 days&&answeredInRound>=roundId,"BAD_ORACLE");uint8 d=IPriceFeed(priceFeed).decimals();require(d<=18,"FEED_DECIMALS");uint256 normalized=uint256(answer)*(10**(18-d));return Math.mulDiv(usdE8,1e28,normalized);}
 function curveFeeBpsForIndex(uint256 index) public pure returns(uint16){require(index>0,"INDEX");return index<=PROMO_COUNT?0:25;}
 function migrationFeeUsdE8ForIndex(uint256 index) public pure returns(uint256){require(index>0,"INDEX");return 5_000_000_000;}
 function createToken(string calldata name_,string calldata symbol_,uint256 supply,uint16 buyTax,uint16 sellTax,uint16 maxWalletBps) external payable whenNotPaused nonReentrant returns(address token,address curve){return _createToken(msg.sender,name_,symbol_,supply,buyTax,sellTax,maxWalletBps,7);}
 function createTokenWithDexSelection(string calldata name_,string calldata symbol_,uint256 supply,uint16 buyTax,uint16 sellTax,uint16 maxWalletBps,uint8 selectedDexMask) external payable whenNotPaused nonReentrant returns(address token,address curve){require(selectedDexMask>0&&selectedDexMask<=7&&(selectedDexMask&1)!=0,"DEX_SELECTION");return _createToken(msg.sender,name_,symbol_,supply,buyTax,sellTax,maxWalletBps,selectedDexMask);}
 function createTokenFor(address creator,string calldata name_,string calldata symbol_,uint256 supply,uint16 buyTax,uint16 sellTax,uint16 maxWalletBps) external payable whenNotPaused nonReentrant returns(address token,address curve){require((msg.sender==creatorSuite||msg.sender==owner())&&creator!=address(0),"CREATOR_SUITE_ONLY");return _createToken(creator,name_,symbol_,supply,buyTax,sellTax,maxWalletBps,7);}
 function createTokenForWithDexMask(address creator,string calldata name_,string calldata symbol_,uint256 supply,uint16 buyTax,uint16 sellTax,uint16 maxWalletBps,uint8 selectedDexMask) external payable whenNotPaused nonReentrant returns(address token,address curve){require((msg.sender==creatorSuite||msg.sender==owner())&&creator!=address(0),"CREATOR_SUITE_ONLY");require(selectedDexMask>0&&selectedDexMask<=7&&(selectedDexMask&1)!=0,"DEX_SELECTION");return _createToken(creator,name_,symbol_,supply,buyTax,sellTax,maxWalletBps,selectedDexMask);}
 function _createToken(address creator,string calldata name_,string calldata symbol_,uint256 supply,uint16 buyTax,uint16 sellTax,uint16 maxWalletBps,uint8 selectedDexMask) private returns(address token,address curve){
  uint256 index=totalCreated+1;bool promo=promoLaunchesUsed<PROMO_COUNT&&creatorPromoCount[creator]<FREE_PER_WALLET;if(promo){creatorPromoCount[creator]++;freeCreated[creator]++;promoLaunchesUsed++;}
  if(promo)require(msg.value==0,"PROMO_NO_INITIAL_BUY");else require(msg.value>=minimumDevBuyWei(),"DEV_BUY");address[3] memory venues=adapters;
  NanoBondingCurve c=new NanoBondingCurve(treasury,priceFeed,curveFeeBpsForIndex(promo?1:PROMO_COUNT+1),migrationFeeUsdE8ForIndex(index),venues);c.setSelectedDexMask(selectedDexMask);
  require(tokenDeployer!=address(0),"TOKEN_DEPLOYER_NOT_SET");NanoCurveToken t=NanoCurveToken(INanoCurveTokenDeployer(tokenDeployer).deploy(name_,symbol_,supply,creator,address(c),treasury,buyTax,sellTax,maxWalletBps,venues));c.bindToken(address(t),promo,creator);
  token=address(t);curve=address(c);curves.push(curve);totalCreated=index;if(msg.value>0)c.buyFor{value:msg.value}(creator,0);emit CurveCreated(creator,token,curve,index,promo);emit DexSelection(curve,selectedDexMask);string memory platformUrl = "https://nanoswapp.netlify.app";emit TokenLaunched(creator,token,curve,index,promo,platformUrl);
 }
 function setAdapters(address[3] calldata venues) external onlyOwner{adapters=venues;}function setTreasury(address sink) external onlyOwner{require(sink!=address(0),"SINK");treasury=sink;}function curveCount() external view returns(uint256){return curves.length;}
}
