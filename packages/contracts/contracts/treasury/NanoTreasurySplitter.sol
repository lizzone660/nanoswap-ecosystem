// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface INanoLiquidityAdapter {
    // Trusted adapter executes the venue-specific swap/add-liquidity flow and sends LP tokens to recipient.
    function addLiquidityFromTreasury(address asset,uint256 amount,address recipient) external returns(uint256 usedAsset,uint256 usedNano);
}
interface INanoTreasuryRouter {
    function getAmountsOut(uint256 amountIn,address[] calldata path) external view returns(uint256[] memory amounts);
    function swapExactETHForTokens(uint256 amountOutMin,address[] calldata path,address to,uint256 deadline) external payable returns(uint256[] memory amounts);
}
contract NanoTreasurySplitter is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    address public adminProfitWallet;
    address public immutable nanoToken;
    address public immutable usdt;
    address public wrappedNative;
    INanoTreasuryRouter public valuationRouter;
    address public nanoAdapter;
    address public pancakeAdapter;
    address public biswapAdapter;
    uint256 public thresholdUsdt = 25e18;
    uint256 public slippageBps = 100;
    uint256 private constant BPS = 10_000;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    mapping(address=>bool) public feeSource;
    event FeeSourceSet(address indexed source,bool enabled);
    event ThresholdSet(uint256 value);
    event ValuationConfigSet(address indexed router,address indexed wrappedNative,uint256 slippageBps);
    event Distributed(uint256 bnbIn,uint256 usdtFromBnb,uint256 usdtTotal,uint256 adminAmount,uint256 nanoAmount,uint256 pancakeAmount,uint256 biswapAmount);
    constructor(address admin,address nano,address stable) Ownable(msg.sender) {
        require(admin!=address(0)&&nano!=address(0)&&stable!=address(0),"ARGS");
        adminProfitWallet=admin; nanoToken=nano; usdt=stable;
    }
    function configureValuation(address router,address wbnb,uint256 slippage) external onlyOwner {
        require(router!=address(0)&&wbnb!=address(0)&&slippage<=1_000,"VALUATION_ARGS");
        valuationRouter=INanoTreasuryRouter(router); wrappedNative=wbnb; slippageBps=slippage;
        emit ValuationConfigSet(router,wbnb,slippage);
    }
    function configureAdapters(address nanoDex,address pancake,address biswap) external onlyOwner {
        require(nanoDex!=address(0)&&pancake!=address(0)&&biswap!=address(0),"ADAPTER");
        nanoAdapter=nanoDex; pancakeAdapter=pancake; biswapAdapter=biswap;
    }
    function setAdminProfitWallet(address wallet) external onlyOwner { require(wallet!=address(0),"WALLET"); adminProfitWallet=wallet; }
    function setFeeSource(address source,bool allowed) external onlyOwner { require(source!=address(0),"SOURCE"); feeSource[source]=allowed; emit FeeSourceSet(source,allowed); }
    function setThreshold(uint256 value) external onlyOwner { require(value>=25e18&&value<=50e18,"THRESHOLD_RANGE"); thresholdUsdt=value; emit ThresholdSet(value); }
    function notifyFee(address,uint256) external view { require(feeSource[msg.sender],"SOURCE"); }
    function bnbValueUsdt() public view returns(uint256) {
        uint256 bnb=address(this).balance;
        if(bnb==0) return 0;
        require(address(valuationRouter)!=address(0)&&wrappedNative!=address(0),"VALUATION_NOT_CONFIGURED");
        address[] memory path=new address[](2); path[0]=wrappedNative; path[1]=usdt;
        uint256[] memory q=valuationRouter.getAmountsOut(bnb,path);
        require(q.length==2,"BAD_QUOTE"); return q[1];
    }
    function treasuryValueUsdt() public view returns(uint256) { return IERC20(usdt).balanceOf(address(this))+bnbValueUsdt(); }
    function distributeTreasury() external nonReentrant {
        uint256 bnb=address(this).balance;
        uint256 quoted=bnbValueUsdt();
        uint256 stableBalance=IERC20(usdt).balanceOf(address(this));
        require(stableBalance+quoted>=thresholdUsdt,"BELOW_THRESHOLD");
        require(nanoAdapter!=address(0)&&pancakeAdapter!=address(0)&&biswapAdapter!=address(0),"ADAPTERS_NOT_CONFIGURED");
        uint256 received;
        if(bnb>0) {
            address[] memory path=new address[](2); path[0]=wrappedNative; path[1]=usdt;
            uint256 beforeBal=stableBalance;
            valuationRouter.swapExactETHForTokens{value:bnb}(quoted*(BPS-slippageBps)/BPS,path,address(this),block.timestamp);
            received=IERC20(usdt).balanceOf(address(this))-beforeBal;
        }
        uint256 total=IERC20(usdt).balanceOf(address(this));
        require(total>=thresholdUsdt,"BELOW_THRESHOLD_AFTER_SWAP");
        uint256 adminAmount=total/2;
        uint256 nanoAmount=total/4;
        uint256 externalAmount=total-adminAmount-nanoAmount;
        IERC20(usdt).safeTransfer(adminProfitWallet,adminAmount);
        _add(nanoAdapter,nanoAmount);
        uint256 pancakeAmount=externalAmount/2;
        uint256 biswapAmount=externalAmount-pancakeAmount;
        _add(pancakeAdapter,pancakeAmount);
        _add(biswapAdapter,biswapAmount);
        emit Distributed(bnb,received,total,adminAmount,nanoAmount,pancakeAmount,biswapAmount);
    }
    function _add(address adapter,uint256 amount) private {
        if(amount==0) return;
        IERC20(usdt).forceApprove(adapter,amount);
        (uint256 usedAsset,uint256 usedNano)=INanoLiquidityAdapter(adapter).addLiquidityFromTreasury(usdt,amount,DEAD);
        require(usedAsset<=amount && usedNano>0,"BAD_LIQUIDITY_RESULT");
        IERC20(usdt).forceApprove(adapter,0);
    }
    receive() external payable {}
}
