const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("hardhat");
const root = path.resolve(__dirname, "..");
const websiteRoot = process.env.NANOSWAP_WEBSITE_DIR;
const adminRoot = process.env.NANOSWAP_ADMIN_DASHBOARD_DIR;
const abiOnly = process.argv.includes("--abi-only");
let addressMappings = 0;
const fail = (m) => { console.error("FRONTEND_INTEGRATION_FAILED " + m); process.exit(1); };
if (!websiteRoot || !adminRoot) fail("NANOSWAP_WEBSITE_DIR and NANOSWAP_ADMIN_DASHBOARD_DIR are required");
if (!abiOnly) {
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch (e) { fail(`${p}: ${e.message}`); } };
const deployment = readJson(path.join(root, "deployments/unified-deployment-manifest.json"));
if (Number(deployment.chainId) !== 56 || deployment.localMocks) fail("expected a non-mock BSC chainId 56 deployment manifest");
const website = readJson(path.join(websiteRoot, "src/config/deployedAddresses.json"))["56"];
const admin = readJson(path.join(adminRoot, "public/deployedAddresses.json"));
if (!website || Number(admin.chainId) !== 56) fail("one or both frontend manifests are missing the BSC Mainnet deployment");
if (JSON.stringify(admin) !== JSON.stringify(deployment)) fail("admin manifest differs from the canonical unified deployment manifest");
const address = (label, value) => {
  try { const a = ethers.getAddress(value); if (a === ethers.ZeroAddress) fail(`${label} is zero`); return a.toLowerCase(); }
  catch { fail(`${label} is missing or invalid`); }
};
const same = (label, actual, expected) => { if (address(label, actual) !== address(label + " expected", expected)) fail(`${label} address mismatch`); };
const webChecks = [
  ["nanoToken", website.nanoToken, deployment.nano], ["nanoTreasury", website.nanoTreasury, deployment.treasury], ["nanoMigrationController", website.nanoMigrationController, deployment.migrationController], ["nanoAggregator", website.nanoAggregator, deployment.aggregator], ["nanoRouter", website.nanoRouter, deployment.nanoRouter],
  ["nanoDexFactory", website.nanoDexFactory, deployment.factory], ["nanoLaunchpad", website.nanoLaunchpad, deployment.launchpad],
  ["nanoMMVault", website.nanoMMVault, deployment.ecosystem.mmVault], ["tokenLiquidityExecutor", website.tokenLiquidityExecutor, deployment.tokenLiquidityExecutor], ["tokenDeployer", website.tokenDeployer, deployment.tokenDeployer], ["marketReserveVault", website.marketReserveVault, deployment.marketReserveVault], ["bnbUsdFeed", website.bnbUsdFeed, deployment.external.priceFeed],
  ["pancakeRouter", website.pancakeRouter, deployment.routers.pancakeswap], ["biswapRouter", website.biswapRouter, deployment.routers.biswap],
  ["v2.defiVaults", website.v2.deFiVaultsV2, deployment.v2.defiVaults], ["v2.socialFi", website.v2.socialFiV2, deployment.v2.socialFi],
  ["v2.commerceB2B", website.v2.commerceB2BV2, deployment.v2.commerceB2B],
  ["v3.singletonPool", website.v3.singletonPool, deployment.v3.singletonPool], ["v3.derivatives", website.v3.derivativesAndIntents, deployment.v3.derivativesAndIntents],
  ["v3.yield", website.v3.yieldAndSocialEngine, deployment.v3.yieldAndSocialEngine], ["v3.adapter", website.v3.yieldAdapter, deployment.v3.yieldAdapter], ["ecosystem.botRouter", website.ecosystem.botRouter, deployment.ecosystem.botRouter], ["ecosystem.lens", website.ecosystem.lens, deployment.ecosystem.lens], ["ecosystem.rebateHub", website.ecosystem.rebateAndAsiaHub, deployment.ecosystem.rebateAndAsiaHub], ["ecosystem.creatorSuite", website.ecosystem.creatorSuite, deployment.ecosystem.creatorSuite], ["ecosystem.smartOrders", website.ecosystem.smartOrders, deployment.ecosystem.smartOrders], ["ecosystem.arenaStaking", website.ecosystem.arenaStaking, deployment.ecosystem.arenaStaking], ["external.wbnb", website.wbnb, deployment.external.wbnb], ["external.usdt", website.usdt, deployment.external.usdt], ["external.usdc", website.usdc, deployment.external.usdc], ["adapter.nano", website.adapters.nanoSwap, deployment.adapters.nano], ["adapter.pancake", website.adapters.pancakeSwap, deployment.adapters.pancakeswap], ["adapter.biswap", website.adapters.biswap, deployment.adapters.biswap]
];
for (const [label, a, b] of webChecks) same(`website.${label}`, a, b);
for (const [name, pair] of Object.entries(deployment.pairs || {})) same(`website.pairs.${name}`, website.pairs?.[name], pair);
const adminChecks = [
  ["nano", admin.nano, deployment.nano], ["treasury", admin.treasury, deployment.treasury], ["factory", admin.factory, deployment.factory],
  ["nanoRouter", admin.nanoRouter, deployment.nanoRouter], ["launchpad", admin.launchpad, deployment.launchpad],
  ["migrationController", admin.migrationController, deployment.migrationController], ["marketReserveVault", admin.marketReserveVault, deployment.marketReserveVault],
  ["external.wbnb", admin.external.wbnb, deployment.external.wbnb], ["external.usdt", admin.external.usdt, deployment.external.usdt],
  ["external.usdc", admin.external.usdc, deployment.external.usdc], ["external.priceFeed", admin.external.priceFeed, deployment.external.priceFeed], ["routers.pancakeswap", admin.routers.pancakeswap, deployment.routers.pancakeswap], ["routers.biswap", admin.routers.biswap, deployment.routers.biswap],
  ["ecosystem.mmVault", admin.ecosystem.mmVault, deployment.ecosystem.mmVault], ["v2.defiVaults", admin.v2.defiVaults, deployment.v2.defiVaults],
  ["v2.socialFi", admin.v2.socialFi, deployment.v2.socialFi], ["v2.commerceB2B", admin.v2.commerceB2B, deployment.v2.commerceB2B],
  ["v3.singletonPool", admin.v3.singletonPool, deployment.v3.singletonPool], ["v3.derivatives", admin.v3.derivativesAndIntents, deployment.v3.derivativesAndIntents],
  ["v3.yield", admin.v3.yieldAndSocialEngine, deployment.v3.yieldAndSocialEngine]
];
for (const [label, a, b] of adminChecks) same(`admin.${label}`, a, b);
addressMappings = webChecks.length + adminChecks.length;
}

const artifactsRoot = path.join(root, "artifacts/contracts");
const artifactByName = new Map();
const globalSelectors = new Set();
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.isFile() && entry.name.endsWith(".json") && !entry.name.endsWith(".dbg.json")) {
      const artifact = readJson(full);
      if (!Array.isArray(artifact.abi)) continue;
      const iface = new ethers.Interface(artifact.abi);
      const selectors = new Set(iface.fragments.filter((f) => f.type === "function").map((f) => f.selector.toLowerCase()));
      if (artifact.contractName) artifactByName.set(artifact.contractName, selectors);
      for (const selector of selectors) globalSelectors.add(selector);
    }
  }
};
if (!fs.existsSync(artifactsRoot)) fail("compiled artifacts not found; run hardhat compile first");
walk(artifactsRoot);
const contractMap = {
  NANO_TOKEN_ABI: "NanoToken", NANO_MIGRATION_CONTROLLER_ABI: "NanoMigrationController", NANO_TREASURY_SPLITTER_ABI: "NanoTreasurySplitter",
  TRI_DEX_ROUTER_ADAPTER_ABI: "TriDexRouterAdapter", NANO_AGGREGATOR_ROUTER_ABI: "NanoAggregatorRouter", NANO_LENS_ABI: "NanoLens",
  NANO_BOT_ROUTER_ABI: "NanoBotRouter", NANO_REBATE_ASIA_HUB_ABI: "NanoRebateAndAsiaHub", NANO_DEFI_V2_ABI: "NanoDeFiVaultsV2",
  NANO_SOCIALFI_V2_ABI: "NanoSocialFiV2", NANO_COMMERCE_V2_ABI: "NanoCommerceB2BV2", NANO_V3_SINGLETON_POOL_ABI: "NanoV3SingletonPool",
  NANO_V3_YIELD_ENGINE_ABI: "NanoV3YieldAndSocialEngine", NANO_V3_DERIVATIVES_ABI: "NanoV3DerivativesAndIntents", NANO_V3_YIELD_ADAPTER_ABI: "NanoV3YieldAdapter",
  NANO_DEX_ROUTER_ABI: "NanoDexRouter", NANO_DEX_FACTORY_ABI: "NanoDexFactory", NANO_DEX_PAIR_ABI: "NanoDexPair", NANO_LAUNCHPAD_ABI: "NanoLaunchpad",
  NANO_CURVE_TOKEN_ABI: "NanoCurveToken", NANO_BONDING_CURVE_ABI: "NanoBondingCurve", NANO_CREATOR_SUITE_ABI: "NanoCreatorSuite", NANO_MM_VAULT_ABI: "NanoMMVault"
};
let abiFiles = 0, abiArrays = 0, functions = 0;
for (const [label, base] of [["website", websiteRoot], ["admin", adminRoot]]) {
  const abiDir = path.join(base, "src/abi");
  if (!fs.existsSync(abiDir)) fail(`${label} ABI directory missing`);
  for (const file of fs.readdirSync(abiDir).filter((f) => f.endsWith(".ts"))) {
    abiFiles++;
    const source = fs.readFileSync(path.join(abiDir, file), "utf8");
    const re = /export\s+const\s+(\w+)\s*=\s*(\[[\s\S]*?\])\s*(?:as\s+const\s*)?;/g;
    let match;
    while ((match = re.exec(source))) {
      let fragments;
      try { fragments = JSON.parse(match[2]); } catch (e) { fail(`${label}/${file} ${match[1]} is not a JSON-compatible ABI string array: ${e.message}`); }
      const iface = new ethers.Interface(fragments);
      const mappedName = contractMap[match[1]];
      const mappedSelectors = mappedName ? artifactByName.get(mappedName) : null;
      if (mappedName && !mappedSelectors) fail(`compiled artifact missing mapped contract ${mappedName} for ${match[1]}`);
      for (const fragment of iface.fragments.filter((f) => f.type === "function")) {
        functions++;
        const selector = fragment.selector.toLowerCase();
        if (mappedSelectors ? !mappedSelectors.has(selector) : !globalSelectors.has(selector)) {
          fail(`${label}/${file} ${match[1]} references missing compiled selector ${fragment.format("sighash")} (${selector})`);
        }
      }
      abiArrays++;
    }
  }
}
if (abiArrays === 0 || functions === 0) fail("no frontend ABI declarations were inspected");
console.log(abiOnly ? `FRONTEND_ABI_ONLY_OK website+admin abiFiles=${abiFiles} abiArrays=${abiArrays} functionSelectors=${functions} compiledArtifacts=${artifactByName.size}` : `FRONTEND_INTEGRATION_OK website+admin addressMappings=${addressMappings} abiFiles=${abiFiles} abiArrays=${abiArrays} functionSelectors=${functions} compiledArtifacts=${artifactByName.size}`);
