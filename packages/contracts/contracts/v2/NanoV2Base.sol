// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

abstract contract NanoV2Base is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    uint256 public constant BPS = 10_000;
    IERC20 public immutable stablecoin;
    address public treasury;
    uint256 public immutable usdUnit;
    mapping(address => bool) public approvedRouters;
    mapping(address => bool) public reporters;
    event TreasuryUpdated(address indexed treasury);
    event RouterApproval(address indexed router, bool approved);
    event ReporterApproval(address indexed reporter, bool approved);

    constructor(address treasury_, address stablecoin_, uint8 stableDecimals_) Ownable(msg.sender) {
        require(treasury_ != address(0) && stablecoin_.code.length > 0 && stableDecimals_ <= 18, "BASE_ARGS");
        treasury = treasury_;
        stablecoin = IERC20(stablecoin_);
        usdUnit = 10 ** stableDecimals_;
    }
    function setTreasury(address next) external onlyOwner {
        require(next != address(0), "TREASURY");
        treasury = next;
        emit TreasuryUpdated(next);
    }
    function setRouter(address router, bool allowed) external onlyOwner {
        require(router.code.length > 0, "ROUTER");
        approvedRouters[router] = allowed;
        emit RouterApproval(router, allowed);
    }
    function setReporter(address reporter, bool allowed) external onlyOwner {
        require(reporter != address(0), "REPORTER");
        reporters[reporter] = allowed;
        emit ReporterApproval(reporter, allowed);
    }
    function _usd(uint256 amount18) internal view returns (uint256) {
        return amount18 * usdUnit / 1e18;
    }
    function _collectUsd(address payer, uint256 amount18, address recipient) internal {
        uint256 amount = _usd(amount18);
        require(amount > 0, "USD_AMOUNT");
        stablecoin.safeTransferFrom(payer, recipient, amount);
    }
    function _sendFee(address token, uint256 amount) internal {
        if (amount > 0) IERC20(token).safeTransfer(treasury, amount);
    }
}
