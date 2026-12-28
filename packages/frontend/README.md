# Frontend workspace

Planned stack: React, TypeScript, Tailwind CSS, Wagmi and Viem. Deployment configuration must be generated from verified deployment artifacts. Never commit private keys or RPC credentials.

## Embeddable V2 widget

Import `mountNanoSwapEmbed` from `src/nanoswap-embed.js` and pass an ethers v6 namespace plus the generated deployment config. The widget requires an injected EVM wallet, checks the configured chain, approves the V2 Commerce contract and calls its allowlisted `widgetSwap` route. `mountLaunchpadDexSelection` exposes the 1/2/3 venue bitmask for `createTokenWithDexSelection`.
