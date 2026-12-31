// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev Test double for treasury auto-seed accounting; it models the canonical curve's public getters.
contract MockNanoSeedController {
    bool public graduated;
    uint256 public reserveWei;
    uint256 public targetBnbWei = 100 ether;
    uint256 public constant FEE_BPS = 100;
    uint256 public seedCount;
    uint256 public totalSeedBnb;
    address public lastRecipient;
    uint256 public lastMinNanoOut;

    function setGraduated(bool value) external { graduated = value; }

    function quoteBuy(uint256 bnbAmount) external pure returns (uint256) { return bnbAmount * 1_000; }

    function buyFor(address recipient,uint256 minNanoOut) external payable returns (uint256) {
        require(!graduated && recipient != address(0) && msg.value > 0,"SEED_CLOSED");
        uint256 netBnb = msg.value * (10_000 - FEE_BPS) / 10_000;
        uint256 nanoOut = netBnb * 1_000;
        require(nanoOut >= minNanoOut,"SEED_SLIPPAGE");
        lastMinNanoOut = minNanoOut;
        seedCount += 1;
        totalSeedBnb += msg.value;
        lastRecipient = recipient;
        reserveWei += netBnb;
        return nanoOut;
    }
}
