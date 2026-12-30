// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
interface INanoLiquidityAdapter { function addLiquidityFromTreasury(address asset,uint256 amount,address recipient) external returns(uint256 usedAsset,uint256 usedNano); }
interface INanoTreasuryRouter { function getAmountsOut(uint256 amountIn,address[] calldata path) external view returns(uint256[] memory amounts); function swapExactETHForTokens(uint256 amountOutMin,address[] calldata path,address to,uint256 deadline) external payable returns(uint256[] memory amounts); }
contract NanoTreasurySplitter is Ownable,ReentrancyGuard{
 using SafeERC20 for IERC20;address public adminProfitWallet;address public immutable nanoToken;address public immutable usdt;address public wrappedNative;INanoTreasuryRouter public valuationRouter;address public nanoAdapter;address public pancakeAdapter;address public biswapAdapter;address public nanoMMVault;
 uint256 public thresholdUsdt=25e18;uint256 public slippageBps=100;
 // Per-asset accounting avoids mixing token decimals or denominations.
 mapping(address=>uint256) public devAccruedByAsset;mapping(address=>uint256) public ecosystemAccruedByAsset;
 uint256 public devAccrued;uint256 public ecosystemAccrued;
 event LedgerCredited(address indexed source,address indexed asset,uint256 amount,uint256 devShare,uint256 ecosystemShare);uint256 public constant BPS=10_000;uint256 public constant ADMIN_BPS=5_000;uint256 public constant NANOSWAP_LP_BPS=1_250;uint256 public constant PANCAKESWAP_LP_BPS=1_250;uint256 public constant BISWAP_LP_BPS=1_250;uint256 public constant MMVAULT_BPS=1_250;address public constant DEAD=0x000000000000000000000000000000000000dEaD;
 event FeeNotified(address indexed source,address indexed asset,uint256 amount);event ThresholdSet(uint256 value);event ValuationConfigSet(address indexed router,address indexed wrappedNative,uint256 slippageBps);event MMVaultSet(address indexed vault);event Distributed(uint256 bnbIn,uint256 usdtFromBnb,uint256 usdtTotal,uint256 adminAmount,uint256 nanoAmount,uint256 pancakeAmount,uint256 biswapAmount,uint256 mmVaultAmount);
 constructor(address admin,address nano,address stable) Ownable(msg.sender){require(admin!=address(0)&&nano!=address(0)&&stable!=address(0),"ARGS");adminProfitWallet=admin;nanoToken=nano;usdt=stable;}
 function configureValuation(address router,address wbnb,uint256 slippage) external onlyOwner{require(router.code.length>0&&wbnb!=address(0)&&slippage<=1000,"ARGS");valuationRouter=INanoTreasuryRouter(router);wrappedNative=wbnb;slippageBps=slippage;emit ValuationConfigSet(router,wbnb,slippage);}
 function configureAdapters(address nd,address pc,address bs) external onlyOwner{require(nd.code.length>0&&pc.code.length>0&&bs.code.length>0,"ADAPTER");nanoAdapter=nd;pancakeAdapter=pc;biswapAdapter=bs;}
 function setMMVault(address vault) external onlyOwner{require(vault.code.length>0,"VAULT");nanoMMVault=vault;emit MMVaultSet(vault);}
 function setAdminProfitWallet(address wallet) external onlyOwner{require(wallet!=address(0),"WALLET");adminProfitWallet=wallet;}
 function setThreshold(uint256 value) external onlyOwner{require(value>=25e18&&value<=50e18,"RANGE");thresholdUsdt=value;emit ThresholdSet(value);}
 function notifyFee(address asset,uint256 amount) external{require(msg.sender.code.length>0&&asset!=address(0)&&amount>0,"FEE");_credit(asset,amount);emit FeeNotified(msg.sender,asset,amount);}
 /// @notice Called by a taxed ERC-20 after it transfers the protocol tax here.
 /// @dev No token transfer occurs in this hook; the balance has already arrived.
 function creditERC20Fee(address asset,uint256 amount) external {
  require(msg.sender==asset&&asset.code.length>0&&amount>0,"TOKEN_ONLY");
  _credit(asset,amount);emit FeeNotified(msg.sender,asset,amount);
 }
 function _credit(address asset,uint256 amount) private {
  uint256 dev=amount/2;uint256 ecosystem=amount-dev;
  devAccruedByAsset[asset]+=dev;ecosystemAccruedByAsset[asset]+=ecosystem;
  emit LedgerCredited(msg.sender,asset,amount,dev,ecosystem);
 }

 function bnbValueUsdt() public view returns(uint256){uint256 bnb=address(this).balance;if(bnb==0)return 0;require(address(valuationRouter)!=address(0)&&wrappedNative!=address(0),"VALUATION");address[] memory p=new address[](2);p[0]=wrappedNative;p[1]=usdt;uint256[] memory q=valuationRouter.getAmountsOut(bnb,p);require(q.length==2,"QUOTE");return q[1];}
 function treasuryValueUsdt() public view returns(uint256){return IERC20(usdt).balanceOf(address(this))+bnbValueUsdt();}
 function distributeTreasury() external nonReentrant{
  uint256 bnb=address(this).balance;
  uint256 quoted=bnbValueUsdt();
  uint256 stableBefore=IERC20(usdt).balanceOf(address(this));
  require(stableBefore+quoted>=thresholdUsdt,"THRESHOLD");
  require(nanoAdapter!=address(0)&&pancakeAdapter!=address(0)&&biswapAdapter!=address(0)&&nanoMMVault!=address(0),"CONFIG");
  uint256 received;
  if(bnb>0){
   require(address(this).balance==bnb,"BNB_BALANCE_CHANGED");
   address[] memory p=new address[](2);p[0]=wrappedNative;p[1]=usdt;
   uint256 minOut=quoted*(BPS-slippageBps)/BPS;
   valuationRouter.swapExactETHForTokens{value:bnb}(minOut,p,address(this),block.timestamp);
   require(address(this).balance==0,"BNB_NOT_SPENT");
   uint256 stableAfterSwap=IERC20(usdt).balanceOf(address(this));
   require(stableAfterSwap>=stableBefore+minOut,"SWAP_BALANCE");
   received=stableAfterSwap-stableBefore;
  }
  uint256 total=IERC20(usdt).balanceOf(address(this));
  require(total>=thresholdUsdt,"POST_SWAP_THRESHOLD");
  uint256 adminAmount=total*ADMIN_BPS/BPS;
  uint256 nanoAmount=total*NANOSWAP_LP_BPS/BPS;
  uint256 pancakeAmount=total*PANCAKESWAP_LP_BPS/BPS;
  uint256 biswapAmount=total*BISWAP_LP_BPS/BPS;
  uint256 mmAmount=total*MMVAULT_BPS/BPS;
  uint256 allocated=adminAmount+nanoAmount+pancakeAmount+biswapAmount+mmAmount;
  adminAmount+=total-allocated; // deterministic rounding dust stays with the admin allocation.
  IERC20(usdt).safeTransfer(adminProfitWallet,adminAmount);
  IERC20(usdt).safeTransfer(nanoMMVault,mmAmount);
  _add(nanoAdapter,nanoAmount);
  _add(pancakeAdapter,pancakeAmount);
  _add(biswapAdapter,biswapAmount);
  require(IERC20(usdt).balanceOf(address(this))==0,"TREASURY_DUST");
  emit Distributed(bnb,received,total,adminAmount,nanoAmount,pancakeAmount,biswapAmount,mmAmount);
 }
 function _add(address adapter,uint256 amount) private{
  if(amount==0)return;
  uint256 beforeBalance=IERC20(usdt).balanceOf(address(this));
  IERC20(usdt).forceApprove(adapter,amount);
  (uint256 usedAsset,uint256 usedNano)=INanoLiquidityAdapter(adapter).addLiquidityFromTreasury(usdt,amount,DEAD);
  uint256 afterBalance=IERC20(usdt).balanceOf(address(this));
  require(usedAsset<=amount&&usedNano>0&&beforeBalance-afterBalance==usedAsset,"LP_BALANCE_MISMATCH");
  IERC20(usdt).forceApprove(adapter,0);
 }
 receive() external payable{if(msg.value>0)_credit(address(0),msg.value);}
}