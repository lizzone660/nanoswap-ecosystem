# NanoSwap implementation status and release blockers

The Solidity files in this commit are an **unverified development baseline**, not a production-ready protocol. They have not been compiled, unit-tested, fuzzed, formally verified, audited, or deployed. Do not deploy to BSC mainnet or use real funds.

## Implemented baseline surfaces
- Hardhat configuration targets Solidity 0.8.20, optimizer 200, BSC testnet (97) and mainnet (56).
- Basic factory/pair/router architecture, 0.125% pair fee calculation, and a flash-loan callback/repayment path.
- NANO token with owner-managed external-pair tax configuration and exemptions.
- Treasury distribution adapter interface and configurable USDT threshold.
- Launchpad promo counters, token/curve deployment, curve inventory seeding, and a creator buy.
- Aggregator wrapper for owner-approved external routers.
- Pair creation-code hash script.

## Mandatory blockers before production
1. **Compile and test:** run npm install and npx hardhat compile, then add unit, integration, invariant, fuzz and fork tests. No successful compile/test result is claimed by this commit.
2. **Treasury is incomplete:** current splitter only accepts a USDT distribution call. It does not value BNB against USD, does not split native BNB, and delegates conversion/liquidity to adapters that are not implemented or deployed. Adapter addresses and trust assumptions need an audited design.
3. **Tri-DEX migration is not implemented:** launchpad currently marks a curve graduated when the reserve target is reached. It does not deduct the migration fee, create pools on three DEXs, distribute 60/25/15 liquidity, or burn LP tokens.
4. **Bonding curve economics need redesign:** the current linear placeholder quote and sell formula are not a mathematically matched invariant and must not be used with value. Buy/sell pricing, reserve solvency, fee accounting, tax semantics and graduation must be specified and proven.
5. **Custom token parameters are not enforced:** buy/sell tax and max-wallet values are stored on NanoCurveToken but no transfer restrictions/tax logic currently applies.
6. **Flash-loan standard compliance:** formally implement the ERC-3156 lender interface and test callback magic value, allowance repayment, fee rounding, unsupported assets, reentrancy and failure atomicity.
7. **Pair/router completeness:** the current router supports single-hop swaps and liquidity adds only; it is not a complete Uniswap V2 periphery port. Add LP burn/remove-liquidity, multi-hop routes, reserve sync/skim, oracle/TWAP and fee-on-transfer handling.
8. **Tax and DEX integration:** validate external pair addresses, tax-on-buy/sell behavior, router compatibility and exemption policy against real PancakeSwap/Biswap deployments. Owner-managed pair configuration is a trust and operational risk.
9. **Init hash:** run npm run hash after successful compilation and commit the generated NanoDexLibrary.sol hash. The checked-in bytes32(0) is intentionally a placeholder and CREATE2 pair prediction is invalid until replaced.
10. **Security controls:** add pausing/emergency controls, timelocks/multisig ownership, bounded approvals, oracle freshness checks, slippage/deadline protection, withdrawal safeguards and independent audit.

## Release rule
Only label this protocol production-ready after all blockers are closed, tests pass in CI, testnet deployment/fork validation succeeds, and an independent audit has reviewed the exact final bytecode and configuration.