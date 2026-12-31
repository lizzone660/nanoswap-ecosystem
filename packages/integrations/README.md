# NanoSwap integration templates

The post-deployment exporter writes ABI bundles and provider configuration templates here.

Generated files:
- `1inch.template.json`, `paraswap.template.json`, `kyberswap.template.json`, `okx-dex.template.json`
- `dexscreener.template.json`, `ave-ai.template.json`, `geckoterminal.template.json`, `goplus.template.json`

These are configuration scaffolds, not live integrations. Resolve each provider's current endpoint, authentication, rate-limit and transaction-building requirements from its official documentation before enabling it. API credentials must remain server-side; never put deployer keys, wallet private keys, or API secrets in frontend code.
