// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "../tokens/NanoToken.sol";

/// @dev Test-only state seeding; production NanoToken exposes neither control.
contract NanoTokenBurnHarness is NanoToken {
    constructor(address treasury_) NanoToken(treasury_, 0) {}
    function seedDexTransferCount(uint256 value) external onlyOwner { txCount = value; }
    function seedBurnReserve(address account, uint256 amount) external onlyOwner { _burn(account, amount); }
}
