// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
interface ISOFeed { function latestRoundData() external view returns(uint80,int256,uint256,uint256,uint80); function decimals() external view returns(uint8); }
interface ISORouter { function swapExactTokensForTokens(uint,uint,address[] calldata,address,uint) external returns(uint); function getAmountsOut(uint,address[] calldata) external view returns(uint[] memory); }
interface ISOPair { function swapFeeBps() external view returns(uint16); }
interface ISOFactory { function getPair(address,address) external view returns(address); }
interface ISORangeManager { function placeRangeOrder(address,uint256,int24,int24,address) external returns(uint256); }
contract NanoSmartOrders is Ownable,ReentrancyGuard {
 using SafeERC20 for IERC20;
 uint256 constant BPS=10_000; address public treasury; address public immutable nano; address public immutable wbnb; address public immutable router; address public immutable priceFeed; address public rangeManager;
 mapping(address=>bool) public keepers;
 struct Stop {address user;address token;uint256 amount;uint256 stopPriceE18;uint64 expiry;address[] path;bool active;}
 struct CopyVault {address user;address token;uint256 balance;bool active;}
 struct RangeOrder {address user;address token;uint256 amount;int24 lower;int24 upper;uint64 expiry;uint256 externalId;bool active;}
 uint256 public nextStopId=1;uint256 public nextVaultId=1;uint256 public nextRangeId=1;
 mapping(uint256=>Stop) private stops;mapping(uint256=>CopyVault) public copyVaults;mapping(uint256=>RangeOrder) public rangeOrders;
 mapping(address=>uint256) public aiScanCredits;mapping(address=>uint256) public webhookCredits;
 event TrailingStopCreated(uint256 indexed id,address indexed user,uint256 amount,uint256 stopPriceE18);
 event TrailingStopExecuted(uint256 indexed id,uint256 amountOut,uint256 fee);
 event CopyVaultCreated(uint256 indexed id,address indexed user,address token,uint256 amount);
 event CopyTradeMirrored(uint256 indexed id,uint256 amountIn,uint256 amountOut,uint256 fee,uint256 profitShare);
 event DustSwept(address indexed user,address indexed outputToken,uint256 tokens,uint256 output);
 event GasRefueled(address indexed user,address indexed recipient,uint256 amount,uint256 fee);
 event RangeOrderPlaced(uint256 indexed id,address indexed user,uint256 externalId);
 event AlertCreditsPurchased(address indexed user,uint8 indexed tier,uint256 credits,uint256 feeWei);
 modifier onlyKeeper(){require(keepers[msg.sender]||msg.sender==owner(),"KEEPER");_;}
 constructor(address sink,address feed,address nano_,address wbnb_,address router_) Ownable(msg.sender){require(sink!=address(0)&&feed.code.length>0&&nano_!=address(0)&&wbnb_!=address(0)&&router_.code.length>0,"CONFIG");treasury=sink;priceFeed=feed;nano=nano_;wbnb=wbnb_;router=router_;keepers[msg.sender]=true;}
 function setKeeper(address who,bool yes) external onlyOwner{require(who!=address(0),"ZERO");keepers[who]=yes;}
 function setRangeManager(address manager) external onlyOwner{require(manager.code.length>0,"MANAGER");rangeManager=manager;}
 function setTreasury(address sink) external onlyOwner{require(sink!=address(0),"ZERO");treasury=sink;}
 function feeWei(uint256 usdE8) public view returns(uint256){(uint80 id,int256 a,,uint256 t,uint80 answered)=ISOFeed(priceFeed).latestRoundData();require(a>0&&t>0&&t<=block.timestamp&&block.timestamp-t<=1 days&&answered>=id,"ORACLE");uint8 d=ISOFeed(priceFeed).decimals();require(d<=18,"DECIMALS");return Math.mulDiv(usdE8,1e28,uint256(a)*(10**(18-d)));}
 function _payBnbFee(uint256 usdE8) private returns(uint256 f){f=feeWei(usdE8);require(msg.value>=f,"FEE");(bool ok,)=treasury.call{value:f}("");require(ok,"TREASURY");}
 function createTrailingStop(address token,uint256 amount,uint256 stopPriceE18,uint64 expiry,address[] calldata path) external nonReentrant returns(uint256 id){require(token!=address(0)&&amount>0&&stopPriceE18>0&&expiry>block.timestamp&&path.length>=2&&path[0]==token,"ARGS");IERC20(token).safeTransferFrom(msg.sender,address(this),amount);id=nextStopId++;Stop storage s=stops[id];s.user=msg.sender;s.token=token;s.amount=amount;s.stopPriceE18=stopPriceE18;s.expiry=expiry;s.active=true;for(uint i;i<path.length;i++)s.path.push(path[i]);emit TrailingStopCreated(id,msg.sender,amount,stopPriceE18);}
 function executeTrailingStop(uint256 id,uint256 minOut) external onlyKeeper nonReentrant returns(uint256 out){Stop storage s=stops[id];require(s.active&&block.timestamp<=s.expiry,"NOT_ACTIVE");uint[] memory quote=ISORouter(router).getAmountsOut(s.amount,s.path);uint256 observedPriceE18=Math.mulDiv(quote[quote.length-1],1e18,s.amount);require(observedPriceE18<=s.stopPriceE18,"NOT_TRIGGERED");s.active=false;uint256 fee=Math.mulDiv(s.amount,15,BPS);IERC20(s.token).safeTransfer(treasury,fee);IERC20(s.token).forceApprove(router,s.amount-fee);out=ISORouter(router).swapExactTokensForTokens(s.amount-fee,minOut,s.path,s.user,block.timestamp+120);IERC20(s.token).forceApprove(router,0);emit TrailingStopExecuted(id,out,fee);}
 function cancelTrailingStop(uint256 id) external nonReentrant{Stop storage s=stops[id];require(s.active&&s.user==msg.sender,"OWNER");s.active=false;IERC20(s.token).safeTransfer(msg.sender,s.amount);}
 function createCopyVault(address token,uint256 amount) external nonReentrant returns(uint256 id){require(token!=address(0)&&amount>0,"ARGS");IERC20(token).safeTransferFrom(msg.sender,address(this),amount);id=nextVaultId++;copyVaults[id]=CopyVault(msg.sender,token,amount,true);emit CopyVaultCreated(id,msg.sender,token,amount);}
 function mirrorTrade(uint256 id,uint256 amountIn,uint256 minOut,address[] calldata path,uint256 deadline) external onlyKeeper nonReentrant returns(uint256 out){CopyVault storage v=copyVaults[id];require(v.active&&amountIn>0&&amountIn<=v.balance&&path.length>=2&&path[0]==v.token&&path[path.length-1]==v.token&&deadline>=block.timestamp,"VAULT");uint256 fee=amountIn*20/BPS;v.balance-=amountIn;IERC20(v.token).safeTransfer(treasury,fee);IERC20(v.token).forceApprove(router,amountIn-fee);out=ISORouter(router).swapExactTokensForTokens(amountIn-fee,minOut,path,address(this),deadline);IERC20(v.token).forceApprove(router,0);uint256 principal=amountIn-fee;uint256 profit=out>principal?out-principal:0;uint256 share=profit*5/100;if(share>0)IERC20(v.token).safeTransfer(treasury,share);uint256 returned=out-share;v.balance+=returned;emit CopyTradeMirrored(id,amountIn,out,fee,share);}
 function withdrawCopyVault(uint256 id) external nonReentrant{CopyVault storage v=copyVaults[id];require(v.active&&v.user==msg.sender,"VAULT");v.active=false;uint256 a=v.balance;v.balance=0;IERC20(v.token).safeTransfer(msg.sender,a);}
 function sweepDust(address[] calldata tokens,uint256[] calldata amounts,address outputToken,uint256 minOut) external nonReentrant returns(uint256 totalOut){require(tokens.length>0&&tokens.length<=20&&tokens.length==amounts.length&&(outputToken==nano||outputToken==wbnb),"ARGS");for(uint i;i<tokens.length;i++){address token=tokens[i];uint256 amount=amounts[i];require(token!=address(0)&&amount>0&&token!=outputToken,"TOKEN");IERC20(token).safeTransferFrom(msg.sender,address(this),amount);uint256 fee=Math.mulDiv(amount,50,BPS);IERC20(token).safeTransfer(treasury,fee);IERC20(token).forceApprove(router,amount-fee);address[] memory p=new address[](2);p[0]=token;p[1]=outputToken;uint out=ISORouter(router).swapExactTokensForTokens(amount-fee,0,p,msg.sender,block.timestamp+120);IERC20(token).forceApprove(router,0);totalOut+=out;}require(totalOut>=minOut,"SLIPPAGE");emit DustSwept(msg.sender,outputToken,tokens.length,totalOut);}
 function gasRefuel(address payable recipient) external payable nonReentrant{require(recipient!=address(0)&&msg.value>0,"ARGS");uint256 fee=msg.value*30/BPS;require(msg.value>fee,"AMOUNT");(bool a,)=treasury.call{value:fee}("");require(a,"FEE");(bool b,)=recipient.call{value:msg.value-fee}("");require(b,"REFUEL");emit GasRefueled(msg.sender,recipient,msg.value-fee,fee);}
 function placeConcentratedRangeOrder(address token,uint256 amount,int24 lower,int24 upper,uint64 expiry) external nonReentrant returns(uint256 id){require(rangeManager!=address(0)&&token!=address(0)&&amount>0&&lower<upper&&expiry>block.timestamp,"RANGE");IERC20(token).safeTransferFrom(msg.sender,address(this),amount);uint256 fee=amount/1000;IERC20(token).safeTransfer(treasury,fee);IERC20(token).forceApprove(rangeManager,amount-fee);uint256 ext=ISORangeManager(rangeManager).placeRangeOrder(token,amount-fee,lower,upper,msg.sender);IERC20(token).forceApprove(rangeManager,0);id=nextRangeId++;rangeOrders[id]=RangeOrder(msg.sender,token,amount-fee,lower,upper,expiry,ext,true);emit RangeOrderPlaced(id,msg.sender,ext);}
 function subscribeAlertTier(uint8 tier,uint256 credits) external payable{require(credits>0&&credits<=1000&&(tier==1||tier==2),"TIER");uint256 usd=tier==1?20_000_000:100_000_000;uint256 fee=_payBnbFee(usd*credits);if(tier==1)aiScanCredits[msg.sender]+=credits;else webhookCredits[msg.sender]+=credits;emit AlertCreditsPurchased(msg.sender,tier,credits,fee);}
 receive() external payable{}
}