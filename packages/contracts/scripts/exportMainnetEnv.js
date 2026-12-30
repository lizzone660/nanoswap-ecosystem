import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { ethers } = require("hardhat");

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const inputArg = process.argv.find((arg) => arg.startsWith("--input="));
const inputPath = path.resolve(repoRoot, inputArg ? inputArg.slice(8) : "packages/contracts/deployments/unified-deployment-manifest.json");
const exportRoot = path.resolve(repoRoot, "exports/mainnet");
const ZERO = ethers.ZeroAddress;
const fail = (message) => { console.error("Mainnet environment export failed: " + message); process.exit(1); };
const mustAddress = (label, value) => {
  if (typeof value !== "string" || !value.trim()) fail(`${label} is missing`);
  let address;
  try { address = ethers.getAddress(value.trim()); } catch { fail(`${label} is not a valid checksummed EVM address: ${value}`); }
  if (address === ZERO) fail(`${label} is the zero address`);
  return address;
};
const at = (object, dotted) => dotted.split(".").reduce((v, key) => v?.[key], object);
if (!fs.existsSync(inputPath)) fail("deployment output not found: " + inputPath);
let deployment;
try { deployment = JSON.parse(fs.readFileSync(inputPath, "utf8")); } catch (error) { fail("invalid deployment JSON: " + error.message); }
if (Number(deployment.chainId) !== 56) fail(`expected BSC Mainnet chainId 56, received ${deployment.chainId}`);
if (deployment.localMocks === true) fail("deployment manifest is marked as localMocks=true");

const mandatory = {
  NanoToken: "nano",
  NanoTreasurySplitter: "treasury",
  NanoMigrationController: "migrationController",
  NanoSwapFactory: "factory",
  NanoSwapRouter: "nanoRouter",
  NanoAggregator: "aggregator",
  NanoLaunchpad: "launchpad",
  NanoMMVault: "ecosystem.mmVault",
  NanoDeFiVaultsV2: "v2.defiVaults",
  NanoSocialFiV2: "v2.socialFi",
  NanoCommerceB2BV2: "v2.commerceB2B",
  NanoV3SingletonPool: "v3.singletonPool",
  NanoV3DerivativesAndIntents: "v3.derivativesAndIntents",
  NanoV3YieldAndSocialEngine: "v3.yieldAndSocialEngine",
  NanoV3YieldAdapter: "v3.yieldAdapter",
  NanoTokenLiquidityExecutor: "tokenLiquidityExecutor",
  NanoCurveTokenDeployer: "tokenDeployer",
  NanoBotRouter: "ecosystem.botRouter",
  NanoCreatorSuite: "ecosystem.creatorSuite",
  NanoLens: "ecosystem.lens",
  NanoSmartOrders: "ecosystem.smartOrders",
  NanoArenaStaking: "ecosystem.arenaStaking",
  NanoRebateAndAsiaHub: "ecosystem.rebateAndAsiaHub",
  NanoMarketReserveVault: "marketReserveVault",
  NanoSwapAdapter: "adapters.nano",
  PancakeSwapAdapter: "adapters.pancakeswap",
  BiswapAdapter: "adapters.biswap",
  WBNB: "external.wbnb",
  USDT: "external.usdt",
  USDC: "external.usdc",
  PancakeSwapV2Router: "routers.pancakeswap",
  BiswapRouter: "routers.biswap",
  ChainlinkBnbUsdFeed: "external.priceFeed"
};
const addresses = {};
for (const [label, field] of Object.entries(mandatory)) addresses[label] = mustAddress(label, at(deployment, field));
const expectedExternal = {
  WBNB: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",
  USDT: "0x55d398326f99059fF775485246999027B3197955",
  USDC: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d",
  PancakeSwapV2Router: "0x10ED43C718714eb63d5aA57B78B54704E256024E",
  BiswapRouter: "0x3a6d8cA21D1CF76F653A67577FA0D27453350dD8",
  ChainlinkBnbUsdFeed: "0x0567F2323251f0Aab15c8dFb1967E4e8A7D42aeE"
};
for (const [label, expected] of Object.entries(expectedExternal)) {
  if (addresses[label].toLowerCase() !== expected.toLowerCase()) fail(`${label} mismatch: expected ${expected}, received ${addresses[label]}`);
}
if (!Array.isArray(deployment.deploymentInventory) || deployment.deploymentInventory.length === 0) fail("deploymentInventory is missing or empty");
const inventory = new Map();
for (const item of deployment.deploymentInventory) {
  const address = mustAddress(`deploymentInventory.${item?.name || "unnamed"}`, item?.address);
  const key = address.toLowerCase();
  if (inventory.has(key)) fail(`duplicate runtime address in deploymentInventory: ${address}`);
  inventory.set(key, { name: item.name || "unnamed", address });
}
for (const [label, field] of Object.entries(mandatory)) {
  const address = addresses[label];
  if (label.startsWith("Nano") && !inventory.has(address.toLowerCase())) fail(`${label} (${address}) is absent from deploymentInventory`);
}
const pairNames = ["nanoWbnb", "nanoUsdt", "wbnbUsdt", "usdtUsdc", "pancakeswapNanoWbnb", "pancakeswapNanoUsdt", "biswapNanoWbnb", "biswapNanoUsdt"];
for (const name of pairNames) {
  const address = mustAddress(`pairs.${name}`, deployment.pairs?.[name]);
  if (!inventory.has(address.toLowerCase())) fail(`pair ${name} is missing from runtime inventory`);
}
const rpcUrl = process.env.BSC_MAINNET_RPC_URL;
if (!rpcUrl) fail("BSC_MAINNET_RPC_URL is required; refusing to validate against an implicit/default RPC");
const provider = new ethers.JsonRpcProvider(rpcUrl, undefined, { staticNetwork: false });
try {
  const network = await provider.getNetwork();
  if (network.chainId !== 56n) fail(`target RPC chainId mismatch: expected 56, received ${network.chainId}`);
  const verifyCode = async (label, address) => {
    const code = await provider.getCode(address);
    if (!code || code === "0x") fail(`${label} has no deployed runtime bytecode at ${address}`);
  };
  for (const [label, address] of Object.entries(addresses)) await verifyCode(label, address);
  for (const item of inventory.values()) await verifyCode(`runtime ${item.name}`, item.address);
  for (const name of pairNames) await verifyCode(`pair ${name}`, deployment.pairs[name]);
} catch (error) {
  fail(`target RPC verification failed: ${error.message}`);
} finally {
  provider.destroy();
}

const websiteRoot = process.env.NANOSWAP_WEBSITE_DIR ? path.resolve(process.env.NANOSWAP_WEBSITE_DIR) : path.resolve(repoRoot, "../NanoSwap-website-");
const adminRoot = process.env.NANOSWAP_ADMIN_DASHBOARD_DIR ? path.resolve(process.env.NANOSWAP_ADMIN_DASHBOARD_DIR) : path.resolve(repoRoot, "../NanoSwap-admin-dashboard");
const websiteTarget = fs.existsSync(websiteRoot) ? websiteRoot : path.join(exportRoot, "NanoSwap-website-");
const adminTarget = fs.existsSync(adminRoot) ? adminRoot : path.join(exportRoot, "NanoSwap-admin-dashboard");
const existingManifestPath = path.join(websiteTarget, "src/config/deployedAddresses.json");
let existingWebsite = {};
if (fs.existsSync(existingManifestPath)) {
  try { existingWebsite = JSON.parse(fs.readFileSync(existingManifestPath, "utf8")); } catch (error) { fail("existing website manifest is invalid: " + error.message); }
}
const publicRpcUrl = process.env.VITE_BSC_RPC_URL || "https://bsc-dataseed.binance.org/";
const mainnetDefaults = {
  chainName: "BNB Smart Chain", explorerUrl: "https://bscscan.com", rpcUrl: publicRpcUrl, nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 },
  wbnb: addresses.WBNB, usdt: addresses.USDT, usdc: addresses.USDC,
  cake: "0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82", eth: "0x2170Ed0880ac9A755fd29B2688956BD959F933F8", btcb: "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c"
};
const testnetDefaults = { chainName: "BSC Testnet", explorerUrl: "https://testnet.bscscan.com", rpcUrl: "https://data-seed-prebsc-1-s1.bnbchain.org:8545", nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 }, wbnb: "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd", usdt: "0x337610d27c682E347C9cD60BD4b3b107C9d34dDd", usdc: "0x64544969ed7EBf5f083679233325356EbE738930" };
const zero = ZERO;
const baseChain = (defaults, existing) => ({ ...defaults, ...(existing || {}), nanoToken: zero, nanoRouter: zero, nanoLaunchpad: zero, fallbackDexRouter: zero, nanoDexRouter: zero, nanoDexFactory: zero, nanoMMVault: zero, nanoArenaStaking: zero, nanoSmartOrders: zero, nanoCreatorSuite: zero, pancakeRouter: zero, biswapRouter: zero, routers: { nanoSwap: zero, pancakeSwap: zero, biswap: zero }, adapters: { nanoSwap: zero, pancakeSwap: zero, biswap: zero }, v2: { deFiVaultsV2: zero, socialFiV2: zero, commerceB2BV2: zero }, v3: { singletonPool: zero, derivativesAndIntents: zero, yieldAndSocialEngine: zero, yieldAdapter: zero, receiptTokens: {}, poolIds: {} }, ecosystem: { nanoMMVault: zero, nanoArenaStaking: zero, nanoSmartOrders: zero, nanoCreatorSuite: zero } });
const base56 = baseChain(mainnetDefaults, existingWebsite["56"]);
const base97 = baseChain(testnetDefaults, existingWebsite["97"]);
const websiteChain = {
  ...base56, nanoToken: addresses.NanoToken, nanoTreasury: addresses.NanoTreasurySplitter, nanoMigrationController: addresses.NanoMigrationController, nanoAggregator: addresses.NanoAggregator, tokenLiquidityExecutor: addresses.NanoTokenLiquidityExecutor, tokenDeployer: addresses.NanoCurveTokenDeployer, marketReserveVault: addresses.NanoMarketReserveVault, bnbUsdFeed: addresses.ChainlinkBnbUsdFeed, pairs: deployment.pairs, nanoRouter: addresses.NanoSwapRouter, nanoLaunchpad: addresses.NanoLaunchpad,
  fallbackDexRouter: addresses.NanoSwapRouter, nanoDexRouter: addresses.NanoSwapRouter, nanoDexFactory: addresses.NanoSwapFactory,
  nanoMMVault: addresses.NanoMMVault, nanoArenaStaking: addresses.NanoArenaStaking, nanoSmartOrders: addresses.NanoSmartOrders, nanoCreatorSuite: addresses.NanoCreatorSuite,
  pancakeRouter: addresses.PancakeSwapV2Router, biswapRouter: addresses.BiswapRouter,
  routers: { nanoSwap: addresses.NanoSwapRouter, pancakeSwap: addresses.PancakeSwapV2Router, biswap: addresses.BiswapRouter },
  adapters: { nanoSwap: addresses.NanoSwapAdapter, pancakeSwap: addresses.PancakeSwapAdapter, biswap: addresses.BiswapAdapter },
  v2: { deFiVaultsV2: addresses.NanoDeFiVaultsV2, socialFiV2: addresses.NanoSocialFiV2, commerceB2BV2: addresses.NanoCommerceB2BV2 },
  v3: { singletonPool: addresses.NanoV3SingletonPool, derivativesAndIntents: addresses.NanoV3DerivativesAndIntents, yieldAndSocialEngine: addresses.NanoV3YieldAndSocialEngine, yieldAdapter: addresses.NanoV3YieldAdapter, receiptTokens: {}, poolIds: deployment.v3.poolIds || {} },
  ecosystem: { nanoMMVault: addresses.NanoMMVault, botRouter: addresses.NanoBotRouter, creatorSuite: addresses.NanoCreatorSuite, lens: addresses.NanoLens, smartOrders: addresses.NanoSmartOrders, arenaStaking: addresses.NanoArenaStaking, rebateAndAsiaHub: addresses.NanoRebateAndAsiaHub }
};
const websiteManifest = { ...existingWebsite, "56": websiteChain, "97": base97 };
const common = { VITE_CHAIN_ID: "56", VITE_RPC_URL: publicRpcUrl, VITE_BSC_RPC_URL: publicRpcUrl, VITE_DEPLOYMENT_MANIFEST: "/deployedAddresses.json" };
const websiteEnv = { ...common, VITE_NANO_TOKEN_ADDRESS: addresses.NanoToken, VITE_TREASURY_ADDRESS: addresses.NanoTreasurySplitter, VITE_MIGRATION_CONTROLLER_ADDRESS: addresses.NanoMigrationController, VITE_AGGREGATOR_ADDRESS: addresses.NanoAggregator, VITE_BNB_USD_FEED: addresses.ChainlinkBnbUsdFeed, VITE_NANO_LAUNCHPAD_ADDRESS: addresses.NanoLaunchpad, VITE_NANO_DEX_ROUTER_ADDRESS: addresses.NanoSwapRouter, VITE_NANO_DEX_FACTORY_ADDRESS: addresses.NanoSwapFactory, VITE_NANO_MM_VAULT_ADDRESS: addresses.NanoMMVault, VITE_NANO_DEFI_V2_ADDRESS: addresses.NanoDeFiVaultsV2, VITE_NANO_SOCIALFI_V2_ADDRESS: addresses.NanoSocialFiV2, VITE_NANO_COMMERCE_B2B_V2_ADDRESS: addresses.NanoCommerceB2BV2, VITE_NANO_ARENA_STAKING_ADDRESS: addresses.NanoArenaStaking, VITE_NANO_SMART_ORDERS_ADDRESS: addresses.NanoSmartOrders, VITE_NANO_CREATOR_SUITE_ADDRESS: addresses.NanoCreatorSuite };
const adminEnv = { ...common, VITE_TREASURY_ADDRESS: addresses.NanoTreasurySplitter, VITE_NANO_ADDRESS: addresses.NanoToken, VITE_WBNB_ADDRESS: addresses.WBNB, VITE_USDT_ADDRESS: addresses.USDT, VITE_USDC_ADDRESS: addresses.USDC, VITE_BNB_USD_FEED: addresses.ChainlinkBnbUsdFeed, VITE_PANCAKE_ROUTER: addresses.PancakeSwapV2Router, VITE_BISWAP_ROUTER: addresses.BiswapRouter, VITE_LAUNCHPAD_ADDRESS: addresses.NanoLaunchpad, VITE_MIGRATION_CONTROLLER_ADDRESS: addresses.NanoMigrationController, VITE_MM_VAULT_ADDRESS: addresses.NanoMMVault, VITE_REBATE_HUB_ADDRESS: mustAddress("NanoRebateAndAsiaHub", deployment.ecosystem.rebateAndAsiaHub), VITE_DEFI_VAULT_V2_ADDRESS: addresses.NanoDeFiVaultsV2, VITE_SOCIAL_FI_V2_ADDRESS: addresses.NanoSocialFiV2, VITE_COMMERCE_B2B_V2_ADDRESS: addresses.NanoCommerceB2BV2, VITE_V3_SINGLETON_POOL_ADDRESS: addresses.NanoV3SingletonPool, VITE_V3_DERIVATIVES_ADDRESS: addresses.NanoV3DerivativesAndIntents, VITE_V3_YIELD_ADDRESS: addresses.NanoV3YieldAndSocialEngine, VITE_ADMIN_PROFIT_WALLET: mustAddress("adminProfitWallet", deployment.external.adminProfitWallet) };
const envText = (values) => Object.entries(values).map(([key, value]) => `${key}=${value}`).join("\n") + "\n";
function writeBundle(label, root, manifestPath, manifest, env) {
  fs.mkdirSync(root, { recursive: true }); const publicDir = path.join(root, "public"); fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, "deployedAddresses.json"), JSON.stringify(deployment, null, 2) + "\n");
  const target = path.join(root, manifestPath); fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(manifest, null, 2) + "\n"); fs.writeFileSync(path.join(root, ".env.production"), envText(env));
  console.log(`${label} manifest: ${target}`); console.log(`${label} env: ${path.join(root, ".env.production")}`);
}
writeBundle("website", websiteTarget, "src/config/deployedAddresses.json", websiteManifest, websiteEnv);
writeBundle("admin-dashboard", adminTarget, "public/deployedAddresses.json", deployment, adminEnv);
fs.mkdirSync(exportRoot, { recursive: true }); fs.writeFileSync(path.join(exportRoot, "unified-deployment-manifest.json"), JSON.stringify(deployment, null, 2) + "\n");
console.log(`FAIL_CLOSED_EXPORT_OK chainId=56 runtimeContracts=${inventory.size} externalDependencies=6`);
