# NanoSwap ($NANO) Ecosystem

Monorepo for the NanoSwap BNB Smart Chain ecosystem.

## Workspace layout

- `packages/contracts/` — Hardhat, Solidity contracts, tests, deployment scripts and vendored-source notices.
- `packages/frontend/` — React, TypeScript, Tailwind, Wagmi and Viem application.
- `packages/bots/` — Python monitoring and test automation; no production trading enabled by default.
- `.github/workflows/` — CI and manually gated BSC deployment/verification.

## Security status

**Research/scaffold only. Not audited and not production-ready.** No mainnet deployment or live trading should occur until contracts, tokenomics, fee accounting, external DEX integrations, access controls and migration flows have been independently reviewed and tested.

## Important design constraints

- Solidity 0.8.20+ is not bytecode-compatible with upstream Uniswap V2's Solidity 0.5.16 contracts. Any port is a new implementation; recompute the pair creation-code hash from exact compiler settings and artifacts.
- Treasury conversion requires explicit price-oracle, slippage, deadline and liquidity checks. USD thresholds cannot safely be inferred from a hard-coded BNB price.
- ERC-3156 requires callback validation and repayment checks.
- Transfer-tax ERC-20 behavior can break router/pair assumptions and needs buy, sell, transfer and exemption tests.
- Atomic tri-DEX migration can revert if any destination DEX is unavailable or underfunded; staged migration may be safer.

## Licensing

Retain upstream notices and license texts. Review compatibility before combining or redistributing code.

## Cross-repository frontend dependency baseline

The NanoSwap website aligns `esbuild` to `^0.28.0` for compatibility with Vite 8.4.x. Frontend trading-panel and on-chain chart work must be independently verified before any production GO decision.

The integrated CI workflow checks out the website at `NanoSwap-website`; `NANOSWAP_WEBSITE_DIR` must resolve to that exact checkout path. Website wallet activity, created tokens, order state, watchlists and slippage preferences are isolated by chain ID and lower-cased wallet address.

The coordinated website validation baseline is `lizzone660/NanoSwap-website-` main at `6b844da1ad64305ea262dd6c0dd1f2065b3b7ed7`; its wallet-scoped persistence and homepage build are covered by the website production workflow.

Final website source verified by NanoSwap web production workflow run #70 at commit `9de2686046106db582822dc8ef03f584143c8a69` (locked install, TypeScript, and Vite production build all passed).
