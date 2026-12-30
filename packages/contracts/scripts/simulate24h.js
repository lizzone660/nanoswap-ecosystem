// Run after deployAll.js against a running localhost Hardhat node.
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");
const { ethers } = hre;
const E = ethers.parseEther;
const ceilDiv = (a, b) => (a + b - 1n) / b;
const deadline = async () => BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600);
const advance = async (seconds) => {
  await ethers.provider.send("evm_increaseTime", [seconds]);
  await ethers.provider.send("evm_mine", []);
};

async function main() {
  if (hre.network.name !== "localhost") throw new Error("Restricted to --network localhost.");
  const root = path.resolve(__dirname, "../../..");
  const manifestPath = path.join(root, "packages/frontend/src/config/deployedAddresses.json");
  const dashboardEnvPath = path.join(root, "apps/admin-dashboard/.env.local");
  if (!fs.existsSync(manifestPath)) throw new Error("Missing deployment manifest; run scripts/deployAll.js first.");
  const d = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!d.localMocks || !d.nano || !d.migrationController) throw new Error("Expected a local deployAll.js manifest.");

  const env = [
    "VITE_CHAIN_ID=31337", "VITE_RPC_URL=http://127.0.0.1:8545",
    "VITE_DEPLOYMENT_MANIFEST=/deployedAddresses.json",
    "VITE_TREASURY_ADDRESS=" + d.treasury, "VITE_NANO_ADDRESS=" + d.nano,
    "VITE_WBNB_ADDRESS=" + d.external.wbnb, "VITE_USDT_ADDRESS=" + d.external.usdt,
    "VITE_USDC_ADDRESS=" + (d.external.usdc || ""), "VITE_BNB_USD_FEED=" + d.external.priceFeed,
    "VITE_LAUNCHPAD_ADDRESS=" + d.launchpad, "VITE_MIGRATION_CONTROLLER_ADDRESS=" + d.migrationController,
    "VITE_MM_VAULT_ADDRESS=" + d.ecosystem.mmVault, "VITE_REBATE_HUB_ADDRESS=" + d.ecosystem.rebateAndAsiaHub,
    "VITE_DEFI_VAULT_V2_ADDRESS=" + d.v2.defiVaults, "VITE_SOCIAL_FI_V2_ADDRESS=" + d.v2.socialFi,
    "VITE_COMMERCE_B2B_V2_ADDRESS=" + d.v2.commerceB2B,
    "VITE_ADMIN_PROFIT_WALLET=" + (d.external.adminProfitWallet || d.deployer), ""
  ].join("\n");
  fs.mkdirSync(path.dirname(dashboardEnvPath), { recursive: true });
  fs.writeFileSync(dashboardEnvPath, env);
  console.log("Wrote dashboard environment:", dashboardEnvPath);

  const signers = await ethers.getSigners();
  if (signers.length < 20) throw new Error("Expected at least 20 Hardhat accounts.");
  const users = signers.slice(0, 20), admin = signers[0];
  const at = (name, address) => ethers.getContractAt(name, address);
  const treasury = await at("NanoTreasurySplitter", d.treasury);
  const nano = await at("NanoToken", d.nano);
  const wbnb = await at("MockWBNB", d.external.wbnb);
  const feed = await at("MockPriceFeed", d.external.priceFeed);
  const migration = await at("NanoMigrationController", d.migrationController);
  const launchpad = await at("NanoLaunchpad", d.launchpad);
  const mmVault = await at("NanoMMVault", d.ecosystem.mmVault);
  const usdt = await at("MockERC20", d.external.usdt);
  const usdtTreasuryBefore = await usdt.balanceOf(d.treasury);
  const startTimestamp = (await ethers.provider.getBlock("latest")).timestamp;
  const adminWallet = d.external.adminProfitWallet || d.deployer;
  const adminWbnbBefore = await wbnb.balanceOf(adminWallet);
  const mmWbnbBefore = await wbnb.balanceOf(await mmVault.getAddress());
  const treasuryWbnbBefore = await wbnb.balanceOf(d.treasury);
  const oracleRound = await feed.latestRoundData();
  const oraclePriceE18 = BigInt(oracleRound[1]) * 10n ** 10n;
  console.log("Starting 24-hour simulation; oracle USD/BNB:", ethers.formatUnits(oracleRound[1], 8));

  // Canonical $NANO: $136k reserve, $35k developer allocation, $101k price-neutral tri-DEX LP.
  const target = await migration.targetBnbWei();
  const canonicalInput = ceilDiv(target * 10000n, 9900n);
  await (await migration.connect(users[1]).buy(0, { value: canonicalInput })).wait();
  if (!(await migration.graduated())) throw new Error("Canonical NanoToken did not graduate.");
  console.log("Canonical NanoToken graduated at", ethers.formatEther(target), "BNB net reserve.");

  // Multi-DEX WBNB/NANO swaps on all three canonical venues.
  await (await wbnb.deposit({ value: E("3") })).wait();
  for (let i = 1; i < users.length; i++) await (await wbnb.transfer(await users[i].getAddress(), E("0.12"))).wait();
  const venues = [["NanoSwap", d.routers.nano], ["PancakeSwap", d.routers.pancakeswap], ["Biswap", d.routers.biswap]];
  for (const [label, routerAddress] of venues) {
    const router = await at("NanoDexRouter", routerAddress);
    for (let i = 1; i < users.length; i++) {
      await (await wbnb.connect(users[i]).approve(routerAddress, E("0.12"))).wait();
      await (await router.connect(users[i]).swapExactTokensForTokens(
        E("0.005"), 1, [d.external.wbnb, d.nano], await users[i].getAddress(), await deadline()
      )).wait();
    }
    console.log(label + ": 19 swaps completed.");
    await advance(300);
  }

  // The protocol allows two promo launches per creator. Use 25 creator identities,
  // while all launch transactions are signed by the same 20 Hardhat accounts.
  const promoCreators = Array.from({ length: 25 }, () => ethers.Wallet.createRandom().address);
  const promoMin = await launchpad.minimumPromoDevBuyWei();
  const paidMin = await launchpad.minimumDevBuyWei();
  const launched = [];
  let paidCurveFees = 0n;
  for (let index = 1; index <= 200; index++) {
    const signer = users[(index - 1) % users.length];
    const promo = index <= 50;
    const creator = promo ? promoCreators[Math.floor((index - 1) / 2)] : await signer.getAddress();
    const value = promo ? promoMin : paidMin;
    if (!promo) paidCurveFees += value * 25n / 10000n;
    const tx = await launchpad.connect(signer).createTokenFor(
      creator, "NanoSim " + index, "NS" + index, E("1000000000"), 0, 0, 0,
      { value }
    );
    const receipt = await tx.wait();
    const event = receipt.logs.map((log) => {
      try { return launchpad.interface.parseLog(log); } catch { return null; }
    }).find((x) => x && x.name === "CurveCreated");
    if (!event) throw new Error("Missing CurveCreated event for launch " + index);
    launched.push({ index, promo, token: event.args.token, curve: event.args.curve });
    if (index % 10 === 0) {
      await advance(3600);
      console.log("Launched " + index + "/200 tokens.");
    }
  }

  const dashboardPublicDir = path.join(root, "apps/admin-dashboard/public");
  fs.mkdirSync(dashboardPublicDir, { recursive: true });
  const dashboardManifestPath = path.join(dashboardPublicDir, "deployedAddresses.json");
  fs.writeFileSync(dashboardManifestPath, JSON.stringify({ ...d, curveAddresses: launched.map((item) => item.curve) }, null, 2) + "\n");
  console.log("Wrote dashboard deployment manifest:", dashboardManifestPath);

  // Graduate each paid curve so its 25-bps fee and $50 migration fee are actually collected.
  let paidMigrationFees = 0n;
  for (const item of launched.filter((x) => !x.promo)) {
    const curve = await at("NanoBondingCurve", item.curve);
    const bps = await curve.curveFeeBps();
    const migrationFee = await curve.migrationFeeWei();
    if (bps !== 25 || migrationFee !== E("0.025")) {
      throw new Error("Unexpected paid launch fee configuration at index " + item.index);
    }
    const requiredNet = E("24") - await curve.reserveWei();
    const gross = ceilDiv(requiredNet * 10000n, 10000n - bps);
    paidCurveFees += gross * bps / 10000n;
    paidMigrationFees += migrationFee;
    await (await curve.connect(users[(item.index - 1) % users.length]).buy(0, { value: gross })).wait();
    if (!(await curve.graduated())) throw new Error("Paid curve failed to graduate at index " + item.index);
    if (item.index % 10 === 0) await advance(120);
  }

  // Exercise DeFi, SocialFi and Commerce fee inflows using locally minted USDT.
  const decimals = Number(await usdt.decimals());
  const usd = (n) => BigInt(n) * (10n ** BigInt(decimals));
  for (const user of users) await (await usdt.connect(admin).mint(await user.getAddress(), usd(1000))).wait();
  const defi = await at("NanoDeFiVaultsV2", d.v2.defiVaults);
  const social = await at("NanoSocialFiV2", d.v2.socialFi);
  const commerce = await at("NanoCommerceB2BV2", d.v2.commerceB2B);
  for (let i = 1; i < users.length; i++) {
    const user = users[i];
    await (await usdt.connect(user).approve(await defi.getAddress(), usd(100))).wait();
    await (await defi.connect(user).submitMevBid(await users[0].getAddress(), usd(100))).wait();
    await (await usdt.connect(user).approve(await social.getAddress(), usd(20))).wait();
    await (await social.connect(user).createSocialLaunch(ethers.id("24h-social-" + i))).wait();
    await (await usdt.connect(user).approve(await commerce.getAddress(), usd(10))).wait();
    await (await commerce.connect(user).mintReputationSbt()).wait();
    if (i % 5 === 0) await advance(900);
  }

  // Explicitly cross the $250 ecosystem threshold and $10k developer threshold.
  await (await users[0].sendTransaction({ to: d.treasury, value: E("0.5") })).wait();
  const accruedDev = await treasury.devAccruedWbnb();
  const devThresholdWbnb = E("10000") * E("1") / oraclePriceE18;
  if (accruedDev < devThresholdWbnb) {
    await (await users[0].sendTransaction({ to: d.treasury, value: (devThresholdWbnb - accruedDev) * 2n })).wait();
  }
  await advance(3600);
  await (await treasury.connect(users[1]).checkAndSweep()).wait();

  const v2UsdtFees = (await usdt.balanceOf(d.treasury)) - usdtTreasuryBefore;
  const elapsed = (await ethers.provider.getBlock("latest")).timestamp - startTimestamp;
  if (elapsed < 86400) await advance(86400 - elapsed);
  const devEvents = await treasury.queryFilter(treasury.filters.DevPaid());
  const sweepEvents = await treasury.queryFilter(treasury.filters.EcosystemSwept());
  const autoDev = devEvents.filter((event) => event.args.automatic);
  const autoDevTotal = autoDev.reduce((sum, event) => sum + event.args.wbnbAmount, 0n);
  const sweepTotal = sweepEvents.reduce((sum, event) => sum + event.args.totalWbnb, 0n);
  const mmDelta = (await wbnb.balanceOf(await mmVault.getAddress())) - mmWbnbBefore;
  const adminDelta = (await wbnb.balanceOf(adminWallet)) - adminWbnbBefore;
  const treasuryDelta = (await wbnb.balanceOf(d.treasury)) - treasuryWbnbBefore;

  console.log("\n========== NANOSWAP 24-HOUR LOCAL SIMULATION ==========");
  console.log("Duration: 24 simulated hours; transaction signers: 20");
  console.log("Public launches:", (await launchpad.totalCreated()).toString(), "(50 promo / 150 paid)");
  console.log("Paid curve fees (estimated from executed inputs):", ethers.formatEther(paidCurveFees), "BNB");
  console.log("Paid migration fees:", ethers.formatEther(paidMigrationFees), "BNB ($7,500 at local $2,000/BNB oracle)");
  const canonicalDeveloperBnb = E("35000") * E("1") / oraclePriceE18;
  console.log("Canonical $NANO: $136k target / $35k dev (" + ethers.formatEther(canonicalDeveloperBnb) + " BNB) / $101k price-neutral tri-DEX LP (" + ethers.formatEther(target - canonicalDeveloperBnb) + " BNB)");
  console.log("Automatic developer payouts:", autoDev.length, "events;", ethers.formatEther(autoDevTotal), "WBNB total");
  console.log("Ecosystem auto-sweeps:", sweepEvents.length, "events;", ethers.formatEther(sweepTotal), "WBNB total");
  console.log("NanoMMVault allocation:", ethers.formatEther(mmDelta), "WBNB");
  console.log("Admin WBNB balance delta:", ethers.formatEther(adminDelta));
  console.log("Treasury WBNB balance delta:", ethers.formatEther(treasuryDelta));
  console.log("V2 USDT fee inflows:", ethers.formatUnits(v2UsdtFees, decimals), "USDT (DeFi MEV, SocialFi launches, Commerce SBTs).");
  console.log("Dashboard .env.local:", dashboardEnvPath);
  console.log("=======================================================");
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
