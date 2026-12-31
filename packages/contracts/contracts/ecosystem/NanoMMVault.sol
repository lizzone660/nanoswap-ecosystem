// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
interface INanoMMStrategyLicenseManager { function isStrategyLicenseActive(address user) external view returns(bool); }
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
 bytes32 private constant NAME_HASH=keccak256("NanoMMVault");
 bytes32 private constant VERSION_HASH=keccak256("1");
 address public immutable treasury; address public immutable nano; address public immutable wbnb;
 address public immutable nanoRouter; address public immutable pancakeRouter; address public immutable biswapRouter;
 address public keeperSigner; address public licenseManager; mapping(address=>bool) public keepers;
 struct Strategy { uint256 wbnbBalance; uint256 tokenInventory; uint256 costBasisWbnb; uint256 realizedProfit; uint256 purchasedTokenInventory; bool active; uint8 licensedTier; }
 mapping(address=>mapping(address=>Strategy)) public strategies;
 mapping(address=>bool) public licenseManagers; mapping(address=>mapping(address=>uint64)) public strategyLicenseExpiry;
 event StrategyConfigured(address indexed user,address indexed token,uint8 licensedTier,bool active);
 event StrategyFunded(address indexed user,address indexed token,uint256 wbnbAmount,uint256 tokenAmount);
 event StrategyWithdrawn(address indexed user,address indexed token,uint256 wbnbAmount,uint256 tokenAmount);
 event StrategyTrade(address indexed user,address indexed token,address indexed router,bool buy,uint256 amountIn,uint256 amountOut,uint256 realizedProfit);
 event KeeperSet(address indexed keeper,bool allowed); event KeeperSignerSet(address indexed signer);
 constructor(address t,address n,address w,address nr,address pr,address br) Ownable(msg.sender) {
  require(t!=address(0)&&n!=address(0)&&w!=address(0),"ARGS");require(nr.code.length>0&&pr.code.length>0&&br.code.length>0,"ROUTER");
  treasury=t;nano=n;wbnb=w;nanoRouter=nr;pancakeRouter=pr;biswapRouter=br;keeperSigner=msg.sender;keepers[msg.sender]=true;
 }
 modifier onlyKeeper(){require(keepers[msg.sender],"KEEPER");_;}
 function setKeeper(address k,bool yes) external onlyOwner{require(k!=address(0),"KEEPER");keepers[k]=yes;emit KeeperSet(k,yes);}
 function setKeepers(address[] calldata accounts,bool yes) external onlyOwner {require(accounts.length>0&&accounts.length<=150,"KEEPER_BATCH");for(uint256 i;i<accounts.length;i++){require(accounts[i]!=address(0),"KEEPER");keepers[accounts[i]]=yes;emit KeeperSet(accounts[i],yes);}}
 function setKeeperSigner(address s) external onlyOwner{require(s!=address(0),"SIGNER");keeperSigner=s;emit KeeperSignerSet(s);}
 function domainSeparator() public view returns(bytes32){return keccak256(abi.encode(DOMAIN_TYPEHASH,NAME_HASH,VERSION_HASH,block.chainid,address(this)));}
 function setLicenseManager(address manager,bool allowed) external onlyOwner {require(manager!=address(0),"MANAGER");licenseManagers[manager]=allowed;if(allowed)licenseManager=manager;else if(licenseManager==manager)licenseManager=address(0);}
 function setStrategyLicense(address user,address token,uint8 licensedTier) external {
  require(licensedTier==2,"LICENSE_EXPIRY_REQUIRED");
  _setStrategyLicense(user,token,licensedTier,0);
 }
 function setStrategyLicense(address user,address token,uint8 licensedTier,uint64 expiresAt) external {
  require((licensedTier==1&&expiresAt>block.timestamp)||(licensedTier==2&&expiresAt==0),"LICENSE_EXPIRY");
  _setStrategyLicense(user,token,licensedTier,expiresAt);
 }
 function _setStrategyLicense(address user,address token,uint8 licensedTier,uint64 expiresAt) private {
  require(msg.sender==owner()||licenseManagers[msg.sender],"LICENSE_MANAGER");
  require(user!=address(0)&&token!=address(0)&&token!=wbnb&&token.code.length>0&&licensedTier>0&&licensedTier<=2,"STRATEGY_ARGS");
  strategies[user][token].licensedTier=licensedTier;strategyLicenseExpiry[user][token]=expiresAt;
  emit StrategyConfigured(user,token,licensedTier,strategies[user][token].active);
 }
 function _licenseActive(address user,address token,uint8 tier) private view returns(bool){return tier==2||(tier==1&&strategyLicenseExpiry[user][token]>block.timestamp);}
 function configureStrategy(address token,bool active) external {
  Strategy storage s=strategies[msg.sender][token];require(s.licensedTier>0,"UNLICENSED");if(active)require(_licenseActive(msg.sender,token,s.licensedTier),"LICENSE_EXPIRED");s.active=active;
  emit StrategyConfigured(msg.sender,token,s.licensedTier,active);
 }
 function depositStrategy(address token,uint256 wbnbAmount,uint256 tokenAmount) external nonReentrant {
  require(token!=address(0)&&token!=wbnb&&token.code.length>0&&(wbnbAmount>0||tokenAmount>0),"DEPOSIT_ARGS");
  Strategy storage s=strategies[msg.sender][token];require(s.licensedTier>0,"UNLICENSED");
  uint256 receivedWbnb;uint256 receivedToken;
  if(wbnbAmount>0){uint256 beforeWbnb=IERC20(wbnb).balanceOf(address(this));IERC20(wbnb).safeTransferFrom(msg.sender,address(this),wbnbAmount);receivedWbnb=IERC20(wbnb).balanceOf(address(this))-beforeWbnb;}
  if(tokenAmount>0){uint256 beforeToken=IERC20(token).balanceOf(address(this));IERC20(token).safeTransferFrom(msg.sender,address(this),tokenAmount);receivedToken=IERC20(token).balanceOf(address(this))-beforeToken;}
  require(receivedWbnb>0||receivedToken>0,"ZERO_RECEIVED");s.wbnbBalance+=receivedWbnb;s.tokenInventory+=receivedToken;
  emit StrategyFunded(msg.sender,token,receivedWbnb,receivedToken);
 }
 function withdrawStrategy(address token,uint256 wbnbAmount,uint256 tokenAmount) external nonReentrant {
  Strategy storage s=strategies[msg.sender][token];require(wbnbAmount<=s.wbnbBalance&&tokenAmount<=s.tokenInventory,"STRATEGY_BALANCE");
  uint256 purchasedWithdrawn=tokenAmount<s.purchasedTokenInventory?tokenAmount:s.purchasedTokenInventory;
  if(purchasedWithdrawn>0){uint256 basis=s.purchasedTokenInventory==purchasedWithdrawn?s.costBasisWbnb:Math.mulDiv(s.costBasisWbnb,purchasedWithdrawn,s.purchasedTokenInventory);s.purchasedTokenInventory-=purchasedWithdrawn;s.costBasisWbnb-=basis;}
  s.wbnbBalance-=wbnbAmount;s.tokenInventory-=tokenAmount;
  if(wbnbAmount>0)IERC20(wbnb).safeTransfer(msg.sender,wbnbAmount);
  if(tokenAmount>0)IERC20(token).safeTransfer(msg.sender,tokenAmount);
  emit StrategyWithdrawn(msg.sender,token,wbnbAmount,tokenAmount);
 }
 function executeStrategyTrade(address user,address token,address router,bool buy,uint256 amountIn,uint256 minOut) external onlyKeeper nonReentrant returns(uint256 amountOut) {
  require(user!=address(0)&&token!=address(0)&&token!=wbnb&&_allowedRouter(router)&&amountIn>0,"STRATEGY_TRADE_ARGS");
  Strategy storage s=strategies[user][token];require(s.active&&s.licensedTier>0,"STRATEGY_INACTIVE");require(_licenseActive(user,token,s.licensedTier),"LICENSE_EXPIRED");if(licenseManager!=address(0))require(INanoMMStrategyLicenseManager(licenseManager).isStrategyLicenseActive(user),"LICENSE_EXPIRED");
  address input=buy?wbnb:token;address output=buy?token:wbnb;
  if(buy){require(amountIn<=s.wbnbBalance,"STRATEGY_WBNB");}else{require(amountIn<=s.tokenInventory,"STRATEGY_TOKEN");}
  uint256 beforeOut=IERC20(output).balanceOf(address(this));
  IERC20(input).forceApprove(router,amountIn);
  _swapRouter(router,input,output,amountIn,minOut,block.timestamp+300);
  IERC20(input).forceApprove(router,0);
  amountOut=IERC20(output).balanceOf(address(this))-beforeOut;require(amountOut>=minOut,"STRATEGY_MIN_OUT");
  if(buy){s.wbnbBalance-=amountIn;s.tokenInventory+=amountOut;s.purchasedTokenInventory+=amountOut;s.costBasisWbnb+=amountIn;}
  else{
   uint256 purchasedSold=amountIn<s.purchasedTokenInventory?amountIn:s.purchasedTokenInventory;
   uint256 basis=purchasedSold==0?0:(purchasedSold==s.purchasedTokenInventory?s.costBasisWbnb:Math.mulDiv(s.costBasisWbnb,purchasedSold,s.purchasedTokenInventory));
   uint256 purchasedProceeds=amountIn==0?0:Math.mulDiv(amountOut,purchasedSold,amountIn);
   s.tokenInventory-=amountIn;s.purchasedTokenInventory-=purchasedSold;s.costBasisWbnb-=basis;s.wbnbBalance+=amountOut;
   if(purchasedProceeds>basis)s.realizedProfit+=purchasedProceeds-basis;
  }
  emit StrategyTrade(user,token,router,buy,amountIn,amountOut,s.realizedProfit);
 }
 function _allowedRouter(address r) private view returns(bool){return r==nanoRouter||r==pancakeRouter||r==biswapRouter;}
 function _path(address a,address b) private pure returns(address[] memory p){p=new address[](2);p[0]=a;p[1]=b;}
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
