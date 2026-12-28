# Contracts workspace

Target compiler: Solidity `^0.8.20`; tooling: Hardhat.

Planned modules: NanoToken, NanoTreasurySplitter, NanoDexFactory/Pair, NanoLaunchpad/BondingCurve and NanoAggregatorRouter.

This is an architecture scaffold, not an audited implementation. Upstream Uniswap V2 uses Solidity 0.5.16; a 0.8.x port is a new implementation and must recompute the pair creation-code hash from the exact compiled artifact and settings.

## NanoSwap V2 modules

The V2 workspace contains three deployable contracts, all inheriting the shared `NanoV2Base` treasury/router/reporter controls:

- `NanoDeFiVaultsV2`: 50/50 MEV bid rebate; EIP-712 gasless swaps (0.25% relayer fee); LP reward compounding (3% fee); oracle-backed lending (40% LTV, 1% origination, 10% APR, 65% liquidation threshold, 5% bonus); covered calls (0.50% fee).
- `NanoSocialFiV2`: $2 social-launch registration/bridge event; $5 tournament entry with 10% protocol fee; signal rooms with 15% subscription fee; bilateral OTC escrow with 0.50% fees on both legs; payroll streams with 0.25% fee.
- `NanoCommerceB2BV2`: embeddable widget routing (0.05%); fiat affiliate payouts (0.50%-1.50%); merchant auto-swap (0.50%); $2 non-transferable reputation SBT; white-label DEX license ($200-$1,000).

All protocol fees route to the configured treasury. The contracts assume a stablecoin with the configured decimals; collateral lending additionally requires fresh, correctly scaled price feeds. Router allowlists must be configured before swap modules are used.

`NanoMMVault` also supports master-signed EIP-712 two-leg Tri-DEX arbitrage. The internal keeper bot compares NanoSwap, PancakeSwap and Biswap round-trip quotes and defaults to dry-run. Before launch it selects CurveBoosterMode; the migration controller routes 30% of the 1% curve fee to NanoMMVault and accrues 70% for the developer. Once `tradingLaunched()` is true, the bot switches to Tri-DEX execution.

The accelerated 1,440-minute test batches 150 real NANO DEX transfers every three simulated minutes to produce 480 actual 500,000-NANO burn events (240M total), while tracking the specified token/event load counters and 50/12.5/12.5/12.5/12.5 fee-allocation invariant.
