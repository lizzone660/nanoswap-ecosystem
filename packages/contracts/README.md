# Contracts workspace

Target compiler: Solidity `^0.8.20`; tooling: Hardhat.

Planned modules: NanoToken, NanoTreasurySplitter, NanoDexFactory/Pair, NanoLaunchpad/BondingCurve and NanoAggregatorRouter.

This is an architecture scaffold, not an audited implementation. Upstream Uniswap V2 uses Solidity 0.5.16; a 0.8.x port is a new implementation and must recompute the pair creation-code hash from the exact compiled artifact and settings.
