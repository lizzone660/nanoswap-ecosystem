# NanoSwap implementation status and release blockers

Status as of 2026-12-28. The current main branch passes GitHub Actions compilation, EIP-170 size enforcement, the accelerated migration stress suite and the full Hardhat regression suite against deterministic mocks. This is a tested development candidate, **not a production-ready or independently audited protocol**. Do not deploy with real funds until the remaining external-integration and security work below is completed.

## Implemented and locally tested

- Solidity 0.8.20, optimizer 200 and `viaIR: true`.
- NanoDexFactory stablecoin-pair classification: 0 bps for pairs where both assets are owner-whitelisted stablecoins; 10 bps (0.10%) for other pairs.
- NanoDexPair formal ERC-3156 lender interface, 2 bps (0.02%) fee, callback magic-value validation, repayment pull and reentrancy guard. NanoAggregatorRouter adds a 5 bps (0.05%) integrator fee.
- NANO 1% tax on configured PancakeSwap/Biswap pair transfers; owner-managed `excludeFromTax` exemptions. Internal NanoSwap pair, treasury, owner, adapter contracts and optional CEX wallets are exempted by deployment script.
- No token-creation fee. The first 200 launches have 0 bps curve fee and a $1.50 USD-denominated migration fee; launch #201 onward has 25 bps (0.25%) curve fee and a $2.00 migration fee. The first 200 promotional launches are limited to two per creator wallet.
- Oracle-priced initial developer purchase: at least $25 equivalent in BNB for promotional launches #1–#200; at least $10 for standard launches from #201 onward.
- Launchpad emergency pause blocks new token creation; it does not pause existing curve sell/withdrawal operations.
- NanoCurveToken enforces an immutable 80 bps (0.80%) protocol tax on every registered DEX-pair buy/sell, in addition to creator-configurable buy/sell tax capped at 500 bps (5.00%) per side. Tax exemptions can suppress only the creator-tax component; they never suppress the protocol baseline, and registered pairs cannot be tax-exempted. For one or two registered DEXs, all collected trading tax is split 50% to protocol treasury and 50% to creator. With three or more DEXs, the primary pair routes 100% to protocol treasury and secondary pairs route 50/50. The existing fixed 2% max-wallet and max-transaction protections remain active.
- NanoBondingCurve uses virtual-reserve constant-product quotes, fee-aware reserve accounting, `minTokensOut` / `minBnbOut` guards, Chainlink round/freshness validation, and atomic graduation. Each selected migration adapter resolves its router-factory pair, and the curve validates that the pair contains the new token and the adapter's WBNB before registering it on NanoCurveToken. The first selected pair becomes `primaryDexPair`; `activeDexPairCount` tracks the registered venues. Any adapter or validation failure reverts the entire graduation transaction.
- TriDexRouterAdapter supports NanoSwap's custom router and standard Uniswap-V2-compatible routers. Treasury distribution swaps stablecoin into NANO and WBNB, then adds NANO/WBNB liquidity. Graduation routes 60% / 25% / 15% of BNB and token inventory to NanoSwap / PancakeSwap / Biswap. LP recipient is the dead address.
- NanoTreasurySplitter values BNB with NanoDexRouter `getAmountsOut`, enforces a configurable $25-$50 threshold, and distributes 50% to admin, 25% to NanoSwap LP and 25% to external DEX LP (12.5% each).
- NanoCurveToken creation code is isolated in `NanoCurveTokenDeployer` so NanoLaunchpad stays below EIP-170. The deployment script deploys and wires this deployer, creates initial pair addresses, configures NANO tax exemptions/pairs, and exports `packages/frontend/src/config/deployedAddresses.json`.
- GitHub Actions compiles, enforces EIP-170, regenerates the pair init-code hash, runs the migration stress suite and the full Hardhat regression suite, and supports manual BSC testnet/mainnet deployment and BscScan verification.
- Latest verified CI: **93 Hardhat regression tests passing**, **7 migration stress tests passing**, and all 41 deployable artifacts below the 24,576-byte EIP-170 limit. `NanoLaunchpad` runtime bytecode is 16,291 bytes; `NanoBondingCurve` is 8,361 bytes.

## Remaining release blockers

1. **Real-network integration:** run BSC testnet deployment and fork tests against the exact PancakeSwap/Biswap router and factory versions, WBNB/USDT addresses and Chainlink feed. Mock-router success does not prove compatibility with live venues.
2. **Initial liquidity and treasury routes:** create and seed the required NanoSwap NANO/WBNB, WBNB/USDT and NANO/USDT pools. External PancakeSwap/Biswap NANO/WBNB pools and treasury swap routes must have usable liquidity before treasury distribution or graduation can succeed.
3. **External fee/tax behavior:** verify PancakeSwap/Biswap pair detection and NANO 1% tax behavior for buys, sells, LP adds/removals, aggregators, routers, CEX hot wallets and fee-on-transfer routing. Owner configuration is a trust and operational risk.
4. **Security testing:** add fuzz, invariant, property-based and adversarial tests for curve solvency, rounding, oracle failures, fee-on-transfer tokens, adapter callbacks, flash-loan reentrancy, reserve manipulation and atomic rollback. The current regression and stress suites are not exhaustive.
5. **Protocol completeness:** NanoDexRouter remains a limited single-hop router. LP removal/burn, multi-hop swaps, `skim`/`sync`, robust oracle/TWAP, fee-on-transfer route support and complete Uniswap-V2 periphery compatibility are not implemented.
6. **Governance and operations:** move privileged ownership to a multisig/timelock, define pause/unpause authority, rotate keys securely, configure CEX exemptions, monitor Chainlink staleness and treasury distributions, and establish incident procedures.
7. **Deployment validation:** verify all deployed bytecode and constructor arguments on BscScan, validate CREATE2 hash against deployed factory behavior, and confirm exported frontend addresses for each chain/environment.
8. **Independent audit:** commission an independent audit of the exact deployed source, bytecode, router adapters, tax policy and economic assumptions before mainnet use.

## Fee benchmark note

The code implements the fee numbers specified in the product brief. Claims that these rates are cheaper than every DEX or that competitor fees are fixed are not independently established here; DEX fees vary by chain, pool, product, token tax and time.

## Release rule

Treat this as a locally compile-verified and mock-tested development candidate only. Production status requires successful BSC testnet/fork validation, completion of the remaining blockers, and independent audit approval of the exact final deployment.

## V2 and keeper release notes

The repository now includes `NanoDeFiVaultsV2`, `NanoSocialFiV2`, `NanoCommerceB2BV2`, the 15 module tests, a signed two-leg Tri-DEX arbitrage extension to `NanoMMVault`, the frontend embed widget, SocialFi event/webhook relay, BIP-44 keeper generator and internal market-maker runner. The CI workflow validates JavaScript/Python syntax, runs keeper/webhook unit tests, compiles contracts, enforces EIP-170 and runs the accelerated 24-hour simulation.

Production prerequisites remain: configure the correct BSC router/factory, WBNB, stablecoin and oracle addresses; set `NANO_KEEPER_SIGNER_ADDRESS` to the address derived at `m/44'/60'/0'/0/0`; fund ephemeral keeper wallets; configure the SocialFi webhook endpoint and secret; and validate all external venues on BSC testnet. The deployment-address auto-commit step is configured but only runs during a successful manual testnet/mainnet deployment workflow. No live deployment or independent audit is implied by local Hardhat CI success.

The V2 lending module requires reviewed collateral feeds and risk parameters; OTC escrow currently has no third-party dispute/arbitration path; the social-launch module emits a bridge-registration event and relies on the configured off-chain webhook for external launch propagation; white-label purchases record licenses but customer-specific DEX infrastructure provisioning remains an operational deployment task. These are explicit integration/operational limitations, not audited production guarantees.
