// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "../launchpad/NanoLaunchpad.sol";

/// @dev Test-only harness for exercising launch indices without deploying 500 promo tokens.
contract MockNanoLaunchpad is NanoLaunchpad {
    constructor(address sink,address feed,address[3] memory venues) NanoLaunchpad(sink,feed,venues) {}

    function setTotalCreatedForTest(uint256 value) external onlyOwner {
        totalCreated = value;
    }

    function setPromoLaunchesUsedForTest(uint256 value) external onlyOwner {
        promoLaunchesUsed = value;
    }
}
