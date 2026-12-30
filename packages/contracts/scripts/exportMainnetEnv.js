import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const inputArg = process.argv.find((arg) => arg.startsWith("--input="));
const inputPath = path.resolve(repoRoot, inputArg ? inputArg.slice(8) : "packages/frontend/src/config/deployedAddresses.json");
const exportRoot = path.resolve(repoRoot, "exports/mainnet");
const ZERO = "0x0000000000000000000000000000000000000000";
const ADDRESS = /^0x[a-fA-F0-9]{40}$/;
const valid = (v) => typeof v === "string" && ADDRESS.test(v) && v.toLowerCase() !== ZERO.toLowerCase();
const pick = (...values) => values.find(valid) || ZERO;
const fail = (message) => { console.error("Mainnet environment export failed: " + message); process.exit(1); };
if (!fs.existsSync(inputPath)) fail("deployment output not found: " + inputPath);
let deployment;
try { deployment = JSON.parse(fs.readFileSync(inputPath, "utf8")); } catch (error) { fail("invalid deployment JSON: " + error.message); }
if (Number(deployment.chainId) !== 56) fail("expected BSC Mainnet chainId 56");

const websiteRoot = process.env.NANOSWAP_WEBSITE_DIR ? path.resolve(process.env.NANOSWAP_WEBSITE_DIR) : path.resolve(repoRoot, "../NanoSwap-website-");
const adminRoot = process.env.NANOSWAP_ADMIN_DASHBOARD_DIR ? path.resolve(process.env.NANOSWAP_ADMIN_DASHBOARD_DIR) : path.resolve(repoRoot, "../NanoSwap-admin-dashboard");
const websiteTarget = fs.existsSync(websiteRoot) ? websiteRoot : path.join(exportRoot, "NanoSwap-website-");
const adminTarget = fs.existsSync(adminRoot) ? adminRoot : path.join(exportRoot, "NanoSwap-admin-dashboard");
const existingManifestPath = path.join(websiteTarget, "src/config/deployedAddresses.json");
let existingWebsite = {};
if (fs.existsSync(existingManifestPath)) {
  try { existingWebsite = JSON.parse(fs.readFileSync(existingManifestPath, "utf8")); } catch (error) { fail("existing website manifest is invalid: " + error.message); }
}
const mainnetDefaults = {
  chainName: "BNB Smart Chain", explorerUrl: "https://bscscan.com", rpcUrl: "https://bsc-dataseed.binance.org/", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 },
  wbnb: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", usdt: "0x55d398326f99059fF775485246999027B3197955", usdc: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d",
  cake: "0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82", eth: "0x2170Ed0880ac9A755fd29B2688956BD959F933F8", btcb: "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c"
};
const testnetDefaults = {
  chainName: "BSC Testnet", explorerUrl: "https://testnet.bscscan.com", rpcUrl: "https://data-seed-prebsc-1-s1.bnbchain.org:8545", nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 },
  wbnb: "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd", usdt: "0x337610d27c682E347C9cD60BD4b3b107C9d34dDd", usdc: "0x64544969ed7EBf5f083679233325356EbE738930",
  cake: "0xFa60D973F7642B748046464e165A65B7323b0DEE", eth: "0xd66c6B4F0be8CE5b39D52E0Fd1344c389929B378", btcb: "0x6ce8dA28E2f864420840cF74474eFf5fD80E65B8"
};
const zeroV3 = { singletonPool: ZERO, derivativesAndIntents: ZERO, yieldAndSocialEngine: ZERO, yieldAdapter: ZERO, receiptTokens: {}, poolIds: {} };
const zeroV2 = { deFiVaultsV2: ZERO, socialFiV2: ZERO, commerceB2BV2: ZERO };
const zeroEcosystem = { nanoMMVault: ZERO, nanoArenaStaking: ZERO, nanoSmartOrders: ZERO, nanoCreatorSuite: ZERO };
const baseChain = (defaults, existing, testnet = false) => ({
  ...defaults, ...(existing || {}), nanoToken: ZERO, nanoRouter: ZERO, nanoLaunchpad: ZERO, fallbackDexRouter: ZERO, nanoDexRouter: ZERO, nanoDexFactory: ZERO,
  nanoMMVault: ZERO, nanoArenaStaking: ZERO, nanoSmartOrders: ZERO, nanoCreatorSuite: ZERO, pancakeRouter: testnet ? "0xD99D1c33F9fC3444f8101754aBC46c52416550D1" : "0x10ED43C718714eb63d5aA57B78B54704E256024E", biswapRouter: ZERO,
  routers: { nanoSwap: ZERO, pancakeSwap: testnet ? "0xD99D1c33F9fC3444f8101754aBC46c52416550D1" : "0x10ED43C718714eb63d5aA57B78B54704E256024E", biswap: ZERO },
  adapters: { nanoSwap: ZERO, pancakeSwap: ZERO, biswap: ZERO }, v2: { ...zeroV2, ...(existing?.v2 || {}) }, v3: { ...zeroV3, ...(existing?.v3 || {}) }, ecosystem: { ...zeroEcosystem, ...(existing?.ecosystem || {}) }
});
const base56 = baseChain(mainnetDefaults, existingWebsite["56"]);
const base97 = baseChain(testnetDefaults, existingWebsite["97"], true);
const websiteChain = {
  ...base56,
  nanoToken: pick(deployment.nano), nanoRouter: pick(deployment.nanoRouter, deployment.routers?.nano), nanoLaunchpad: pick(deployment.launchpad),
  fallbackDexRouter: pick(deployment.nanoRouter, deployment.routers?.nano), nanoDexRouter: pick(deployment.nanoRouter, deployment.routers?.nano), nanoDexFactory: pick(deployment.factory),
  nanoMMVault: pick(deployment.ecosystem?.mmVault), nanoArenaStaking: pick(deployment.ecosystem?.arenaStaking), nanoSmartOrders: pick(deployment.ecosystem?.smartOrders), nanoCreatorSuite: pick(deployment.ecosystem?.creatorSuite),
  pancakeRouter: pick(deployment.routers?.pancakeswap), biswapRouter: pick(deployment.routers?.biswap),
  routers: { nanoSwap: pick(deployment.routers?.nano), pancakeSwap: pick(deployment.routers?.pancakeswap), biswap: pick(deployment.routers?.biswap) },
  adapters: { nanoSwap: pick(deployment.adapters?.nano), pancakeSwap: pick(deployment.adapters?.pancakeswap), biswap: pick(deployment.adapters?.biswap) },
  v2: { ...base56.v2, deFiVaultsV2: pick(deployment.v2?.defiVaults), socialFiV2: pick(deployment.v2?.socialFi), commerceB2BV2: pick(deployment.v2?.commerceB2B) },
  v3: { ...base56.v3, singletonPool: pick(deployment.v3?.singletonPool), derivativesAndIntents: pick(deployment.v3?.derivativesAndIntents), yieldAndSocialEngine: pick(deployment.v3?.yieldAndSocialEngine), yieldAdapter: pick(deployment.v3?.yieldAdapter), poolIds: deployment.v3?.poolIds || {} },
  ecosystem: { ...base56.ecosystem, nanoMMVault: pick(deployment.ecosystem?.mmVault), nanoArenaStaking: pick(deployment.ecosystem?.arenaStaking), nanoSmartOrders: pick(deployment.ecosystem?.smartOrders), nanoCreatorSuite: pick(deployment.ecosystem?.creatorSuite) },
};
const websiteManifest = { ...existingWebsite, "56": websiteChain, "97": base97 };
const common = { VITE_CHAIN_ID: "56", VITE_RPC_URL: "https://bsc-dataseed.binance.org/", VITE_BSC_RPC_URL: "https://bsc-dataseed.binance.org/", VITE_DEPLOYMENT_MANIFEST: "/deployedAddresses.json" };
const websiteEnv = { ...common, VITE_NANO_TOKEN_ADDRESS: websiteChain.nanoToken, VITE_NANO_LAUNCHPAD_ADDRESS: websiteChain.nanoLaunchpad, VITE_NANO_DEX_ROUTER_ADDRESS: websiteChain.nanoDexRouter, VITE_NANO_DEX_FACTORY_ADDRESS: websiteChain.nanoDexFactory, VITE_NANO_MM_VAULT_ADDRESS: websiteChain.nanoMMVault, VITE_NANO_DEFI_V2_ADDRESS: websiteChain.v2.deFiVaultsV2, VITE_NANO_SOCIALFI_V2_ADDRESS: websiteChain.v2.socialFiV2, VITE_NANO_COMMERCE_B2B_V2_ADDRESS: websiteChain.v2.commerceB2BV2, VITE_NANO_ARENA_STAKING_ADDRESS: websiteChain.nanoArenaStaking, VITE_NANO_SMART_ORDERS_ADDRESS: websiteChain.nanoSmartOrders, VITE_NANO_CREATOR_SUITE_ADDRESS: websiteChain.nanoCreatorSuite };
const adminEnv = { ...common, VITE_TREASURY_ADDRESS: pick(deployment.treasury), VITE_NANO_ADDRESS: pick(deployment.nano), VITE_WBNB_ADDRESS: pick(deployment.external?.wbnb), VITE_USDT_ADDRESS: pick(deployment.external?.usdt), VITE_USDC_ADDRESS: pick(deployment.external?.usdc), VITE_BNB_USD_FEED: pick(deployment.external?.priceFeed), VITE_LAUNCHPAD_ADDRESS: pick(deployment.launchpad), VITE_MIGRATION_CONTROLLER_ADDRESS: pick(deployment.migrationController), VITE_MM_VAULT_ADDRESS: pick(deployment.ecosystem?.mmVault), VITE_REBATE_HUB_ADDRESS: pick(deployment.ecosystem?.rebateAndAsiaHub), VITE_DEFI_VAULT_V2_ADDRESS: pick(deployment.v2?.defiVaults), VITE_SOCIAL_FI_V2_ADDRESS: pick(deployment.v2?.socialFi), VITE_COMMERCE_B2B_V2_ADDRESS: pick(deployment.v2?.commerceB2B), VITE_V3_SINGLETON_POOL_ADDRESS: pick(deployment.v3?.singletonPool), VITE_V3_DERIVATIVES_ADDRESS: pick(deployment.v3?.derivativesAndIntents), VITE_V3_YIELD_ADDRESS: pick(deployment.v3?.yieldAndSocialEngine), VITE_ADMIN_PROFIT_WALLET: pick(deployment.external?.adminProfitWallet) };
const envText = (values) => Object.entries(values).filter(([, value]) => value !== "").map(([key, value]) => key + "=" + value).join("\n") + "\n";
function writeBundle(label, root, manifestPath, manifest, env) {
  fs.mkdirSync(root, { recursive: true });
  const publicDir = path.join(root, "public"); fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, "deployedAddresses.json"), JSON.stringify(deployment, null, 2) + "\n");
  const target = path.join(root, manifestPath); fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(manifest, null, 2) + "\n");
  fs.writeFileSync(path.join(root, ".env.production"), envText(env));
  console.log(label + " manifest: " + target); console.log(label + " env: " + path.join(root, ".env.production"));
}
writeBundle("website", websiteTarget, "src/config/deployedAddresses.json", websiteManifest, websiteEnv);
writeBundle("admin-dashboard", adminTarget, "public/deployedAddresses.json", deployment, adminEnv);
fs.mkdirSync(exportRoot, { recursive: true });
fs.writeFileSync(path.join(exportRoot, "unified-deployment-manifest.json"), JSON.stringify(deployment, null, 2) + "\n");
console.log("Exported BSC mainnet manifests and RPC env files for both standalone frontends.");
