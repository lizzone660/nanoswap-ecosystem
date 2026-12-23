# Upstream architecture review

This file records inspected references. It does **not** claim that upstream source files have been vendored or ported.

## Uniswap V2 core

- Repository: https://github.com/Uniswap/v2-core
- Inspected contracts: `UniswapV2Factory.sol`, `UniswapV2Pair.sol`, `IUniswapV2Pair.sol`.
- Architectural patterns: sorted token addresses, CREATE2 pair deployment with salt `keccak256(token0, token1)`, pair registry in the factory, reserve accounting, cumulative price tracking, invariant enforcement, LP mint/burn, and fee-on liquidity accounting.
- Upstream pair source declares exact compiler `0.5.16`. A Solidity 0.8.20 implementation must be a deliberate port; arithmetic overflow semantics, timestamp wraparound, safe token transfers, and callback/reentrancy behavior need explicit treatment.

## Uniswap V2 periphery

- Repository: https://github.com/Uniswap/v2-periphery
- Inspected `UniswapV2Router02.sol` directory and `UniswapV2Library.sol`.
- Architectural patterns: reserve-based quote/amount calculations, deterministic `pairFor` CREATE2 derivation, multi-hop routing, and router liquidity/swap methods.
- `INIT_CODE_HASH` is the keccak256 hash of the exact pair creation bytecode. It must be generated from the final NanoDexPair artifact and compiler settings, not copied from upstream.

## Bonding-curve references

- https://github.com/kradkov14/launchpad-contracts — README describes a factory/proxy-style token launchpad, exponential price discovery, and automatic migration to a Uniswap V2-style AMM. README reports MIT licensing; verify the actual LICENSE file and source before copying.
- User-supplied reference `HarrierOnChain/Gnad.fun-SmartContract` could not be confirmed under that exact owner/path in indexed results. A similarly named repository indexed as `haredoggy/gnad.fun-smartcontract` describes Creator/Trader/GNad/BondingCurveFactory/BondingCurve/Token/DEX/FeeVault components. Treat this as an unverified identity match; do not vendor it until the user confirms the intended URL.

## Licensing and porting policy

- Preserve each upstream LICENSE and copyright notices when vendoring source.
- Do not combine code until the exact upstream licenses are fetched and reviewed for compatibility with the target repository's intended distribution.
- Do not claim that a mechanical pragma change is a safe Solidity port. Require compilation, differential tests, fuzzing/invariant tests, and a bytecode-derived pair hash.

## Current status

Architecture review recorded. No upstream Solidity source has yet been copied into this repository; no production contract is represented as complete.
