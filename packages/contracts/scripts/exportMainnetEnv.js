import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const inputArg = process.argv.find((arg) => arg.startsWith("--input="));
const inputPath = path.resolve(repoRoot, inputArg ? inputArg.slice("--input=".length) : "packages/frontend/src/config/deployedAddresses.json");
const exportRoot = path.resolve(repoRoot, "exports/mainnet");
const ADDRESS = /^0x[a-fA-F0-9]{40}$/;
const ZERO = /^0x0{40}$/i;
const fail = (message) => { console.error("Mainnet environment export failed: " + message); process.exit(1); };
if (!fs.existsSync(inputPath)) fail("deployment output not found: " + inputPath);
let deployment;
try { deployment = JSON.parse(fs.readFileSync(inputPath, "utf8")); } catch (error) { fail("invalid deployment JSON: " + error.message); }
if (Number(deployment.chainId) !== 56) fail("expected BSC Mainnet chainId 56");
if (deployment.localMocks === true) fail("refusing to export local mock deployment addresses");
const pick = (...values) => values.find((v) => typeof v === "string" && ADDRESS.test(v) && !ZERO.test(v)) || "";
const websiteChain = {
  chainId: 56,
  nanoToken: pick(deployment.nano), nanoLaunchpad: pick(deployment.launchpad),
  nanoDexRouter: pick(deployment.nanoRouter, deployment.routers?.nano), nanoDexFactory: pick(deployment.factory),
  nanoMMVault: pick(deployment.ecosystem?.mmVault), nanoArenaStaking: pick(deployment.ecosystem?.arenaStaking),
  nanoSmartOrders: pick(deployment.ecosystem?.smartOrders), nanoCreatorSuite: pick(deployment.ecosystem?.creatorSuite),
  migrationController: pick(deployment.migrationController), marketReserveVault: pick(deployment.marketReserveVault),
  v2: { deFiVaultsV2: pick(deployment.v2?.defiVaults), socialFiV2: pick(deployment.v2?.socialFi), commerceB2BV2: pick(deployment.v2?.commerceB2B) },
  v3: { singletonPool: pick(deployment.v3?.singletonPool), derivativesAndIntents: pick(deployment.v3?.derivativesAndIntents), yieldAndSocialEngine: pick(deployment.v3?.yieldAndSocialEngine), yieldAdapter: pick(deployment.v3?.yieldAdapter) },
};
const common = {
  VITE_CHAIN_ID: "56", VITE_RPC_URL: "https://bsc-dataseed.binance.org/", VITE_BSC_RPC_URL: "https://bsc-dataseed.binance.org/",
  VITE_DEPLOYMENT_MANIFEST: "/deployedAddresses.json",
};
const websiteEnv = { ...common, VITE_NANO_TOKEN_ADDRESS: websiteChain.nanoToken, VITE_NANO_LAUNCHPAD_ADDRESS: websiteChain.nanoLaunchpad, VITE_NANO_DEX_ROUTER_ADDRESS: websiteChain.nanoDexRouter, VITE_NANO_DEX_FACTORY_ADDRESS: websiteChain.nanoDexFactory, VITE_NANO_MM_VAULT_ADDRESS: websiteChain.nanoMMVault, VITE_NANO_DEFI_V2_ADDRESS: websiteChain.v2.deFiVaultsV2, VITE_NANO_SOCIALFI_V2_ADDRESS: websiteChain.v2.socialFiV2, VITE_NANO_COMMERCE_B2B_V2_ADDRESS: websiteChain.v2.commerceB2BV2, VITE_NANO_ARENA_STAKING_ADDRESS: websiteChain.nanoArenaStaking, VITE_NANO_SMART_ORDERS_ADDRESS: websiteChain.nanoSmartOrders, VITE_NANO_CREATOR_SUITE_ADDRESS: websiteChain.nanoCreatorSuite };
const adminEnv = { ...common, VITE_TREASURY_ADDRESS: pick(deployment.treasury), VITE_NANO_ADDRESS: pick(deployment.nano), VITE_WBNB_ADDRESS: pick(deployment.external?.wbnb), VITE_USDT_ADDRESS: pick(deployment.external?.usdt), VITE_USDC_ADDRESS: pick(deployment.external?.usdc), VITE_BNB_USD_FEED: pick(deployment.external?.priceFeed), VITE_LAUNCHPAD_ADDRESS: pick(deployment.launchpad), VITE_MIGRATION_CONTROLLER_ADDRESS: pick(deployment.migrationController), VITE_MM_VAULT_ADDRESS: pick(deployment.ecosystem?.mmVault), VITE_REBATE_HUB_ADDRESS: pick(deployment.ecosystem?.rebateAndAsiaHub), VITE_DEFI_VAULT_V2_ADDRESS: pick(deployment.v2?.defiVaults), VITE_SOCIAL_FI_V2_ADDRESS: pick(deployment.v2?.socialFi), VITE_COMMERCE_B2B_V2_ADDRESS: pick(deployment.v2?.commerceB2B), VITE_V3_SINGLETON_POOL_ADDRESS: pick(deployment.v3?.singletonPool), VITE_V3_DERIVATIVES_ADDRESS: pick(deployment.v3?.derivativesAndIntents), VITE_V3_YIELD_ADDRESS: pick(deployment.v3?.yieldAndSocialEngine), VITE_ADMIN_PROFIT_WALLET: pick(deployment.external?.adminProfitWallet) };
const envText = (values) => Object.entries(values).filter(([,v]) => v !== "").map(([k,v]) => k + "=" + v).join("\n") + "\n";
function writeBundle(label, root, manifest, env) {
  fs.mkdirSync(root, { recursive: true });
  const publicDir = path.join(root, "public"); fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, "deployedAddresses.json"), JSON.stringify(deployment, null, 2) + "\n");
  const manifestPath = path.join(root, manifest); fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(label === "website" ? { "56": websiteChain } : deployment, null, 2) + "\n");
  fs.writeFileSync(path.join(root, ".env.production"), envText(env));
  console.log(label + " manifest: " + manifestPath); console.log(label + " env: " + path.join(root, ".env.production"));
}
const websiteRoot = process.env.NANOSWAP_WEBSITE_DIR ? path.resolve(process.env.NANOSWAP_WEBSITE_DIR) : path.resolve(repoRoot, "../NanoSwap-website-");
const adminRoot = process.env.NANOSWAP_ADMIN_DASHBOARD_DIR ? path.resolve(process.env.NANOSWAP_ADMIN_DASHBOARD_DIR) : path.resolve(repoRoot, "../NanoSwap-admin-dashboard");
const websiteTarget = fs.existsSync(websiteRoot) ? websiteRoot : path.join(exportRoot, "NanoSwap-website-");
const adminTarget = fs.existsSync(adminRoot) ? adminRoot : path.join(exportRoot, "NanoSwap-admin-dashboard");
writeBundle("website", websiteTarget, "src/config/deployedAddresses.json", websiteEnv);
writeBundle("admin-dashboard", adminTarget, "public/deployedAddresses.json", adminEnv);
const addressRows = [];
function collect(value, prefix = "") { if (!value || typeof value !== "object") return; for (const [key, child] of Object.entries(value)) { const label = prefix ? prefix + "." + key : key; if (typeof child === "string" && ADDRESS.test(child) && !ZERO.test(child)) addressRows.push([label, child]); else if (child && typeof child === "object") collect(child, label); } }
collect(deployment);
fs.mkdirSync(exportRoot, { recursive: true });
fs.writeFileSync(path.join(exportRoot, "unified-deployment-manifest.json"), JSON.stringify(deployment, null, 2) + "\n");
fs.writeFileSync(path.join(exportRoot, "MAINNET_ADDRESSES.md"), ["# NanoSwap BSC Mainnet addresses", "", "Chain ID: 56", "", "| Contract | Address |", "|---|---|", ...addressRows.sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`| ${k} | ${v} |`), ""].join("\n"));
console.log("Exported " + addressRows.length + " non-zero addresses to both frontend bundles.");
