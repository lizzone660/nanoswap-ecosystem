// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
interface INanoLaunchpadBatch { function createTokenFor(address,string calldata,string calldata,uint256,uint16,uint16,uint16) external payable returns(address,address); function priceFeed() external view returns(address); }
interface INanoCreatorTreasurySplitter { function adminProfitWallet() external view returns(address); }
interface INanoCreatorExternalFeeSplitter { function collectExternalERC20Fee(address asset,address payer,uint256 amount,uint256 minWbnb) external returns(uint256); }
interface INanoCreatorLicenseVault { function setStrategyLicense(address user,address token,uint8 licensedTier,uint64 expiresAt) external; }
interface INanoCurveBuy { function buyFor(address,uint256) external payable; }
interface IOwnableToken { function owner() external view returns(address); function renounceOwnership() external; }
interface ICreatorPriceFeed { function latestRoundData() external view returns(uint80,int256,uint256,uint256,uint80); function decimals() external view returns(uint8); }
contract NanoCreatorSuite is Ownable,ReentrancyGuard {
 using SafeERC20 for IERC20;
 address public immutable treasury; INanoLaunchpadBatch public launchpad; address public nanoMMVault;
 address public constant DEAD=0x000000000000000000000000000000000000dEaD;
 uint256 public launchFeeUsdE8=200_000_000; uint256 public airdropFeeUsdE8=150_000_000; uint256 public lockFeeUsdE8=300_000_000; uint256 public burnFeeUsdE8=200_000_000; uint256 public renounceFeeUsdE8=50_000_000;
 uint256 public nextLockId=1;
 uint256 public constant BOT_LIFETIME_LICENSE_USD_E8=2_500e8;
 uint256 public constant BOT_MONTHLY_SUBSCRIPTION_USD_E8=1_999e8;
 mapping(address=>bool) public hasLifetimeBotLicense;
 mapping(address=>uint64) public botSubscriptionExpiry;
 struct Lock {address token;address beneficiary;uint256 amount;uint64 unlockAt;bool released;}
 mapping(uint256=>Lock) public locks;
 event TokenBundled(address indexed creator,address indexed token,address indexed curve,uint256 wallets);
 event LockCreated(uint256 indexed lockId,address indexed token,address indexed beneficiary,uint256 amount,uint64 unlockAt);
 event LockReleased(uint256 indexed lockId,address indexed beneficiary,uint256 amount);
 event Airdrop(address indexed sender,address indexed token,uint256 recipients,uint256 total);
 event FeePaid(address indexed payer,uint256 indexed usdE8,uint256 bnbWei);
 event BotLifetimeLicensePurchased(address indexed user,uint256 bnbWei);
 event NanoMMVaultSet(address indexed vault);
 event BotStrategyLicensed(address indexed user,address indexed token,uint8 licensedTier);
 event BotSubscriptionRenewed(address indexed user,uint256 months,uint64 expiry,uint256 bnbWei);
 constructor(address l,address sink) Ownable(msg.sender){require(l.code.length>0&&sink.code.length>0,"SPLITTER_REQUIRED");require(INanoCreatorTreasurySplitter(sink).adminProfitWallet()!=address(0),"SPLITTER_REQUIRED");launchpad=INanoLaunchpadBatch(l);treasury=sink;}
 function configureFees(uint256 a,uint256 b,uint256 c,uint256 d,uint256 e) external onlyOwner {require(a>0&&b>0&&c>0&&d>0&&e>0,"FEES");launchFeeUsdE8=a;airdropFeeUsdE8=b;lockFeeUsdE8=c;burnFeeUsdE8=d;renounceFeeUsdE8=e;}
 function feeInWei(uint256 usdE8) public view returns(uint256){address feed=launchpad.priceFeed();(uint80 rid,int256 answer,,uint256 updated,uint80 answered)=ICreatorPriceFeed(feed).latestRoundData();require(answer>0&&updated>0&&updated<=block.timestamp&&block.timestamp-updated<=1 days&&answered>=rid,"BAD_ORACLE");uint8 d=ICreatorPriceFeed(feed).decimals();require(d<=18,"FEED_DECIMALS");uint256 priceE18=uint256(answer)*(10**(18-d));return Math.mulDiv(usdE8*1e10,1e18,priceE18);}
 function _collect(uint256 usdE8) private returns(uint256 feeWei){feeWei=feeInWei(usdE8);require(msg.value>=feeWei,"FEE");(bool ok,)=treasury.call{value:feeWei}("");require(ok,"FEE_TRANSFER");emit FeePaid(msg.sender,usdE8,feeWei);}
 function setNanoMMVault(address vault) external onlyOwner { require(nanoMMVault==address(0)&&vault.code.length>0,"VAULT");nanoMMVault=vault;emit NanoMMVaultSet(vault); }
 function registerBotStrategy(address token) external {
  require(nanoMMVault.code.length>0,"VAULT_PENDING");require(token!=address(0)&&token.code.length>0,"TOKEN");
  uint8 tier=hasLifetimeBotLicense[msg.sender]?2:(botSubscriptionExpiry[msg.sender]>block.timestamp?1:0);
  require(tier>0,"LICENSE_REQUIRED");INanoCreatorLicenseVault(nanoMMVault).setStrategyLicense(msg.sender,token,tier,tier==1?botSubscriptionExpiry[msg.sender]:0);emit BotStrategyLicensed(msg.sender,token,tier);
 }
 function purchaseBotSourceLicense() external payable nonReentrant {
  require(!hasLifetimeBotLicense[msg.sender],"LICENSE_EXISTS");uint256 fee=_collect(BOT_LIFETIME_LICENSE_USD_E8);hasLifetimeBotLicense[msg.sender]=true;
  uint256 excess=msg.value-fee;if(excess>0){(bool refunded,)=payable(msg.sender).call{value:excess}("");require(refunded,"REFUND");}emit BotLifetimeLicensePurchased(msg.sender,fee);
 }
 function purchaseBotSourceLicenseWithToken(address paymentToken,uint256 amount) external nonReentrant {
  require(!hasLifetimeBotLicense[msg.sender],"LICENSE_EXISTS");uint256 feeWei=_collectExternalToken(BOT_LIFETIME_LICENSE_USD_E8,paymentToken,amount);hasLifetimeBotLicense[msg.sender]=true;emit BotLifetimeLicensePurchased(msg.sender,feeWei);
 }
 function subscribeMonthlyBotWithToken(uint256 months_,address paymentToken,uint256 amount) external nonReentrant {
  require(months_>0&&months_<=24,"MONTHS");uint256 feeWei=_collectExternalToken(BOT_MONTHLY_SUBSCRIPTION_USD_E8*months_,paymentToken,amount);
  uint256 start=botSubscriptionExpiry[msg.sender]>block.timestamp?botSubscriptionExpiry[msg.sender]:block.timestamp;
  uint256 expiry=start+months_*30 days;require(expiry<=type(uint64).max,"EXPIRY");botSubscriptionExpiry[msg.sender]=uint64(expiry);
  emit BotSubscriptionRenewed(msg.sender,months_,uint64(expiry),feeWei);
 }
 function _collectExternalToken(uint256 usdE8,address paymentToken,uint256 amount) private returns(uint256 minWbnb) {
  require(paymentToken!=address(0)&&paymentToken!=treasury&&amount>0,"PAYMENT_TOKEN");
  minWbnb=feeInWei(usdE8);
  IERC20(paymentToken).safeTransferFrom(msg.sender,address(this),amount);
  IERC20(paymentToken).forceApprove(treasury,amount);
  INanoCreatorExternalFeeSplitter(treasury).collectExternalERC20Fee(paymentToken,address(this),amount,minWbnb);
  IERC20(paymentToken).forceApprove(treasury,0);
 }
 function subscribeMonthlyBot(uint256 months_) external payable nonReentrant {
  require(months_>0&&months_<=24,"MONTHS");uint256 fee=_collect(BOT_MONTHLY_SUBSCRIPTION_USD_E8*months_);
  uint256 start=botSubscriptionExpiry[msg.sender]>block.timestamp?botSubscriptionExpiry[msg.sender]:block.timestamp;
  uint256 expiry=start+months_*30 days;require(expiry<=type(uint64).max,"EXPIRY");botSubscriptionExpiry[msg.sender]=uint64(expiry);
  uint256 excess=msg.value-fee;if(excess>0){(bool refunded,)=payable(msg.sender).call{value:excess}("");require(refunded,"REFUND");}emit BotSubscriptionRenewed(msg.sender,months_,uint64(expiry),fee);
 }
 function isBotSubscriptionActive(address user) external view returns(bool){return botSubscriptionExpiry[user]>block.timestamp;}
 function isStrategyLicenseActive(address user) external view returns(bool){return hasLifetimeBotLicense[user]||botSubscriptionExpiry[user]>block.timestamp;}
 function launchBundledToken(string calldata n,string calldata s,uint256 supply,uint16 buyTax,uint16 sellTax,uint16 maxWalletBps,address[] calldata wallets,uint256[] calldata buys,uint256 minTokens) external payable nonReentrant returns(address token,address curve){
 require(wallets.length>0&&wallets.length<=5&&wallets.length==buys.length,"WALLETS");uint256 fee=_collect(launchFeeUsdE8);uint256 total;
 for(uint256 i;i<buys.length;i++){require(wallets[i]!=address(0),"WALLET");total+=buys[i];}
 require(msg.value-fee>=total,"VALUE");(token,curve)=launchpad.createTokenFor{value:msg.value-fee-total}(msg.sender,n,s,supply,buyTax,sellTax,maxWalletBps);
 for(uint256 i;i<wallets.length;i++)if(buys[i]>0)INanoCurveBuy(curve).buyFor{value:buys[i]}(wallets[i],minTokens);
 emit TokenBundled(msg.sender,token,curve,wallets.length);
 }
 function multiSendAirdrop(address token,address[] calldata recipients,uint256[] calldata amounts) external payable nonReentrant{
 require(recipients.length>0&&recipients.length<=500&&recipients.length==amounts.length,"AIRDROP");_collect(airdropFeeUsdE8);uint256 total;
 for(uint256 i;i<recipients.length;i++){require(recipients[i]!=address(0),"RECIPIENT");total+=amounts[i];if(token==address(0)){(bool sent,)=recipients[i].call{value:amounts[i]}("");require(sent,"BNB");}else IERC20(token).safeTransferFrom(msg.sender,recipients[i],amounts[i]);}
 emit Airdrop(msg.sender,token,recipients.length,total);
 }
 function lockLiquidity(address token,uint256 amount,address beneficiary,uint64 unlockAt) external payable nonReentrant returns(uint256 id){
 require(token!=address(0)&&beneficiary!=address(0)&&amount>0&&unlockAt>block.timestamp,"LOCK");_collect(lockFeeUsdE8);IERC20(token).safeTransferFrom(msg.sender,address(this),amount);
 id=nextLockId++;locks[id]=Lock(token,beneficiary,amount,unlockAt,false);emit LockCreated(id,token,beneficiary,amount,unlockAt);
 }
 function unlockLiquidity(uint256 id) external nonReentrant{Lock storage l=locks[id];require(!l.released&&block.timestamp>=l.unlockAt&&(msg.sender==l.beneficiary||msg.sender==owner()),"LOCKED");l.released=true;IERC20(l.token).safeTransfer(l.beneficiary,l.amount);emit LockReleased(id,l.beneficiary,l.amount);}
 function burnToBoost(address token,uint256 amount) external payable nonReentrant{require(amount>0,"BURN");_collect(burnFeeUsdE8);IERC20(token).safeTransferFrom(msg.sender,DEAD,amount);}
 function renounceTokenOwnership(address token) external payable nonReentrant{require(token.code.length>0,"TOKEN");_collect(renounceFeeUsdE8);require(IOwnableToken(token).owner()==msg.sender,"NOT_OWNER");IOwnableToken(token).renounceOwnership();}
 function recoverToken(address token,address to,uint256 amount) external onlyOwner{IERC20(token).safeTransfer(to,amount);}
 receive() external payable{}
}