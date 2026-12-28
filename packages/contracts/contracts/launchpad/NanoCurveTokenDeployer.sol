// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./NanoBondingCurve.sol";

/// @notice Keeps NanoCurveToken creation code out of NanoLaunchpad runtime bytecode.
contract NanoCurveTokenDeployer {
    event TokenDeployed(address indexed token, address indexed creator, address indexed curve);

    function deploy(
        string calldata name_,
        string calldata symbol_,
        uint256 supply,
        address creator,
        address curve,
        address treasury,
        uint16 buyTaxBps,
        uint16 sellTaxBps,
        uint16 maxWalletBps,
        address[3] calldata venueExempt
    ) external returns (address token) {
        token = address(new NanoCurveToken(
            name_,
            symbol_,
            supply,
            creator,
            curve,
            treasury,
            buyTaxBps,
            sellTaxBps,
            maxWalletBps,
            venueExempt
        ));
        emit TokenDeployed(token, creator, curve);
    }
}
