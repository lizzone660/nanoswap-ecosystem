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

    function setGraduated(bool value) external { graduated = value; }

    function buyFor(address recipient,uint256) external payable returns (uint256) {
        require(!graduated && recipient != address(0) && msg.value > 0,"SEED_CLOSED");
        seedCount += 1;
        totalSeedBnb += msg.value;
        lastRecipient = recipient;
        reserveWei += msg.value * (10_000 - FEE_BPS) / 10_000;
        return 1;
    }
}
