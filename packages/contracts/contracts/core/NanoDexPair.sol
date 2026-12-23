// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";

interface IERC3156FlashBorrowerNano {
    function onFlashLoan(address initiator, address token, uint256 amount, uint256 fee, bytes calldata data) external returns (bytes32);
}
interface INanoTreasurySink { function notifyFee(address asset, uint256 amount) external; }

contract NanoDexPair is ERC20, ReentrancyGuard {
    using SafeERC20 for IERC20;
    uint256 public constant MINIMUM_LIQUIDITY = 1_000;
    uint256 public constant SWAP_FEE_BPS = 125; // 0.125%, denominator 100,000
    uint256 public constant FEE_DENOMINATOR = 100_000;
    uint256 public constant FLASH_FEE_BPS = 25; // 0.025%, denominator 100,000
    address public immutable factory;
    address public token0;
    address public token1;
    address public treasury;
    uint112 private reserve0;
    uint112 private reserve1;
    uint32 private lastTimestamp;
    bool private initialized;
    bytes32 private constant CALLBACK_SUCCESS = keccak256("ERC3156FlashBorrower.onFlashLoan");

    event Mint(address indexed sender, uint amount0, uint amount1, uint liquidity);
    event Swap(address indexed sender, address indexed input, uint amountIn, uint amountOut, address indexed to, uint fee);
    event Sync(uint112 reserve0, uint112 reserve1);
    event FlashLoan(address indexed receiver, address indexed token, uint256 amount, uint256 fee);

    constructor() ERC20("NanoSwap LP", "NANO-LP") { factory = msg.sender; }
    function initialize(address a, address b, address feeSink) external {
        require(msg.sender == factory && !initialized, "PAIR_INIT");
        require(a != address(0) && b != address(0) && a != b && feeSink != address(0), "PAIR_ARGS");
        (token0, token1) = a < b ? (a,b) : (b,a);
        treasury = feeSink; initialized = true;
    }
    function getReserves() external view returns(uint112,uint112,uint32) { return(reserve0,reserve1,lastTimestamp); }
    function _update() private {
        uint256 b0 = IERC20(token0).balanceOf(address(this));
        uint256 b1 = IERC20(token1).balanceOf(address(this));
        require(b0 <= type(uint112).max && b1 <= type(uint112).max, "RESERVE_OVERFLOW");
        reserve0 = uint112(b0); reserve1 = uint112(b1); lastTimestamp = uint32(block.timestamp);
        emit Sync(reserve0,reserve1);
    }
    function mint(address to) external nonReentrant returns(uint256 liquidity) {
        uint256 b0=IERC20(token0).balanceOf(address(this)); uint256 b1=IERC20(token1).balanceOf(address(this));
        uint256 a0=b0-reserve0; uint256 a1=b1-reserve1;
        if(totalSupply()==0) { liquidity=Math.sqrt(a0*a1)-MINIMUM_LIQUIDITY; _mint(address(0xdead),MINIMUM_LIQUIDITY); }
        else liquidity=Math.min(a0*totalSupply()/reserve0,a1*totalSupply()/reserve1);
        require(liquidity>0,"LIQUIDITY_ZERO"); _mint(to,liquidity); _update(); emit Mint(msg.sender,a0,a1,liquidity);
    }
    function swap(address input,uint256 amountOut,address to) external nonReentrant returns(uint256 fee) {
        require(to!=token0 && to!=token1 && to!=address(this),"BAD_TO");
        bool zero=input==token0; require(zero || input==token1,"BAD_INPUT");
        (uint256 rin,uint256 rout) = zero ? (uint256(reserve0),uint256(reserve1)) : (uint256(reserve1),uint256(reserve0));
        require(amountOut>0 && amountOut<rout,"BAD_OUT");
        uint256 balIn=IERC20(input).balanceOf(address(this));
        uint256 amountIn=balIn-rin; require(amountIn>0,"NO_INPUT");
        fee=amountIn*SWAP_FEE_BPS/FEE_DENOMINATOR;
        uint256 net=amountIn-fee;
        uint256 expected=net*rout/(rin+net);
        require(amountOut<=expected,"K");
        if(fee>0) { IERC20(input).safeTransfer(treasury,fee); INanoTreasurySink(treasury).notifyFee(input,fee); }
        IERC20(zero?token1:token0).safeTransfer(to,amountOut);
        _update(); emit Swap(msg.sender,input,amountIn,amountOut,to,fee);
    }
    function maxFlashLoan(address token) external view returns(uint256) {
        if(token==token0) return IERC20(token0).balanceOf(address(this));
        if(token==token1) return IERC20(token1).balanceOf(address(this));
        return 0;
    }
    function flashFee(address token,uint256 amount) public view returns(uint256) {
        require(token==token0 || token==token1,"UNSUPPORTED_TOKEN");
        return amount*FLASH_FEE_BPS/FEE_DENOMINATOR;
    }
    function flashLoan(IERC3156FlashBorrowerNano receiver,address token,uint256 amount,bytes calldata data) external nonReentrant returns(bool) {
        require(token==token0 || token==token1,"UNSUPPORTED_TOKEN");
        IERC20 asset=IERC20(token); require(amount<=asset.balanceOf(address(this)),"LIQUIDITY");
        uint256 fee=flashFee(token,amount); asset.safeTransfer(address(receiver),amount);
        require(receiver.onFlashLoan(msg.sender,token,amount,fee,data)==CALLBACK_SUCCESS,"CALLBACK");
        asset.safeTransferFrom(address(receiver),address(this),amount+fee);
        if(fee>0) { asset.safeTransfer(treasury,fee); INanoTreasurySink(treasury).notifyFee(token,fee); }
        _update(); emit FlashLoan(address(receiver),token,amount,fee); return true;
    }
}
