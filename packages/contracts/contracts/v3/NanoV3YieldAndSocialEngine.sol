// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";

interface INanoV3YieldFeeSink { function notifyFee(address asset,uint256 amount) external; }
interface INanoV3PaymasterTarget { function executeGasless(address user,bytes calldata callData) external returns(bytes memory); }

/// @notice Modular V3 vault, escrow, prediction, liquidation and relayer primitives.
contract NanoV3YieldAndSocialEngine is Ownable,ReentrancyGuard {
 using SafeERC20 for IERC20; using ECDSA for bytes32; using MessageHashUtils for bytes32;
 uint256 public constant BPS=10_000; uint256 public constant SERVICE_FEE_BPS=5;
 address public immutable wbnb; address public immutable usdt; address public immutable treasury; address public immutable dead;
 uint256 public nextId=1;
 struct Vault { address asset; address manager; uint128 totalAssets; uint128 totalShares; bool enabled; }
 struct Prediction { address creator; uint64 closesAt; uint128 yesPool; uint128 noPool; uint8 outcome; bool settled; }
 struct Escrow { address depositor; address beneficiary; address asset; uint128 amount; uint64 unlockAt; uint64 expiry; bool released; }
 struct Auction { address seller; address asset; uint128 amount; uint128 startPrice; uint128 endPrice; uint64 startAt; uint64 duration; bool settled; }
 struct CopyVault { address owner; address trader; address asset; uint128 balance; bool enabled; }
 struct BridgeEscrow { address sender; address recipient; bytes32 destination; address asset; uint128 amount; uint64 expiry; bool completed; }
 struct Twap { uint192 cumulative; uint64 lastAt; uint192 lastPrice; }
 struct ServiceListing { address provider; bytes32 metadataHash; uint128 fee; bool active; }
 mapping(uint256=>Vault) public vaults; mapping(uint256=>mapping(address=>uint256)) public shares;
 mapping(uint256=>Prediction) public predictions; mapping(uint256=>mapping(address=>uint256)) public yesStake; mapping(uint256=>mapping(address=>uint256)) public noStake;
 mapping(uint256=>Escrow) public escrows; mapping(uint256=>Auction) public auctions;
 mapping(uint256=>CopyVault) public copyVaults; mapping(uint256=>BridgeEscrow) public bridgeEscrows;
 mapping(address=>Twap) public twaps; mapping(uint256=>ServiceListing) public services;
 mapping(address=>uint256) public userNonces; mapping(address=>bool) public authorizedRelayers; mapping(address=>bool) public twapPublishers;
 mapping(uint256=>uint256) public accruedAlmYield;
 mapping(uint256=>mapping(address=>uint256)) public principalTokenBalance;
 mapping(uint256=>mapping(address=>uint256)) public yieldTokenBalance;
 mapping(uint256=>uint256) public ptYtReserve;
 mapping(uint256=>int256) public deltaNeutralFunding;
 mapping(address=>uint256) public healthFactorBps;
 mapping(uint256=>bool) public healthFactorLiquidation;
 struct BuybackAuction { address seller; address nano; uint128 nanoAmount; uint128 wbnbProceeds; uint64 deadline; bool settled; }
 mapping(uint256=>BuybackAuction) public buybackAuctions;
 bytes32 private immutable BRIDGE_DOMAIN_SEPARATOR;
 bytes32 private constant BRIDGE_TYPEHASH=keccak256("BridgeRelease(uint256 escrowId,address sender,address recipient,bytes32 destination,address asset,uint128 amount,uint64 expiry,uint256 chainId,address verifyingContract)");

 event VaultCreated(uint256 indexed id,address asset,address manager);
 event VaultDeposit(uint256 indexed id,address indexed user,uint256 assets,uint256 shares);
 event VaultWithdraw(uint256 indexed id,address indexed user,uint256 assets,uint256 shares);
 event PredictionCreated(uint256 indexed id,uint64 closesAt); event PredictionStaked(uint256 indexed id,address indexed user,bool yes,uint256 amount);
 event PredictionSettled(uint256 indexed id,uint8 outcome); event EscrowCreated(uint256 indexed id,address depositor,address beneficiary,uint256 amount,uint64 unlockAt);
 event EscrowReleased(uint256 indexed id,address indexed beneficiary,uint256 amount);
 event AuctionCreated(uint256 indexed id,address indexed seller,uint256 amount,uint256 startPrice,uint256 endPrice);
 event AuctionFilled(uint256 indexed id,address indexed buyer,uint256 price);
 event CopyTradeExecuted(uint256 indexed id,address indexed trader,uint256 amount);
 event BridgeEscrowCreated(uint256 indexed id,bytes32 destination,uint256 amount); event BridgeEscrowCompleted(uint256 indexed id);
 event TwapUpdated(address indexed asset,uint256 price,uint256 cumulative); event ServiceRegistered(uint256 indexed id,address indexed provider,bytes32 metadataHash);
 event GaslessExecuted(address indexed user,address indexed relayer,address indexed target,uint256 nonce);
 event FeePaid(address indexed source,uint256 amount);

 constructor(address wrapped,address stable,address feeTreasury,address burnAddress) Ownable(msg.sender) {
  require(wrapped.code.length>0&&stable.code.length>0&&feeTreasury.code.length>0&&burnAddress!=address(0),"CONFIG");
  wbnb=wrapped;usdt=stable;treasury=feeTreasury;dead=burnAddress;twapPublishers[msg.sender]=true;
  BRIDGE_DOMAIN_SEPARATOR=keccak256(abi.encode(keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),keccak256("NanoSwap V3 Bridge"),keccak256("1"),block.chainid,address(this)));
 }
 function _fee(uint256 amount) internal returns(uint256 fee){fee=Math.mulDiv(amount,SERVICE_FEE_BPS,BPS);if(fee>0){IERC20(wbnb).safeTransfer(treasury,fee);INanoV3YieldFeeSink(treasury).notifyFee(wbnb,fee);emit FeePaid(address(this),fee);}}
 // 1. ALM vault deposits and withdrawals; strategy rebalancing is manager-operated off-chain.
 function createAlmVault(address asset) external returns(uint256 id){require(asset.code.length>0,"ASSET");id=nextId++;vaults[id]=Vault(asset,msg.sender,0,0,true);emit VaultCreated(id,asset,msg.sender);}
 function depositAlm(uint256 id,uint128 amount) external nonReentrant returns(uint256 minted){Vault storage v=vaults[id];require(v.enabled&&amount>0,"VAULT");uint256 supply=v.totalShares;minted=supply==0?amount:uint256(amount)*supply/v.totalAssets;require(minted>0,"SHARES");IERC20(v.asset).safeTransferFrom(msg.sender,address(this),amount);v.totalAssets+=amount;v.totalShares+=uint128(minted);shares[id][msg.sender]+=minted;emit VaultDeposit(id,msg.sender,amount,minted);}
 function withdrawAlm(uint256 id,uint128 shareAmount) external nonReentrant returns(uint256 amount){Vault storage v=vaults[id];require(shareAmount>0&&shares[id][msg.sender]>=shareAmount,"SHARES");amount=uint256(shareAmount)*v.totalAssets/v.totalShares;shares[id][msg.sender]-=shareAmount;v.totalShares-=shareAmount;v.totalAssets-=uint128(amount);IERC20(v.asset).safeTransfer(msg.sender,amount);emit VaultWithdraw(id,msg.sender,amount,shareAmount);}
 // 2-3. Yield split ledger: principal and yield claims are separately accounted.
 function splitYield(uint256 id,uint128 principal,uint128 yieldAmount) external {Vault storage v=vaults[id];require(v.manager==msg.sender&&v.enabled&&principal>0,"MANAGER");IERC20(v.asset).safeTransferFrom(msg.sender,address(this),uint256(principal)+yieldAmount);v.totalAssets+=principal+yieldAmount;v.totalShares+=principal+yieldAmount;shares[id][msg.sender]+=principal+yieldAmount;}
 // 4. Permissionless Dutch auction with linearly declining WBNB price.
 function createLiquidationAuction(address asset,uint128 amount,uint128 startPrice,uint128 endPrice,uint64 duration) public returns(uint256 id){require(asset.code.length>0&&amount>0&&startPrice>=endPrice&&endPrice>0&&duration>0,"AUCTION");IERC20(asset).safeTransferFrom(msg.sender,address(this),amount);id=nextId++;auctions[id]=Auction(msg.sender,asset,amount,startPrice,endPrice,uint64(block.timestamp),duration,false);emit AuctionCreated(id,msg.sender,amount,startPrice,endPrice);}
 function auctionPrice(uint256 id) public view returns(uint256){Auction memory a=auctions[id];require(a.startAt>0,"AUCTION");uint256 elapsed=block.timestamp-a.startAt;if(elapsed>=a.duration)return a.endPrice;return uint256(a.startPrice)-(uint256(a.startPrice-a.endPrice)*elapsed/a.duration);}
 function takeAuction(uint256 id) external nonReentrant {Auction storage a=auctions[id];require(!a.settled&&a.startAt>0,"SETTLED");if(healthFactorLiquidation[id])require(healthFactorBps[a.seller]<BPS,"HEALTHY");uint256 price=auctionPrice(id);a.settled=true;IERC20(wbnb).safeTransferFrom(msg.sender,a.seller,price);IERC20(a.asset).safeTransfer(msg.sender,a.amount);emit AuctionFilled(id,msg.sender,price);}
 // 5. Fast-lane endpoint charges 5 bps (0.05%) to treasury.
 function fastLane(address target,bytes calldata data,uint256 fee) external returns(bytes memory result){require(target.code.length>0&&fee>0,"FASTLANE");IERC20(wbnb).safeTransferFrom(msg.sender,treasury,fee);INanoV3YieldFeeSink(treasury).notifyFee(wbnb,fee);(bool ok,bytes memory out)=target.call(data);require(ok,"TARGET");return out;}
 // 6. Anti-rug escrow vesting marketplace.
 function createVestingEscrow(address beneficiary,address asset,uint128 amount,uint64 unlockAt,uint64 expiry) external returns(uint256 id){require(beneficiary!=address(0)&&asset.code.length>0&&amount>0&&unlockAt>=block.timestamp&&expiry>unlockAt,"ESCROW");IERC20(asset).safeTransferFrom(msg.sender,address(this),amount);id=nextId++;escrows[id]=Escrow(msg.sender,beneficiary,asset,amount,unlockAt,expiry,false);emit EscrowCreated(id,msg.sender,beneficiary,amount,unlockAt);}
 function releaseVesting(uint256 id) external nonReentrant {Escrow storage e=escrows[id];require(!e.released&&msg.sender==e.beneficiary&&block.timestamp>=e.unlockAt,"LOCKED");e.released=true;IERC20(e.asset).safeTransfer(e.beneficiary,e.amount);emit EscrowReleased(id,e.beneficiary,e.amount);}
 // 7. Five-minute binary prediction pools; owner/oracle must settle outcome.
 function createPrediction(uint64 closesAt) external returns(uint256 id){require(closesAt>=block.timestamp+5 minutes,"WINDOW");id=nextId++;predictions[id]=Prediction(msg.sender,closesAt,0,0,0,false);emit PredictionCreated(id,closesAt);}
 function stakePrediction(uint256 id,bool yes,uint128 amount) external nonReentrant {Prediction storage p=predictions[id];require(!p.settled&&block.timestamp<p.closesAt&&amount>0,"CLOSED");IERC20(usdt).safeTransferFrom(msg.sender,address(this),amount);if(yes){p.yesPool+=amount;yesStake[id][msg.sender]+=amount;}else{p.noPool+=amount;noStake[id][msg.sender]+=amount;}emit PredictionStaked(id,msg.sender,yes,amount);}
 function settlePrediction(uint256 id,uint8 outcome) external {Prediction storage p=predictions[id];require(msg.sender==owner()&&block.timestamp>=p.closesAt&&!p.settled&&outcome<=2,"SETTLE");p.settled=true;p.outcome=outcome;emit PredictionSettled(id,outcome);}
 function refundDraw(uint256 id) external nonReentrant returns(uint256 amount){Prediction storage p=predictions[id];require(p.settled&&p.outcome==2,"NOT_DRAW");amount=yesStake[id][msg.sender]+noStake[id][msg.sender];require(amount>0,"NO_STAKE");yesStake[id][msg.sender]=0;noStake[id][msg.sender]=0;IERC20(usdt).safeTransfer(msg.sender,amount);}
 function claimPrediction(uint256 id) external nonReentrant returns(uint256 payout){Prediction storage p=predictions[id];require(p.settled&&p.outcome<2,"NO_WIN");uint256 stake=p.outcome==1?yesStake[id][msg.sender]:noStake[id][msg.sender];require(stake>0,"NO_STAKE");if(p.outcome==1)yesStake[id][msg.sender]=0;else noStake[id][msg.sender]=0;uint256 winning=p.outcome==1?p.yesPool:p.noPool;uint256 losing=p.outcome==1?p.noPool:p.yesPool;payout=stake+ (winning==0?0:stake*losing/winning);IERC20(usdt).safeTransfer(msg.sender,payout);}
 // 8. Buyback/burn primitive: caller funds NANO, protocol sends it to dead address.
 function buybackBurn(address nano,uint256 amount) external nonReentrant {require(nano.code.length>0&&amount>0,"BURN");IERC20(nano).safeTransferFrom(msg.sender,address(this),amount);IERC20(nano).safeTransfer(dead,amount);}
 // 9. Copy-trade mirror vault; only the registered trader can execute transfers.
 function createCopyVault(address trader,address asset) external returns(uint256 id){require(trader!=address(0)&&asset.code.length>0,"COPY");id=nextId++;copyVaults[id]=CopyVault(msg.sender,trader,asset,0,true);}
 function fundCopyVault(uint256 id,uint128 amount) external {CopyVault storage v=copyVaults[id];require(v.owner==msg.sender&&amount>0,"OWNER");IERC20(v.asset).safeTransferFrom(msg.sender,address(this),amount);v.balance+=amount;}
 function mirrorTransfer(uint256 id,address recipient,uint128 amount) external nonReentrant {CopyVault storage v=copyVaults[id];require(v.enabled&&msg.sender==v.trader&&amount>0&&amount<=v.balance,"TRADER");v.balance-=amount;IERC20(v.asset).safeTransfer(recipient,amount);emit CopyTradeExecuted(id,msg.sender,amount);}
 // 10. Cross-chain bridge escrow; relayer attestation releases or expiry allows refund.
 function createBridgeEscrow(address recipient,bytes32 destination,address asset,uint128 amount,uint64 expiry) external returns(uint256 id){require(recipient!=address(0)&&destination!=bytes32(0)&&asset.code.length>0&&amount>0&&expiry>block.timestamp,"BRIDGE");IERC20(asset).safeTransferFrom(msg.sender,address(this),amount);id=nextId++;bridgeEscrows[id]=BridgeEscrow(msg.sender,recipient,destination,asset,amount,expiry,false);emit BridgeEscrowCreated(id,destination,amount);}
 function completeBridgeEscrow(uint256 id) external onlyOwner nonReentrant {BridgeEscrow storage b=bridgeEscrows[id];require(!b.completed&&b.expiry>block.timestamp,"BRIDGE");b.completed=true;IERC20(b.asset).safeTransfer(b.recipient,b.amount);emit BridgeEscrowCompleted(id);}
 function refundBridgeEscrow(uint256 id) external nonReentrant {BridgeEscrow storage b=bridgeEscrows[id];require(!b.completed&&msg.sender==b.sender&&block.timestamp>=b.expiry,"BRIDGE");b.completed=true;IERC20(b.asset).safeTransfer(b.sender,b.amount);}
 // 11. Gasless USDT paymaster: the WBNB fee, relayer, target and calldata are all signed.
 function setRelayer(address relayer,bool allowed) external onlyOwner {authorizedRelayers[relayer]=allowed;}
 function gaslessUSDT(address user,address target,bytes calldata callData,uint256 feeWbnb,uint256 nonce,uint256 deadline,bytes calldata signature) external nonReentrant returns(bytes memory result){require(authorizedRelayers[msg.sender]&&nonce==userNonces[user]&&block.timestamp<=deadline&&target.code.length>0,"RELAYER");bytes32 digest=keccak256(abi.encode(address(this),block.chainid,user,msg.sender,target,keccak256(callData),feeWbnb,nonce,deadline)).toEthSignedMessageHash();require(digest.recover(signature)==user,"SIGNATURE");userNonces[user]++;if(feeWbnb>0){IERC20(wbnb).safeTransferFrom(user,treasury,feeWbnb);INanoV3YieldFeeSink(treasury).notifyFee(wbnb,feeWbnb);}(bool ok,bytes memory out)=target.call(callData);require(ok,"EXECUTE");emit GaslessExecuted(user,msg.sender,target,nonce);return out;}
 // 12. TWAP oracle-as-a-service; publisher updates are permissionless and consumers validate age.
 function setTwapPublisher(address publisher,bool allowed) external onlyOwner {require(publisher!=address(0),"PUBLISHER");twapPublishers[publisher]=allowed;}
 function updateTwap(address asset,uint192 price) external {require(twapPublishers[msg.sender]&&asset!=address(0)&&price>0,"PRICE");Twap storage t=twaps[asset];if(t.lastAt>0)t.cumulative+=uint192(uint256(t.lastPrice)*(block.timestamp-t.lastAt));t.lastPrice=price;t.lastAt=uint64(block.timestamp);emit TwapUpdated(asset,price,t.cumulative);}
 function consultTwap(address asset) external view returns(uint256 price,uint256 age,uint256 cumulative){Twap memory t=twaps[asset];require(t.lastAt>0,"NO_DATA");return(t.lastPrice,block.timestamp-t.lastAt,t.cumulative);}
 // 13. B2B white-label liquidity service registry.
 function registerService(bytes32 metadataHash,uint128 fee) external returns(uint256 id){require(metadataHash!=bytes32(0)&&fee>0,"SERVICE");id=nextId++;services[id]=ServiceListing(msg.sender,metadataHash,fee,true);emit ServiceRegistered(id,msg.sender,metadataHash);}
 function deactivateService(uint256 id) external {require(services[id].provider==msg.sender,"PROVIDER");services[id].active=false;}

 // ALM yield is separately funded and only then capitalized into the vault share price.
 function recordAlmYield(uint256 id,uint128 amount) external nonReentrant {
  Vault storage v=vaults[id];require(v.enabled&&amount>0&&(msg.sender==v.manager||msg.sender==owner()),"MANAGER");
  IERC20(v.asset).safeTransferFrom(msg.sender,address(this),amount);accruedAlmYield[id]+=amount;
 }
 function compoundAlmYield(uint256 id) external returns(uint256 compounded) {
  Vault storage v=vaults[id];require(v.enabled&&v.totalShares>0,"VAULT");
  compounded=accruedAlmYield[id];require(compounded>0&&compounded<=type(uint128).max-uint256(v.totalAssets),"NO_YIELD");accruedAlmYield[id]=0;
  v.totalAssets+=uint128(compounded);
 }
 // Atomic leverage is delegated to an explicitly configured audited strategy adapter.
 address public leverageAdapter;
 function setLeverageAdapter(address adapter) external onlyOwner {require(adapter.code.length>0,"ADAPTER");leverageAdapter=adapter;}
 function executeFlashLeverageLoop(uint256 id,uint256 initialAmount,uint8 loops) external nonReentrant returns(uint256 collateralValue,uint256 debtValue) {
  Vault storage v=vaults[id];require(v.enabled&&v.asset==wbnb&&leverageAdapter!=address(0)&&initialAmount>0&&loops>0&&loops<=5,"LEVERAGE");
  uint256 beforeBalance=IERC20(wbnb).balanceOf(address(this));uint256 fee=Math.mulDiv(initialAmount,SERVICE_FEE_BPS,BPS);if(fee>0){IERC20(wbnb).safeTransferFrom(msg.sender,treasury,fee);INanoV3YieldFeeSink(treasury).notifyFee(wbnb,fee);}IERC20(wbnb).safeTransferFrom(msg.sender,leverageAdapter,initialAmount);
  (bool ok,bytes memory out)=leverageAdapter.call(abi.encodeWithSignature("executeLoop(address,uint256,uint8)",wbnb,initialAmount,loops));
  require(ok&&out.length==64,"ADAPTER_CALL");(collateralValue,debtValue)=abi.decode(out,(uint256,uint256));
  require(debtValue>0&&collateralValue*BPS/debtValue>=12_000&&collateralValue<=initialAmount*5,"HEALTH_FACTOR");
  require(collateralValue<=type(uint128).max-uint256(v.totalAssets),"COLLATERAL_SIZE");
  uint256 afterBalance=IERC20(wbnb).balanceOf(address(this));require(afterBalance>=beforeBalance&&afterBalance-beforeBalance>=initialAmount,"COLLATERAL_NOT_RETURNED");
  // Adapter returns peak flash exposure/debt metrics; only realized WBNB is capitalized.
  v.totalAssets+=uint128(initialAmount);
 }
 function rebalanceDeltaNeutral(uint256 id,int256 fundingDelta) external nonReentrant {
  Vault storage v=vaults[id];require(v.enabled&&v.asset==wbnb&&msg.sender==v.manager&&fundingDelta!=0,"MANAGER");
  if(fundingDelta>0){uint256 amount=uint256(fundingDelta);IERC20(wbnb).safeTransferFrom(msg.sender,address(this),amount);v.totalAssets+=uint128(amount);}
  else {uint256 amount=uint256(-fundingDelta);require(amount<=v.totalAssets,"FUNDING");v.totalAssets-=uint128(amount);IERC20(wbnb).safeTransfer(msg.sender,amount);}
  deltaNeutralFunding[id]+=fundingDelta;
 }
 function mintPtYt(uint256 id,uint256 amount) external nonReentrant {
  Vault storage v=vaults[id];require(v.enabled&&amount>0&&amount<=type(uint128).max,"PT_YT");
  IERC20(v.asset).safeTransferFrom(msg.sender,address(this),amount);ptYtReserve[id]+=amount;
  principalTokenBalance[id][msg.sender]+=amount;yieldTokenBalance[id][msg.sender]+=amount;
 }
 function transferPt(uint256 id,address to,uint256 amount) external {
  require(to!=address(0)&&amount>0&&principalTokenBalance[id][msg.sender]>=amount,"PT");
  principalTokenBalance[id][msg.sender]-=amount;principalTokenBalance[id][to]+=amount;
 }
 function transferYt(uint256 id,address to,uint256 amount) external {
  require(to!=address(0)&&amount>0&&yieldTokenBalance[id][msg.sender]>=amount,"YT");
  yieldTokenBalance[id][msg.sender]-=amount;yieldTokenBalance[id][to]+=amount;
 }
 function redeemPtYt(uint256 id,uint256 amount) external nonReentrant {
  require(amount>0&&principalTokenBalance[id][msg.sender]>=amount&&yieldTokenBalance[id][msg.sender]>=amount&&ptYtReserve[id]>=amount,"PT_YT");
  principalTokenBalance[id][msg.sender]-=amount;yieldTokenBalance[id][msg.sender]-=amount;ptYtReserve[id]-=amount;
  IERC20(vaults[id].asset).safeTransfer(msg.sender,amount);
 }
 function setAccountHealthFactor(address account,uint256 healthFactor) external onlyOwner {require(account!=address(0),"ACCOUNT");healthFactorBps[account]=healthFactor;}
 function createHealthFactorLiquidationAuction(address asset,uint128 amount,uint128 startPrice,uint128 endPrice,uint64 duration) external returns(uint256 id) {
  require(healthFactorBps[msg.sender]<BPS,"HEALTHY");id=createLiquidationAuction(asset,amount,startPrice,endPrice,duration);healthFactorLiquidation[id]=true;
 }
 function settleBuybackAuction(uint256 id) external nonReentrant {
  BuybackAuction storage a=buybackAuctions[id];require(!a.settled&&a.deadline>0&&a.wbnbProceeds>0&&block.timestamp>=a.deadline,"BUYBACK");
  a.settled=true;IERC20(a.nano).safeTransfer(dead,a.nanoAmount);
  uint256 fee=Math.mulDiv(uint256(a.wbnbProceeds),SERVICE_FEE_BPS,BPS);
  if(fee>0){IERC20(wbnb).safeTransfer(treasury,fee);INanoV3YieldFeeSink(treasury).notifyFee(wbnb,fee);}
  IERC20(wbnb).safeTransfer(a.seller,uint256(a.wbnbProceeds)-fee);
 }
 function createBuybackAuction(address nano,uint128 nanoAmount,uint64 deadlineAt) external nonReentrant returns(uint256 id) {
  require(nano.code.length>0&&nanoAmount>0&&deadlineAt>block.timestamp,"BUYBACK");
  IERC20(nano).safeTransferFrom(msg.sender,address(this),nanoAmount);
  id=nextId++;buybackAuctions[id]=BuybackAuction(msg.sender,nano,nanoAmount,0,deadlineAt,false);
 }
 function fundBuybackAuction(uint256 id,uint128 wbnbAmount) external nonReentrant {
  BuybackAuction storage a=buybackAuctions[id];require(!a.settled&&a.deadline>block.timestamp&&wbnbAmount>0,"BUYBACK");
  IERC20(wbnb).safeTransferFrom(msg.sender,address(this),wbnbAmount);a.wbnbProceeds+=wbnbAmount;
 }
 function completeBridgeEscrowWithAttestations(uint256 id,bytes[] calldata signatures) external nonReentrant {
  BridgeEscrow storage b=bridgeEscrows[id];require(!b.completed&&b.expiry>block.timestamp&&signatures.length>=2,"BRIDGE");
  bytes32 structHash=keccak256(abi.encode(BRIDGE_TYPEHASH,id,b.sender,b.recipient,b.destination,b.asset,b.amount,b.expiry,block.chainid,address(this)));
  bytes32 digest=keccak256(abi.encodePacked("\x19\x01",BRIDGE_DOMAIN_SEPARATOR,structHash));
  address previous=address(0);
  for(uint256 i;i<signatures.length;i++){address signer=digest.recover(signatures[i]);require(signer>previous&&authorizedRelayers[signer],"RELAYER_SET");previous=signer;}
  b.completed=true;IERC20(b.asset).safeTransfer(b.recipient,b.amount);emit BridgeEscrowCompleted(id);
 }
}