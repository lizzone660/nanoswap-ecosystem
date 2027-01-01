const fs = require("fs");
const path = require("path");

const DEX_ADAPTERS = [
  { slug: "1inch", name: "1inch", docs: "https://portal.1inch.dev/documentation/", apiBaseUrl: "https://api.1inch.dev/swap/v6.0/56", apiKeyEnv: "ONEINCH_API_KEY", endpoints: { quote: "/quote", swap: "/swap" } },
  { slug: "paraswap", name: "ParaSwap", docs: "https://developers.paraswap.network/", apiBaseUrl: "https://api.paraswap.io", apiKeyEnv: "PARASWAP_API_KEY", endpoints: { price: "/prices", transaction: "/transactions/56" } },
  { slug: "kyberswap", name: "KyberSwap", docs: "https://docs.kyberswap.com/", apiBaseUrl: "https://aggregator-api.kyberswap.com/bsc/api/v1", apiKeyEnv: "KYBERSWAP_API_KEY", endpoints: { route: "/routes", build: "/route/build" } },
  { slug: "okx-dex", name: "OKX DEX", docs: "https://web3.okx.com/build/dev-docs/dex-api/dex-introduction", apiBaseUrl: "https://web3.okx.com/api/v5/dex/aggregator", apiKeyEnv: "OKX_DEX_API_KEY", endpoints: { quote: "/quote", swap: "/swap" } }
];
const OFFCHAIN_SERVICES = [
  { slug: "dexscreener", name: "DexScreener", category: "market-indexer", docs: "https://docs.dexscreener.com/api/reference", apiBaseUrl: "https://api.dexscreener.com", apiKeyEnv: null, endpoints: { tokenPairs: "/token-pairs/v1/bsc/{tokenAddress}", latestTokenProfiles: "/token-profiles/latest/v1" } },
  { slug: "ave-ai", name: "Ave.ai", category: "market-indexer", docs: "https://ave.ai/", apiBaseUrl: "https://api.ave.ai", apiKeyEnv: "AVE_API_KEY", endpoints: { tokenInfo: "provider-documented-token-info-route" } },
  { slug: "geckoterminal", name: "GeckoTerminal", category: "market-indexer", docs: "https://api.geckoterminal.com/docs/index.html", apiBaseUrl: "https://api.geckoterminal.com/api/v2", apiKeyEnv: null, endpoints: { tokenPools: "/networks/bsc/tokens/{tokenAddress}/pools", pools: "/networks/bsc/pools" } },
  { slug: "goplus", name: "GoPlus", category: "token-security", docs: "https://docs.gopluslabs.io/reference/", apiBaseUrl: "https://api.gopluslabs.io/api/v1", apiKeyEnv: "GOPLUS_API_CREDENTIALS", endpoints: { tokenSecurity: "/token_security/56" } }
];

function walkArtifacts(root, contracts) {
  if (!fs.existsSync(root)) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) walkArtifacts(full, contracts);
    else if (entry.isFile() && entry.name.endsWith(".json") && !entry.name.endsWith(".dbg.json")) {
      const artifact = JSON.parse(fs.readFileSync(full, "utf8"));
      if (artifact.contractName && Array.isArray(artifact.abi)) contracts[artifact.contractName] = artifact.abi;
    }
  }
}

function exportDeploymentArtifacts(options = {}) {
  const scriptDir = __dirname;
  const manifestPath = options.manifestPath || path.resolve(scriptDir, "../deployments/unified-deployment-manifest.json");
  const artifactRoot = options.artifactRoot || path.resolve(scriptDir, "../artifacts/contracts");
  const frontendConfigDir = options.frontendConfigDir || path.resolve(scriptDir, "../../frontend/src/config");
  const adminPublicDir = options.adminPublicDir || path.resolve(scriptDir, "../../../apps/admin-dashboard/public");
  const integrationsDir = options.integrationsDir || path.resolve(scriptDir, "../../integrations");
  if (!fs.existsSync(manifestPath)) throw new Error("Deployment manifest missing: " + manifestPath);
  const deployment = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const chainId = Number(deployment.chainId);
  if (![56, 97, 31337].includes(chainId)) throw new Error("Unsupported deployment chainId: " + deployment.chainId);

  const contracts = {};
  walkArtifacts(artifactRoot, contracts);
  if (!Object.keys(contracts).length) throw new Error("No compiled contract ABIs found under " + artifactRoot);
  const abiBundle = { schemaVersion: 1, chainId, contracts };
  const addressBundle = JSON.stringify(deployment, null, 2) + "\n";
  const abiJson = JSON.stringify(abiBundle, null, 2) + "\n";
  for (const dir of [frontendConfigDir, adminPublicDir, integrationsDir]) fs.mkdirSync(dir, { recursive: true });
  for (const dir of [frontendConfigDir, adminPublicDir]) {
    fs.writeFileSync(path.join(dir, "deployedAddresses.json"), addressBundle);
    fs.writeFileSync(path.join(dir, "abi.json"), abiJson);
  }

  const external = deployment.external || {};
  const bindings = {
    chainId,
    nanoToken: deployment.nano || null,
    nanoLaunchpad: deployment.launchpad || null,
    migrationController: deployment.migrationController || null,
    treasury: deployment.treasury || null,
    nanoSwapRouter: deployment.nanoRouter || null,
    aggregatorRouter: deployment.aggregator || null,
    pancakeSwapRouter: deployment.routers && deployment.routers.pancakeswap || null,
    biswapRouter: deployment.routers && deployment.routers.biswap || null,
    wbnb: external.wbnb || null,
    usdt: external.usdt || null,
    usdc: external.usdc || null
  };
  const network = chainId === 56 ? "bsc-mainnet" : chainId === 97 ? "bsc-testnet" : "hardhat-local";
  const adapterRegistry = {
    schemaVersion: 1, chainId, network, kind: "on-chain-dex-adapter-configurations",
    note: "These entries describe aggregator APIs and adapter integration slots. Router/adapter contract addresses are populated only from the deployment manifest; no third-party address is guessed.",
    deploymentBindings: bindings,
    providers: DEX_ADAPTERS.map(provider => ({
      ...provider,
      adapterAddress: (deployment.adapters && deployment.adapters[provider.slug]) || null,
      routerAddress: (external.aggregatorRouters && external.aggregatorRouters[provider.slug]) || null,
      credentialsServerSideOnly: true,
      status: "configuration-ready-provider-endpoint; adapter-address-must-be-configured"
    }))
  };
  const listingRegistry = {
    schemaVersion: 1, chainId, network, kind: "off-chain-market-indexer-and-token-security-apis",
    deploymentBindings: bindings,
    providers: OFFCHAIN_SERVICES.map(provider => ({ ...provider, credentialsServerSideOnly: true, status: provider.slug === "ave-ai" ? "provider-route-requires-validation" : "api-endpoint-configured" }))
  };
  fs.writeFileSync(path.join(integrationsDir, "global-aggregator-registry.json"), JSON.stringify(adapterRegistry, null, 2) + "\n");
  fs.writeFileSync(path.join(integrationsDir, "global-listing-registry.json"), JSON.stringify(listingRegistry, null, 2) + "\n");
  for (const provider of [...DEX_ADAPTERS, ...OFFCHAIN_SERVICES]) {
    const record = { schemaVersion: 1, provider: provider.name, chainId, network, category: DEX_ADAPTERS.includes(provider) ? "on-chain-dex-adapter-config" : provider.category, documentationUrl: provider.docs, apiBaseUrl: provider.apiBaseUrl, apiKeyEnvironmentVariable: provider.apiKeyEnv, endpoints: provider.endpoints, deploymentBindings: bindings, credentialsServerSideOnly: true };
    fs.writeFileSync(path.join(integrationsDir, provider.slug + ".template.json"), JSON.stringify(record, null, 2) + "\n");
  }
  return { chainId, abiContracts: Object.keys(contracts).length, dexAdapters: DEX_ADAPTERS.length, offchainServices: OFFCHAIN_SERVICES.length, frontendConfigDir, adminPublicDir, integrationsDir };
}

if (require.main === module) {
  try { console.log("DEPLOYMENT_EXPORT_OK", JSON.stringify(exportDeploymentArtifacts())); }
  catch (error) { console.error(error); process.exitCode = 1; }
}
module.exports = exportDeploymentArtifacts;
