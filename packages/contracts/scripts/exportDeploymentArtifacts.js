const fs = require("fs");
const path = require("path");

const PROVIDERS = [
  { slug: "1inch", category: "dex-aggregator", name: "1inch", docs: "https://portal.1inch.dev/documentation/", apiKeyEnv: "ONEINCH_API_KEY", endpoints: { quote: "SET_1INCH_QUOTE_ENDPOINT", swap: "SET_1INCH_SWAP_ENDPOINT" } },
  { slug: "paraswap", category: "dex-aggregator", name: "ParaSwap", docs: "https://developers.paraswap.network/", apiKeyEnv: "PARASWAP_API_KEY", endpoints: { price: "SET_PARASWAP_PRICE_ENDPOINT", transaction: "SET_PARASWAP_TRANSACTION_ENDPOINT" } },
  { slug: "kyberswap", category: "dex-aggregator", name: "KyberSwap", docs: "https://docs.kyberswap.com/", apiKeyEnv: "KYBERSWAP_API_KEY", endpoints: { route: "SET_KYBERSWAP_ROUTE_ENDPOINT", build: "SET_KYBERSWAP_BUILD_ENDPOINT" } },
  { slug: "okx-dex", category: "dex-aggregator", name: "OKX DEX", docs: "https://web3.okx.com/build/dev-docs/dex-api/dex-introduction", apiKeyEnv: "OKX_DEX_API_KEY", endpoints: { quote: "SET_OKX_QUOTE_ENDPOINT", swap: "SET_OKX_SWAP_ENDPOINT" } },
  { slug: "dexscreener", category: "market-scanner", name: "DexScreener", docs: "https://docs.dexscreener.com/api/reference", apiKeyEnv: null, endpoints: { tokenPairs: "SET_DEXSCREENER_TOKEN_PAIRS_ENDPOINT" } },
  { slug: "ave-ai", category: "market-scanner", name: "Ave.ai", docs: "https://ave.ai/", apiKeyEnv: "AVE_API_KEY", endpoints: { tokenInfo: "SET_AVE_TOKEN_INFO_ENDPOINT" } },
  { slug: "geckoterminal", category: "market-scanner", name: "GeckoTerminal", docs: "https://api.geckoterminal.com/docs/index.html", apiKeyEnv: null, endpoints: { tokenPools: "SET_GECKOTERMINAL_TOKEN_POOLS_ENDPOINT" } },
  { slug: "goplus", category: "token-security", name: "GoPlus", docs: "https://docs.gopluslabs.io/reference/", apiKeyEnv: "GOPLUS_API_CREDENTIALS", endpoints: { tokenSecurity: "SET_GOPLUS_TOKEN_SECURITY_ENDPOINT" } }
];

function walkArtifacts(root, contracts) {
  if (!fs.existsSync(root)) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) walkArtifacts(full, contracts);
    else if (entry.isFile() && entry.name.endsWith(".json") && !entry.name.endsWith(".dbg.json")) {
      try {
        const artifact = JSON.parse(fs.readFileSync(full, "utf8"));
        if (artifact.contractName && Array.isArray(artifact.abi)) contracts[artifact.contractName] = artifact.abi;
      } catch (error) {
        throw new Error("Unable to parse ABI artifact " + full + ": " + error.message);
      }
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
  if (Object.keys(contracts).length === 0) throw new Error("No compiled contract ABIs found under " + artifactRoot);
  const abiBundle = { schemaVersion: 1, chainId, contracts };
  const addressBundle = JSON.stringify(deployment, null, 2) + "\n";
  const abiJson = JSON.stringify(abiBundle, null, 2) + "\n";
  for (const dir of [frontendConfigDir, adminPublicDir, integrationsDir]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(frontendConfigDir, "deployedAddresses.json"), addressBundle);
  fs.writeFileSync(path.join(frontendConfigDir, "abi.json"), abiJson);
  fs.writeFileSync(path.join(adminPublicDir, "deployedAddresses.json"), addressBundle);
  fs.writeFileSync(path.join(adminPublicDir, "abi.json"), abiJson);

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
  for (const provider of PROVIDERS) {
    const template = {
      schemaVersion: 1,
      provider: provider.name,
      category: provider.category,
      chainId,
      network,
      documentationUrl: provider.docs,
      apiBaseUrl: "",
      apiKeyEnvironmentVariable: provider.apiKeyEnv,
      endpoints: provider.endpoints,
      deploymentBindings: bindings,
      implementationStatus: "template-only",
      securityNotes: [
        "Resolve endpoint URLs and authentication requirements from the provider's current official documentation.",
        "Keep API credentials in server-side environment variables; never expose private keys or secret API credentials in browser bundles.",
        "Validate chain ID, token addresses, quote freshness, slippage, and transaction calldata before signing."
      ]
    };
    fs.writeFileSync(path.join(integrationsDir, provider.slug + ".template.json"), JSON.stringify(template, null, 2) + "\n");
  }
  return { chainId, abiContracts: Object.keys(contracts).length, providers: PROVIDERS.length, frontendConfigDir, adminPublicDir, integrationsDir };
}

if (require.main === module) {
  try {
    const result = exportDeploymentArtifacts();
    console.log("DEPLOYMENT_EXPORT_OK", JSON.stringify(result));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}

module.exports = exportDeploymentArtifacts;
