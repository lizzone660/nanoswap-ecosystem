// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface INanoLaunchpadBatch {
 function createToken(string calldata name_,string calldata symbol_,uint256 supply,uint16 buyTax,uint16 sellTax,uint16 maxWalletBps) external payable returns(address token,address curve);
}
interface INanoCurveBuy { function buyFor(address recipient,uint256 minTokens) external payable; }
interface IOwnableToken { function renounceOwnership() external; }

contract NanoCreatorSuite is Ownable, ReentrancyGuard {
 using SafeERC20 for IERC20;
 address public treasury;
 INanoLaunchpadBatch public launchpad;
 address public constant DEAD=0x000000000000000000000000000000000000dEaD;
 uint256 public launchFeeWei; uint256 public airdropFeeWei; uint256 public lockFeeWei; uint256 public burnFeeWei; uint256 public renounceFeeWei;
 uint256 public nextLockId=1;
 struct Lock { address token; address beneficiary; uint256 amount; uint64 unlockAt; bool released; }
 mapping(uint256=>Lock) public locks;
 event TokenBundled(address indexed creator,address indexed token,address indexed curve,uint256 wallets);
 event LockCreated(uint256 indexed lockId,address indexed token,address indexed beneficiary,uint256 amount,uint64 unlockAt);
 event LockReleased(uint256 indexed lockId,address indexed beneficiary,uint256 amount);
 event Airdrop(address indexed sender,address indexed token,uint256 recipients,uint256 total);
 constructor(address launchpad_,address sink) Ownable(msg.sender) { require(launchpad_.code.length>0 && sink!=address(0),"CONFIG"); launchpad=INanoLaunchpadBatch(launchpad_); treasury=sink; }
 function configureFees(uint256 launch,uint256 airdrop,uint256 lock_,uint256 burn,uint256 renounce_) external onlyOwner { launchFeeWei=launch;airdropFeeWei=airdrop;lockFeeWei=lock_;burnFeeWei=burn;renounceFeeWei=renounce_; }
 function setTreasury(address sink) external onlyOwner { require(sink!=address(0),"ZERO"); treasury=sink; }
 function launchBundledToken(string calldata name_,string calldata symbol_,uint256 supply,uint16 buyTax,uint16 sellTax,uint16 maxWalletBps,address[] calldata wallets,uint256[] calldata buyValues,uint256 minTokensPerWallet) external payable nonReentrant returns(address token,address curve) {
  require(wallets.length>0 && wallets.length<=5 && wallets.length==buyValues.length,"WALLETS"); require(msg.value>=launchFeeWei,"FEE");
  (bool paid,)=treasury.call{value:launchFeeWei}(""); require(paid,"FEE_TRANSFER");
  uint256 totalBuys; for(uint256 i;i<buyValues.length;i++){ require(wallets[i]!=address(0),"WALLET"); totalBuys+=buyValues[i]; }
  require(msg.value-launchFeeWei>=totalBuys,"VALUE");
  (token,curve)=launchpad.createToken{value:msg.value-launchFeeWei-totalBuys}(name_,symbol_,supply,buyTax,sellTax,maxWalletBps);
  for(uint256 i;i<wallets.length;i++) if(buyValues[i]>0) INanoCurveBuy(curve).buyFor{value:buyValues[i]}(wallets[i],minTokensPerWallet);
  emit TokenBundled(msg.sender,token,curve,wallets.length);
 }
 function multiSendAirdrop(address token,address[] calldata recipients,uint256[] calldata amounts) external payable nonReentrant {
  require(recipients.length>0 && recipients.length<=500 && recipients.length==amounts.length && msg.value>=airdropFeeWei,"AIRDROP");
  (bool paid,)=treasury.call{value:airdropFeeWei}(""); require(paid,"FEE_TRANSFER"); uint256 total;
  if(token==address(0)){ for(uint256 i;i<recipients.length;i++){ require(recipients[i]!=address(0),"RECIPIENT"); total+=amounts[i]; (bool ok,)=recipients[i].call{value:amounts[i]}(""); require(ok,"BNB_SEND"); } }
  else { for(uint256 i;i<recipients.length;i++){ require(recipients[i]!=address(0),"RECIPIENT"); total+=amounts[i]; IERC20(token).safeTransferFrom(msg.sender,recipients[i],amounts[i]); } }
  emit Airdrop(msg.sender,token,recipients.length,total);
 }
 function lockLiquidity(address token,uint256 amount,address beneficiary,uint64 unlockAt) external payable nonReentrant returns(uint256 id) {
  require(token!=address(0) && beneficiary!=address(0) && amount>0 && unlockAt>block.timestamp && msg.value>=lockFeeWei,"LOCK");
  (bool paid,)=treasury.call{value:lockFeeWei}(""); require(paid,"FEE_TRANSFER"); IERC20(token).safeTransferFrom(msg.sender,address(this),amount);
  id=nextLockId++; locks[id]=Lock(token,beneficiary,amount,unlockAt,false); emit LockCreated(id,token,beneficiary,amount,unlockAt);
 }
 function unlockLiquidity(uint256 id) external nonReentrant {
  Lock storage l=locks[id]; require(!l.released && block.timestamp>=l.unlockAt && (msg.sender==l.beneficiary || msg.sender==owner()),"LOCKED");
  l.released=true; IERC20(l.token).safeTransfer(l.beneficiary,l.amount); emit LockReleased(id,l.beneficiary,l.amount);
 }
 function burnToBoost(address token,uint256 amount) external payable nonReentrant {
  require(amount>0 && msg.value>=burnFeeWei,"BURN"); (bool paid,)=treasury.call{value:burnFeeWei}(""); require(paid,"FEE_TRANSFER");
  IERC20(token).safeTransferFrom(msg.sender,DEAD,amount);
 }
 function renounceTokenOwnership(address token) external payable nonReentrant {
  require(token.code.length>0 && msg.value>=renounceFeeWei,"TOKEN"); (bool paid,)=treasury.call{value:renounceFeeWei}(""); require(paid,"FEE_TRANSFER");
  require(IOwnableToken(token).owner()==msg.sender,"NOT_OWNER"); IOwnableToken(token).renounceOwnership();
 }
 function recoverToken(address token,address to,uint256 amount) external onlyOwner { IERC20(token).safeTransfer(to,amount); }
 receive() external payable {}
}