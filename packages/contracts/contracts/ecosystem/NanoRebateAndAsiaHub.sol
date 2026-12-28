// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
interface IAHFeed{function latestRoundData() external view returns(uint80,int256,uint256,uint256,uint80);function decimals() external view returns(uint8);}
interface IAHPair{function swapFeeBps() external view returns(uint16);}
interface IAHFactory{function getPair(address,address) external view returns(address);}
interface IAHR{function factory() external view returns(address);function getAmountsOut(uint256,address[] calldata) external view returns(uint256[] memory);function swapExactTokensForTokens(uint256,uint256,address[] calldata,address,uint256) external returns(uint256);}
interface IAHWBNB is IERC20{function withdraw(uint256) external;}
contract NanoRebateAndAsiaHub is Ownable,ReentrancyGuard{
 using SafeERC20 for IERC20;
 uint256 public constant BPS=10_000;
 uint256 public constant MIN_VOLUME_USD_E8=50_000e8;
 uint256 public constant HOLDING_BONUS=100 ether;
 uint256 public constant MAX_REWARD_RESERVE=500_000_000 ether;
 address public immutable nano;address public immutable wbnb;address public treasury;address public immutable router;address public immutable priceFeed;
 address public rewardReserveSource;
 uint256 public rewardReserveRemaining;
 mapping(address=>bool) public hasSwappedOnNanoSwap;mapping(uint64=>bytes32) public holderLoyaltyRoot;mapping(uint64=>mapping(address=>bool)) public holderLoyaltyClaimed;mapping(address=>mapping(uint64=>uint256)) public volumeUsdE8;mapping(address=>mapping(uint64=>uint256)) public rebateNano;mapping(address=>mapping(uint64=>bool)) public bucketClaimed;
 struct Envelope{address creator;address asset;uint256 amount;uint32 maxClaims;uint32 claims;uint64 expiry;bool nativeAsset;bool refunded;}
 uint256 public nextEnvelopeId=1;mapping(uint256=>Envelope) public envelopes;mapping(uint256=>mapping(address=>bool)) public hasClaimed;
 event RebateSwap(address indexed user,uint256 volumeUsdE8,uint256 feeEquivalentNano);
 event CashbackClaimed(address indexed user,uint64 indexed epoch,uint256 nanoAmount,uint256 volumeUsdE8);
 event HoldingBonusClaimed(address indexed user,uint64 indexed epoch,uint256 nanoAmount,uint256 volumeUsdE8);
 event RewardsReserveSourceSet(address indexed source);event RewardsReserveFunded(address indexed source,uint256 amount,uint256 remaining);
 event HolderLoyaltyRootPublished(uint64 indexed day,bytes32 root);event HolderLoyaltyClaimed(address indexed holder,uint64 indexed day,uint256 amount);
 event EnvelopeCreated(uint256 indexed id,address indexed creator,address asset,uint256 amount,uint32 maxClaims,uint64 expiry,bool nativeAsset);
 event EnvelopeClaimed(uint256 indexed id,address indexed recipient,uint256 amount);
 event EnvelopeRefunded(uint256 indexed id,address indexed creator,uint256 amount);
 constructor(address nano_,address wbnb_,address sink,address router_,address feed) Ownable(msg.sender){require(nano_!=address(0)&&wbnb_!=address(0)&&sink!=address(0)&&router_.code.length>0&&feed.code.length>0,"CONFIG");nano=nano_;wbnb=wbnb_;treasury=sink;router=router_;priceFeed=feed;}
 function setRewardReserveSource(address source) external onlyOwner{require(source!=address(0)&&rewardReserveSource==address(0),"RESERVE_SOURCE");rewardReserveSource=source;emit RewardsReserveSourceSet(source);}
 function notifyRewardsFunded(uint256 amount) external{require(msg.sender==rewardReserveSource&&amount>0,"RESERVE_SOURCE");require(rewardReserveRemaining+amount<=MAX_REWARD_RESERVE,"RESERVE_CAP");require(IERC20(nano).balanceOf(address(this))>=rewardReserveRemaining+amount,"RESERVE_INVENTORY");rewardReserveRemaining+=amount;emit RewardsReserveFunded(msg.sender,amount,rewardReserveRemaining);}
 function _availableNanoOutsideReserve() private view returns(uint256){uint256 bal=IERC20(nano).balanceOf(address(this));return bal>rewardReserveRemaining?bal-rewardReserveRemaining:0;}
 function _bnbUsdE18() private view returns(uint256){(uint80 id,int256 a,,uint256 t,uint80 answered)=IAHFeed(priceFeed).latestRoundData();require(a>0&&t>0&&t<=block.timestamp&&block.timestamp-t<=1 days&&answered>=id,"ORACLE");uint8 d=IAHFeed(priceFeed).decimals();require(d<=18,"DECIMALS");return uint256(a)*(10**(18-d));}
 function feeWei(uint256 usdE8) public view returns(uint256){return Math.mulDiv(usdE8*1e10,1e18,_bnbUsdE18());}
 function rebateSwap(uint256 amountIn,uint256 minOut,address[] calldata path,uint256 deadline) external nonReentrant returns(uint256 out){require(amountIn>0&&path.length>=2&&path.length<=5&&path[0]!=address(0)&&deadline>=block.timestamp,"SWAP");uint[] memory amounts=IAHR(router).getAmountsOut(amountIn,path);uint256 volumeBnb;uint256 feeNano;
 for(uint i;i<path.length-1;i++){address pair=IAHFactory(IAHR(router).factory()).getPair(path[i],path[i+1]);require(pair!=address(0),"PAIR");uint16 bps=IAHPair(pair).swapFeeBps();if(bps==0)continue;require(bps==10,"UNSUPPORTED_FEE");uint256 feeToken=amounts[i]*bps/BPS;uint256 bnbValue;if(path[i]==wbnb)bnbValue=amounts[i];else{address[] memory p=new address[](2);p[0]=path[i];p[1]=wbnb;uint[] memory q=IAHR(router).getAmountsOut(amounts[i],p);bnbValue=q[1];uint[] memory fq=IAHR(router).getAmountsOut(feeToken,p);feeNano+=_bnbToNano(fq[1]);}if(path[i]==wbnb)feeNano+=_bnbToNano(feeToken);volumeBnb+=bnbValue;}
 require(volumeBnb>0,"NO_FEE_BEARING_VOLUME");IERC20(path[0]).safeTransferFrom(msg.sender,address(this),amountIn);IERC20(path[0]).forceApprove(router,amountIn);out=IAHR(router).swapExactTokensForTokens(amountIn,minOut,path,msg.sender,deadline);IERC20(path[0]).forceApprove(router,0);
 uint256 usdE8=Math.mulDiv(volumeBnb,_bnbUsdE18(),1e18)/1e10;uint64 epoch=uint64(block.timestamp/1 days);volumeUsdE8[msg.sender][epoch]+=usdE8;rebateNano[msg.sender][epoch]+=feeNano;hasSwappedOnNanoSwap[msg.sender]=true;emit RebateSwap(msg.sender,usdE8,feeNano);}
 function _bnbToNano(uint256 bnbAmount) private view returns(uint256){address[] memory p=new address[](2);p[0]=wbnb;p[1]=nano;uint[] memory q=IAHR(router).getAmountsOut(bnbAmount,p);return q[1];}
 function claimCashback() external nonReentrant returns(uint256 payout){return _claimHoldingBonus(msg.sender,uint64(block.timestamp/1 days));}
 function claimHoldingBonus(uint64 epoch) external nonReentrant returns(uint256 payout){return _claimHoldingBonus(msg.sender,epoch);}
 function _claimHoldingBonus(address user,uint64 epoch) private returns(uint256 payout){uint64 currentEpoch=uint64(block.timestamp/1 days);require(epoch<=currentEpoch&&currentEpoch-epoch<=1,"EPOCH");require(!bucketClaimed[user][epoch],"BUCKET");uint256 volume=volumeUsdE8[user][epoch];require(volume>=MIN_VOLUME_USD_E8,"THRESHOLD");require(rewardReserveRemaining>=HOLDING_BONUS,"REWARDS_EXHAUSTED");require(IERC20(nano).balanceOf(address(this))>=HOLDING_BONUS,"REWARD_INVENTORY");bucketClaimed[user][epoch]=true;payout=HOLDING_BONUS;rewardReserveRemaining-=payout;IERC20(nano).safeTransfer(user,payout);emit CashbackClaimed(user,epoch,payout,volume);emit HoldingBonusClaimed(user,epoch,payout,volume);}
 function publishHolderLoyaltyRoot(uint64 day,bytes32 root) external onlyOwner{require(day<=block.timestamp/1 days&&root!=bytes32(0)&&holderLoyaltyRoot[day]==bytes32(0),"ROOT");holderLoyaltyRoot[day]=root;emit HolderLoyaltyRootPublished(day,root);}
 function claimHolderLoyalty(uint64 day,uint256 amount,bytes32[] calldata proof) external nonReentrant{require(amount>0&&!holderLoyaltyClaimed[day][msg.sender]&&day<=block.timestamp/1 days&&block.timestamp/1 days<=day+7,"LOYALTY_CLAIM");bytes32 leaf=keccak256(bytes.concat(keccak256(abi.encode(msg.sender,amount,day))));require(MerkleProof.verify(proof,holderLoyaltyRoot[day],leaf),"LOYALTY_PROOF");require(IERC20(nano).balanceOf(msg.sender)>0,"HOLDER_ONLY");require(rewardReserveRemaining>=amount,"REWARDS_EXHAUSTED");require(IERC20(nano).balanceOf(address(this))>=amount,"REWARD_INVENTORY");holderLoyaltyClaimed[day][msg.sender]=true;rewardReserveRemaining-=amount;IERC20(nano).safeTransfer(msg.sender,amount);emit HolderLoyaltyClaimed(msg.sender,day,amount);}
 function createEnvelope(bool nativeAsset,uint256 amount,uint32 maxClaims,uint64 expiry) external payable nonReentrant returns(uint256 id){require(amount>0&&maxClaims>0&&maxClaims<=1000&&expiry>block.timestamp,"ENVELOPE");uint256 fee=feeWei(100_000_000);if(nativeAsset){require(msg.value==amount+fee,"VALUE");}else{require(msg.value==fee,"FEE");IERC20(nano).safeTransferFrom(msg.sender,address(this),amount);} (bool ok,)=treasury.call{value:fee}("");require(ok,"TREASURY");id=nextEnvelopeId++;envelopes[id]=Envelope(msg.sender,nativeAsset?address(0):nano,amount,maxClaims,0,expiry,nativeAsset,false);emit EnvelopeCreated(id,msg.sender,nativeAsset?address(0):nano,amount,maxClaims,expiry,nativeAsset);}
 function claimEnvelope(uint256 id) external nonReentrant{Envelope storage e=envelopes[id];require(e.creator!=address(0)&&!e.refunded&&block.timestamp<e.expiry&&hasSwappedOnNanoSwap[msg.sender]&&!hasClaimed[id][msg.sender]&&e.claims<e.maxClaims,"CLAIM");hasClaimed[id][msg.sender]=true;e.claims++;uint256 amount=e.claims==e.maxClaims?e.amount:e.amount/e.maxClaims;e.amount-=amount;if(e.nativeAsset){(bool ok,)=payable(msg.sender).call{value:amount}("");require(ok,"PAYOUT");}else{if(e.asset==nano)require(_availableNanoOutsideReserve()>=amount,"RESERVE_PROTECTED");IERC20(e.asset).safeTransfer(msg.sender,amount);}emit EnvelopeClaimed(id,msg.sender,amount);}
 function refundExpiredEnvelope(uint256 id) external nonReentrant{Envelope storage e=envelopes[id];require(e.creator==msg.sender&&!e.refunded&&block.timestamp>=e.expiry,"EXPIRY");e.refunded=true;uint256 amount=e.amount;e.amount=0;if(e.nativeAsset){(bool ok,)=payable(msg.sender).call{value:amount}("");require(ok,"REFUND");}else{if(e.asset==nano)require(_availableNanoOutsideReserve()>=amount,"RESERVE_PROTECTED");IERC20(e.asset).safeTransfer(msg.sender,amount);}emit EnvelopeRefunded(id,msg.sender,amount);}
 function recoverToken(address token,address to,uint256 amount) external onlyOwner{if(token==nano)require(_availableNanoOutsideReserve()>=amount,"RESERVE_PROTECTED");IERC20(token).safeTransfer(to,amount);}
 receive() external payable{}
}
contract NanoMMVaultLegacy is Ownable,ReentrancyGuard{
 using SafeERC20 for IERC20;address public immutable nano;address public immutable wbnb;address public treasury;mapping(address=>bool) public keepers;mapping(address=>bool) public routers;
 event Rebalanced(address indexed router,address indexed tokenIn,address indexed tokenOut,uint256 amountIn,uint256 amountOut);
 modifier onlyKeeper(){require(keepers[msg.sender]||msg.sender==owner(),"KEEPER");_;}
 constructor(address sink,address nano_,address wbnb_,address nanoRouter,address pancake,address biswap) Ownable(msg.sender){require(sink!=address(0)&&nano_!=address(0)&&wbnb_!=address(0),"CONFIG");treasury=sink;nano=nano_;wbnb=wbnb_;routers[nanoRouter]=true;routers[pancake]=true;routers[biswap]=true;keepers[msg.sender]=true;}
 function setKeeper(address who,bool yes) external onlyOwner{require(who!=address(0),"ZERO");keepers[who]=yes;}
 function setRouter(address router,bool yes) external onlyOwner{require(router.code.length>0,"ROUTER");routers[router]=yes;}
 function rebalanceSwap(address router,address tokenIn,address tokenOut,uint256 amountIn,uint256 minAmountOut,uint256 deadline) external onlyKeeper nonReentrant returns(uint256 out){require(routers[router]&&tokenIn!=address(0)&&tokenOut!=address(0)&&tokenIn!=tokenOut&&amountIn>0&&deadline>=block.timestamp,"ARGS");address[] memory p=new address[](2);p[0]=tokenIn;p[1]=tokenOut;IERC20(tokenIn).forceApprove(router,amountIn);out=IAHR(router).swapExactTokensForTokens(amountIn,minAmountOut,p,address(this),deadline);IERC20(tokenIn).forceApprove(router,0);require(out>=minAmountOut,"SLIPPAGE");emit Rebalanced(router,tokenIn,tokenOut,amountIn,out);}
 function recover(address token,address to,uint256 amount) external onlyOwner{IERC20(token).safeTransfer(to,amount);}
 receive() external payable{}
}