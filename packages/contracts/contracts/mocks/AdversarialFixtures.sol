// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract AdversarialChainlinkFeed {
    uint8 public immutable decimals;
    uint80 public roundId;
    int256 public answer;
    uint256 public updatedAt;
    uint80 public answeredInRound;
    constructor(uint8 d, int256 a) { decimals = d; setRound(1, a, block.timestamp, 1); }
    function setRound(uint80 r, int256 a, uint256 updated, uint80 answered) public {
        roundId = r; answer = a; updatedAt = updated; answeredInRound = answered;
    }
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (roundId, answer, updatedAt, updatedAt, answeredInRound);
    }
}

interface IReentrantVault {
    function rebalanceSwap(address router, address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut, uint256 deadline) external returns (uint256);
}
contract ReentrantMockRouter {
    address public vault;
    bool public reentryAttempted;
    bool public reentryBlocked;
    function setVault(address v) external { vault = v; }
    function getAmountsOut(uint256 amount, address[] calldata path) external pure returns (uint256[] memory q) {
        require(path.length == 2, "PATH"); q = new uint256[](2); q[0] = amount; q[1] = amount;
    }
    function swapExactTokensForTokens(uint256 amount, uint256, address[] calldata path, address, uint256 deadline) external returns (uint256[] memory q) {
        reentryAttempted = true;
        (bool ok,) = vault.call(abi.encodeCall(IReentrantVault.rebalanceSwap, (address(this), path[0], path[1], amount, 0, deadline)));
        reentryBlocked = !ok;
        q = new uint256[](2); q[0] = amount; q[1] = amount;
    }
}

interface ITestFeeNotifierSink { function notifyFee(address asset,uint256 amount) external; }
contract MockFeeNotifier { function notify(address treasury,address asset,uint256 amount) external { ITestFeeNotifierSink(treasury).notifyFee(asset,amount); } }
