// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface INanoLiquidityAdapter {
    // Adapter must enforce min-outs, deadlines, trusted router allowlists and return actual consumed amounts.
    function addLiquidityFromTreasury(address asset,uint256 amount,address recipient) external returns(uint256 usedAsset,uint256 usedNano);
}
contract NanoTreasurySplitter is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    address public adminProfitWallet;
    address public nanoToken;
    address public usdt;
    address public nanoAdapter;
    address public pancakeAdapter;
    address public biswapAdapter;
    uint256 public thresholdUsdt = 25e18;
    mapping(address=>bool) public feeSource;
    event FeeSourceSet(address indexed source,bool enabled);
    event ThresholdSet(uint256 value);
    event Distributed(address indexed asset,uint256 amount,uint256 adminAmount,uint256 nanoAmount,uint256 pancakeAmount,uint256 biswapAmount);
    constructor(address admin,address nano,address stable) Ownable(msg.sender) {
        require(admin!=address(0)&&nano!=address(0)&&stable!=address(0),"ARGS");
        adminProfitWallet=admin; nanoToken=nano; usdt=stable;
    }
    function configureAdapters(address nanoDex,address pancake,address biswap) external onlyOwner {
        require(nanoDex!=address(0)&&pancake!=address(0)&&biswap!=address(0),"ADAPTER");
        nanoAdapter=nanoDex; pancakeAdapter=pancake; biswapAdapter=biswap;
    }
    function setFeeSource(address source,bool allowed) external onlyOwner { feeSource[source]=allowed; emit FeeSourceSet(source,allowed); }
    function setThreshold(uint256 value) external onlyOwner { require(value>=25e18&&value<=50e18,"THRESHOLD_RANGE"); thresholdUsdt=value; emit ThresholdSet(value); }
    function notifyFee(address,uint256) external { require(feeSource[msg.sender],"SOURCE"); }
    function distributeTreasury(address asset,uint256 amount) external nonReentrant {
        require(asset==usdt,"USD_THRESHOLD_ASSET_ONLY");
        require(amount>0 && IERC20(asset).balanceOf(address(this))>=amount && amount>=thresholdUsdt,"BELOW_THRESHOLD");
        require(nanoAdapter!=address(0)&&pancakeAdapter!=address(0)&&biswapAdapter!=address(0),"ADAPTERS");
        IERC20(asset).safeTransfer(adminProfitWallet,amount/2);
        uint256 pool=amount-amount/2;
        uint256 nanoPart=pool/2; uint256 extPart=pool-nanoPart;
        IERC20(asset).forceApprove(nanoAdapter,nanoPart); INanoLiquidityAdapter(nanoAdapter).addLiquidityFromTreasury(asset,nanoPart,address(this));
        uint256 p=extPart/2; uint256 b=extPart-p;
        IERC20(asset).forceApprove(pancakeAdapter,p); INanoLiquidityAdapter(pancakeAdapter).addLiquidityFromTreasury(asset,p,address(this));
        IERC20(asset).forceApprove(biswapAdapter,b); INanoLiquidityAdapter(biswapAdapter).addLiquidityFromTreasury(asset,b,address(this));
        emit Distributed(asset,amount,amount/2,nanoPart,p,b);
    }
    receive() external payable {}
}
