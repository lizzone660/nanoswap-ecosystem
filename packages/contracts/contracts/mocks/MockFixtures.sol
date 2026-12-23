// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/interfaces/IERC3156FlashBorrower.sol";

contract MockERC20 is ERC20 {
    uint8 private immutable _mockDecimals;
    constructor(string memory n, string memory s, uint8 d) ERC20(n, s) {
        _mockDecimals = d;
        _mint(msg.sender, 1e30);
    }
    function decimals() public view override returns (uint8) { return _mockDecimals; }
    function mint(address to, uint256 amount) external { _mint(to, amount); }
}

contract MockFeeSink {
    uint256 public totalNotified;
    function notifyFee(address, uint256 amount) external { totalNotified += amount; }
    receive() external payable {}
}

contract MockFlashBorrower is IERC3156FlashBorrower {
    function onFlashLoan(address, address token, uint256 amount, uint256 fee, bytes calldata) external returns (bytes32) {
        IERC20(token).approve(msg.sender, amount + fee);
        return keccak256("ERC3156FlashBorrower.onFlashLoan");
    }
}

contract MockPriceFeed {
    uint8 public immutable decimals;
    int256 public answer;
    constructor(uint8 d, int256 a) { decimals = d; answer = a; }
    function setAnswer(int256 a) external { answer = a; }
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, block.timestamp, block.timestamp, 1);
    }
}

contract MockWBNB is ERC20 {
    constructor() ERC20("Wrapped BNB Mock", "WBNB-M") {}
    function deposit() external payable { _mint(msg.sender, msg.value); }
    function withdraw(uint256 amount) external {
        _burn(msg.sender, amount);
        (bool ok,) = payable(msg.sender).call{value: amount}("");
        require(ok, "NATIVE_WITHDRAW");
    }
    function mint(address to, uint256 amount) external { _mint(to, amount); }
    receive() external payable { _mint(msg.sender, msg.value); }
}

contract MockV2Router {
    using SafeERC20 for IERC20;
    mapping(address => uint256) public balanceOf;

    function getAmountsOut(uint256 amountIn, address[] calldata path) external pure returns (uint256[] memory amounts) {
        require(path.length >= 2, "PATH");
        amounts = new uint256[](path.length);
        amounts[0] = amountIn;
        for (uint256 i = 1; i < path.length; ++i) amounts[i] = amounts[i - 1];
    }

    function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256 deadline) external returns (uint256[] memory amounts) {
        require(block.timestamp <= deadline && path.length >= 2, "SWAP_ARGS");
        uint256 amountOut = amountIn;
        require(amountOut >= amountOutMin, "SLIPPAGE");
        IERC20(path[0]).safeTransferFrom(msg.sender, address(this), amountIn);
        IERC20(path[path.length - 1]).safeTransfer(to, amountOut);
        amounts = new uint256[](path.length);
        amounts[0] = amountIn;
        for (uint256 i = 1; i < path.length; ++i) amounts[i] = amountOut;
    }

    function addLiquidity(address tokenA, address tokenB, uint256 amountADesired, uint256 amountBDesired, uint256 amountAMin, uint256 amountBMin, address to, uint256 deadline) external returns (uint256 amountA, uint256 amountB, uint256 liquidity) {
        require(block.timestamp <= deadline && amountADesired >= amountAMin && amountBDesired >= amountBMin, "LIQUIDITY_ARGS");
        IERC20(tokenA).safeTransferFrom(msg.sender, address(this), amountADesired);
        IERC20(tokenB).safeTransferFrom(msg.sender, address(this), amountBDesired);
        amountA = amountADesired;
        amountB = amountBDesired;
        liquidity = amountA < amountB ? amountA : amountB;
        require(liquidity > 0, "ZERO_LP");
        balanceOf[to] += liquidity;
    }
}
