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
    "VITE_V3_SINGLETON_POOL_ADDRESS=" + d.v3.singletonPool,
    "VITE_V3_DERIVATIVES_ADDRESS=" + d.v3.derivativesAndIntents,
    "VITE_V3_YIELD_ADDRESS=" + d.v3.yieldAndSocialEngine,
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
  const mmVault = (await at("NanoMMVault", d.ecosystem.mmVault)).connect(admin);
  const botKeeperAddress = await admin.getAddress();
  if (!(await mmVault.keepers(botKeeperAddress))) await (await mmVault.setKeeper(botKeeperAddress, true)).wait();
  if (!(await mmVault.keepers(botKeeperAddress))) throw new Error("Local Hardhat bot signer is not authorized as NanoMMVault keeper");
  console.log("NanoMMVault simulation keeper:", botKeeperAddress);
  const usdt = await at("MockERC20", d.external.usdt);
  const usdtTreasuryBefore = await usdt.balanceOf(d.treasury);
  let startTimestamp = (await ethers.provider.getBlock("latest")).timestamp;
  let startBlock = await ethers.provider.getBlockNumber();
  const lifecycleStartBlock = startBlock;
  const deadAddress = "0x000000000000000000000000000000000000dEaD";
  const nanoSupplyAtStart = await nano.totalSupply();
  const nanoDeadAtStart = await nano.balanceOf(deadAddress);
  const adminWallet = d.external.adminProfitWallet || d.deployer;
  const adminWbnbBefore = await wbnb.balanceOf(adminWallet);
  const mmWbnbBefore = await wbnb.balanceOf(await mmVault.getAddress());
  const treasuryWbnbBefore = await wbnb.balanceOf(d.treasury);
  const oracleRound = await feed.latestRoundData();
  const oraclePriceE18 = BigInt(oracleRound[1]) * 10n ** 10n;
  console.log("Starting 24-hour simulation; oracle USD/BNB:", ethers.formatUnits(oracleRound[1], 8));

  // Canonical $NANO: $136k reserve, $35k developer allocation, $101k price-neutral tri-DEX LP.
  const target = await migration.targetBnbWei();
  const canonicalInput = target + target / 99n; // exact inverse of fee=floor(gross*1%)
  await (await migration.connect(users[1]).buy(0, { value: canonicalInput })).wait();
  if (!(await migration.graduated())) throw new Error("Canonical NanoToken did not graduate.");
  const canonicalGraduationPriceBnbE18 = await migration.referencePrice();
  const nanoDeadAfterGraduation = await nano.balanceOf(deadAddress);
  console.log("Canonical NanoToken graduated at", ethers.formatEther(target), "BNB net reserve.");

  // Multi-DEX WBNB/NANO swaps on all three canonical venues.
  await (await wbnb.deposit({ value: E("3") })).wait();
  for (let i = 1; i < users.length; i++) await (await wbnb.transfer(await users[i].getAddress(), E("0.12"))).wait();
  const venues = [["NanoSwap", d.routers.nano], ["PancakeSwap", d.routers.pancakeswap], ["Biswap", d.routers.biswap]];
  const nanoTreasuryBeforeTrades = await nano.balanceOf(d.treasury);
  let canonicalSwapTransactions = 0;
  for (const [label, routerAddress] of venues) {
    const router = await at("NanoDexRouter", routerAddress);
    for (let i = 1; i < users.length; i++) {
      for (let cycle = 0; cycle < 3; cycle++) {
        const user = users[i];
        const before = await nano.balanceOf(await user.getAddress());
        await (await wbnb.connect(user).approve(routerAddress, E("0.005"))).wait();
        await (await router.connect(user).swapExactTokensForTokens(
          E("0.005"), 1, [d.external.wbnb, d.nano], await user.getAddress(), await deadline()
        )).wait();
        const bought = (await nano.balanceOf(await user.getAddress())) - before;
        if (bought <= 0n) throw new Error("Canonical NANO buy returned no tokens on " + label);
        await (await nano.connect(user).approve(routerAddress, bought)).wait();
        await (await router.connect(user).swapExactTokensForTokensSupportingFeeOnTransferTokens(
          bought, 1, [d.nano, d.external.wbnb], await user.getAddress(), await deadline()
        )).wait();
        canonicalSwapTransactions += 2;
      }
    }
    console.log(label + ": 57 taxed buy/sell round trips completed.");
    await advance(300);
  }
  const nanoTreasuryAfterTrades = await nano.balanceOf(d.treasury);
  let canonicalNANOProtocolTax = nanoTreasuryAfterTrades - nanoTreasuryBeforeTrades;

  // The deployed protocol grants 500 promotional launches, capped at two per creator.
  // This 200-launch simulation therefore uses 100 distinct creator identities twice each.
  const promoWallets = Array.from({ length: 100 }, () => ethers.Wallet.createRandom().connect(ethers.provider));
  for (const promoWallet of promoWallets) {
    const fundingTx = await admin.sendTransaction({ to: promoWallet.address, value: E("0.1") });
    await fundingTx.wait();
  }
  const launched = [];
  let paidCurveFees = 0n;
  for (let index = 1; index <= 200; index++) {
    const signer = promoWallets[Math.floor((index - 1) / 2)];
    const promo = index <= 500;
    const selectedDexMask = index <= 70 ? 1 : (index <= 140 ? 3 : 7);
    const tx = await launchpad.connect(signer).createTokenWithDexSelection(
      "NanoSim " + index, "NS" + index, E("1000000000"), 100, 100, 0, selectedDexMask,
      { value: 0n }
    );
    const receipt = await tx.wait();
    const event = receipt.logs.map((log) => {
      try { return launchpad.interface.parseLog(log); } catch { return null; }
    }).find((x) => x && x.name === "CurveCreated");
    if (!event) throw new Error("Missing CurveCreated event for launch " + index);
    launched.push({ index, promo, token: event.args.token, curve: event.args.curve, selectedDexMask });
    if (index % 10 === 0) console.log("Launched " + index + "/200 tokens; DEX mask " + selectedDexMask + ".");
  }

  const dashboardPublicDir = path.join(root, "apps/admin-dashboard/public");
  fs.mkdirSync(dashboardPublicDir, { recursive: true });
  const dashboardManifestPath = path.join(dashboardPublicDir, "deployedAddresses.json");
  fs.writeFileSync(dashboardManifestPath, JSON.stringify({ ...d, curveAddresses: launched.map((item) => item.curve) }, null, 2) + "\n");
  console.log("Wrote dashboard deployment manifest:", dashboardManifestPath);

  // Graduate every public token; promo launches retain 0% curve fee and all launches pay $50 migration fee.
  let paidMigrationFees = 0n;
  const publicTokenPairs = [];
  const adapterAddresses = [d.adapters.nano, d.adapters.pancakeswap, d.adapters.biswap];
  const routerAddresses = [d.routers.nano, d.routers.pancakeswap, d.routers.biswap];
  let launchpadSniperBuys = 0;
  for (const item of launched) {
    const curve = await at("NanoBondingCurve", item.curve);
    const sniper = users[(item.index % (users.length - 1)) + 1];
    const sniperReceipt = await (await curve.connect(sniper).buyFor(await sniper.getAddress(), 0, { value: E("0.00001") })).wait();
    if (!sniperReceipt || sniperReceipt.status !== 1) throw new Error("Launchpad sniper buy failed for token " + item.index);
    launchpadSniperBuys++;
    // Let the five-block anti-snipe window expire before the large public graduation buy.
    await ethers.provider.send("hardhat_mine", ["0x5"]);
    const expectedBps = item.promo ? 0n : 25n;
    const migrationFee = await curve.migrationFeeWei();
    if (await curve.curveFeeBps() !== expectedBps || migrationFee !== E("0.025")) {
      throw new Error("Unexpected launch fee configuration at index " + item.index);
    }
    const requiredNet = E("24") - await curve.reserveWei();
    const gross = ceilDiv(requiredNet * 10000n, 10000n - expectedBps);
    const receipt = await (await curve.connect(users[(item.index - 1) % users.length]).buyFor(d.treasury, 0, { value: gross })).wait();
    if (!(await curve.graduated())) throw new Error("Curve failed to graduate at index " + item.index);
    for (const log of receipt.logs) {
      try { const parsed = curve.interface.parseLog(log); if (parsed && parsed.name === "Bought") paidCurveFees += parsed.args.fee; } catch {}
    }
    const gradEvents = await curve.queryFilter(curve.filters.Graduated(), receipt.blockNumber, receipt.blockNumber);
    if (gradEvents.length !== 1) throw new Error("Missing exact Graduated receipt event for token " + item.index);
    paidMigrationFees += gradEvents[0].args.feeWei;
    const selected = [];
    for (let dex = 0; dex < 3; dex++) if ((item.selectedDexMask & (1 << dex)) !== 0) {
      const adapter = await ethers.getContractAt(["function pairForToken(address) view returns(address)"], adapterAddresses[dex]);
      const pair = await adapter.pairForToken(item.token);
      if (pair === ethers.ZeroAddress) throw new Error("Missing graduated pair for token " + item.index + " DEX " + dex);
      selected.push({ dex, pair, router: routerAddresses[dex] });
    }
    if (selected.length !== (item.selectedDexMask === 1 ? 1 : (item.selectedDexMask === 3 ? 2 : 3))) throw new Error("DEX cohort mismatch " + item.index);
    publicTokenPairs.push(...selected.map((x) => ({ ...x, item, wave: item.index <= 70 ? "Asia" : (item.index <= 140 ? "Europe-MENA" : "Americas") })));
  }
  if (publicTokenPairs.length !== 390) throw new Error("Expected 390 graduated public-token DEX pairs, got " + publicTokenPairs.length);
  const cohortCounts = { oneDex: launched.filter(x => x.selectedDexMask === 1).length, twoDex: launched.filter(x => x.selectedDexMask === 3).length, threeDex: launched.filter(x => x.selectedDexMask === 7).length };
  if (cohortCounts.oneDex !== 70 || cohortCounts.twoDex !== 70 || cohortCounts.threeDex !== 60) throw new Error("70/70/60 launch cohort mismatch");
  paidCurveFees = 0n;
  for (const item of launched) {
    const curve = await at("NanoBondingCurve", item.curve);
    const buys = await curve.queryFilter(curve.filters.Bought(), lifecycleStartBlock, "latest");
    for (const event of buys) paidCurveFees += event.args.fee;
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

  // V3 singleton pools, multi-asset swaps and flash-loan fee settlement.
  const v3LedgerStartBlock = await ethers.provider.getBlockNumber();
  const v3DevBefore = await treasury.devAccruedWbnb();
  const v3EcoBefore = await treasury.ecosystemAccruedWbnb();
  const v3Pool = await at("NanoV3SingletonPool", d.v3.singletonPool);
  const v3Derivatives = await at("NanoV3DerivativesAndIntents", d.v3.derivativesAndIntents);
  const v3Yield = await at("NanoV3YieldAndSocialEngine", d.v3.yieldAndSocialEngine);
  const v3PoolId = BigInt(d.v3.poolIds.usdtWbnb);
  await (await usdt.connect(admin).mint(await admin.getAddress(), usd(1000))).wait();
  await (await wbnb.connect(admin).approve(await v3Pool.getAddress(), E("0.2"))).wait();
  await (await usdt.connect(admin).approve(await v3Pool.getAddress(), usd(400))).wait();
  await (await v3Pool.addLiquidity(v3PoolId, E("0.2"), usd(400))).wait();
  let v3SwapCount = 0;
  for (let i = 1; i < users.length; i++) {
    const user = users[i];
    await (await wbnb.connect(user).approve(await v3Pool.getAddress(), E("0.002"))).wait();
    await (await v3Pool.connect(user).swapExactInput(v3PoolId, true, E("0.001"), 1, await user.getAddress())).wait();
    await (await usdt.connect(user).approve(await v3Pool.getAddress(), usd(1))).wait();
    await (await v3Pool.connect(user).swapExactInput(v3PoolId, false, usd(1), 1, await user.getAddress())).wait();
    v3SwapCount += 2;
    if (i % 5 === 0) await advance(60);
  }
  const FlashReceiver = await ethers.getContractFactory("NanoV3FlashLoanTestReceiver");
  const flashReceiver = await FlashReceiver.deploy(await v3Pool.getAddress()); await flashReceiver.waitForDeployment();
  await (await wbnb.connect(admin).transfer(await flashReceiver.getAddress(), E("0.01"))).wait();
  await (await flashReceiver.borrow(d.external.wbnb, E("0.01"))).wait();

  // Perpetual sub-account collateral, signed solver intent, and paced TWAP whale slices.
  const trader = users[1];
  await (await wbnb.connect(trader).approve(await v3Derivatives.getAddress(), E("0.2"))).wait();
  await (await v3Derivatives.connect(trader).depositMargin(7, E("0.1"))).wait();
  const perpTx = await v3Derivatives.connect(trader).openPerp(7, E("0.2"), 5, true);
  const perpReceipt = await perpTx.wait();
  const accountKey = await v3Derivatives.accountKey(await trader.getAddress(), 7);
  const perpKey = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["bytes32","uint256","uint128"],[accountKey,perpReceipt.blockNumber,E("0.2")]));
  await (await v3Derivatives.connect(admin).closePerp(perpKey, 0)).wait();
  await (await v3Derivatives.connect(trader).withdrawMargin(7, E("0.04"))).wait();
  await (await usdt.connect(trader).approve(await v3Derivatives.getAddress(), usd(30))).wait();
  const whaleId = await v3Derivatives.connect(trader).createWhaleOrder.staticCall(d.external.usdt, await users[2].getAddress(), usd(30), 3, 300);
  await (await v3Derivatives.connect(trader).createWhaleOrder(d.external.usdt, await users[2].getAddress(), usd(30), 3, 300)).wait();
  for (let slice = 0; slice < 3; slice++) { await advance(300); await (await v3Derivatives.executeWhaleSlice(whaleId)).wait(); }

  // V3 ALM deposits, vesting escrow, five-minute prediction pool and Dutch liquidation auction.
  const vaultId = await v3Yield.createAlmVault.staticCall(d.external.usdt);
  await (await v3Yield.createAlmVault(d.external.usdt)).wait();
  await (await usdt.connect(trader).approve(await v3Yield.getAddress(), usd(50))).wait();
  await (await v3Yield.connect(trader).depositAlm(vaultId, usd(50))).wait();
  await (await usdt.connect(trader).approve(await v3Yield.getAddress(), usd(5))).wait();
  const escrowUnlock = BigInt((await ethers.provider.getBlock("latest")).timestamp + 300);
  const escrowId = await v3Yield.connect(trader).createVestingEscrow.staticCall(await users[2].getAddress(), d.external.usdt, usd(5), escrowUnlock, escrowUnlock + 3600n);
  await (await v3Yield.connect(trader).createVestingEscrow(await users[2].getAddress(), d.external.usdt, usd(5), escrowUnlock, escrowUnlock + 3600n)).wait();
  const predictionClose = BigInt((await ethers.provider.getBlock("latest")).timestamp + 600);
  const predictionId = await v3Yield.createPrediction.staticCall(predictionClose);
  await (await v3Yield.createPrediction(predictionClose)).wait();
  await (await usdt.connect(trader).approve(await v3Yield.getAddress(), usd(10))).wait();
  await (await v3Yield.connect(trader).stakePrediction(predictionId, true, usd(10))).wait();
  await advance(600); await (await v3Yield.settlePrediction(predictionId, 1)).wait();
  await (await v3Yield.connect(trader).claimPrediction(predictionId)).wait();
  await (await usdt.connect(trader).approve(await v3Yield.getAddress(), usd(10))).wait();
  const auctionId = await v3Yield.connect(trader).createLiquidationAuction.staticCall(d.external.usdt, usd(10), E("0.005"), E("0.002"), 900);
  await (await v3Yield.connect(trader).createLiquidationAuction(d.external.usdt, usd(10), E("0.005"), E("0.002"), 900)).wait();
  await (await wbnb.connect(users[3]).approve(await v3Yield.getAddress(), E("0.01"))).wait();
  await (await v3Yield.connect(users[3]).takeAuction(auctionId)).wait();
  await advance(300); await (await v3Yield.connect(users[2]).releaseVesting(escrowId)).wait();

  // New V3 vault accounting: funded yield compounding, transferable PT/YT, and funding ledger.
  await (await usdt.connect(admin).approve(await v3Yield.getAddress(), usd(20))).wait();
  await (await v3Yield.recordAlmYield(vaultId, usd(5))).wait();
  await (await v3Yield.compoundAlmYield(vaultId)).wait();
  await (await usdt.connect(trader).approve(await v3Yield.getAddress(), usd(10))).wait();
  await (await v3Yield.connect(trader).mintPtYt(vaultId, usd(10))).wait();
  await (await v3Yield.connect(trader).transferPt(vaultId, await users[4].getAddress(), usd(10))).wait();
  await (await v3Yield.connect(trader).transferYt(vaultId, await users[4].getAddress(), usd(10))).wait();
  await (await v3Yield.connect(users[4]).redeemPtYt(vaultId, usd(10))).wait();
  const deltaVault = await v3Yield.createAlmVault.staticCall(d.external.wbnb);
  await (await v3Yield.createAlmVault(d.external.wbnb)).wait();
  await (await wbnb.connect(admin).approve(await v3Yield.getAddress(), E("0.2"))).wait();
  await (await v3Yield.depositAlm(deltaVault, E("0.1"))).wait();
  await (await v3Yield.rebalanceDeltaNeutral(deltaVault, E("0.01"))).wait();

  // Health-factor checked liquidation: only an account marked below 1.0x is eligible.
  await (await v3Yield.setAccountHealthFactor(await trader.getAddress(), 8000)).wait();
  await (await usdt.connect(trader).approve(await v3Yield.getAddress(), usd(5))).wait();
  const hfAuction = await v3Yield.connect(trader).createHealthFactorLiquidationAuction.staticCall(
    d.external.usdt, usd(5), E("0.005"), E("0.002"), 600
  );
  await (await v3Yield.connect(trader).createHealthFactorLiquidationAuction(
    d.external.usdt, usd(5), E("0.005"), E("0.002"), 600
  )).wait();
  await (await wbnb.connect(users[3]).approve(await v3Yield.getAddress(), E("0.01"))).wait();
  await (await v3Yield.connect(users[3]).takeAuction(hfAuction)).wait();

  // Funded permissionless buyback settlement; $NANO is burned and WBNB fee is credited.
  await (await nano.connect(trader).approve(await v3Yield.getAddress(), E("1"))).wait();
  const buybackDeadline = BigInt((await ethers.provider.getBlock("latest")).timestamp + 300);
  const buybackId = await v3Yield.connect(trader).createBuybackAuction.staticCall(d.nano, E("1"), buybackDeadline);
  await (await v3Yield.connect(trader).createBuybackAuction(d.nano, E("1"), buybackDeadline)).wait();
  await (await wbnb.connect(admin).approve(await v3Yield.getAddress(), E("0.05"))).wait();
  await (await v3Yield.fundBuybackAuction(buybackId, E("0.05"))).wait();
  await advance(300);
  await (await v3Yield.connect(users[6]).settleBuybackAuction(buybackId)).wait();

  // EIP-712 cross-chain bridge release requires two distinct authorized relayers.
  const bridgeExpiry = BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600);
  const bridgeDestination = ethers.id("nano-sim-destination-chain");
  await (await usdt.connect(trader).approve(await v3Yield.getAddress(), usd(10))).wait();
  const bridgeId = await v3Yield.connect(trader).createBridgeEscrow.staticCall(
    await users[2].getAddress(), bridgeDestination, d.external.usdt, usd(10), bridgeExpiry
  );
  await (await v3Yield.connect(trader).createBridgeEscrow(
    await users[2].getAddress(), bridgeDestination, d.external.usdt, usd(10), bridgeExpiry
  )).wait();
  const relayers = [users[5], users[6]];
  for (const relayer of relayers) await (await v3Yield.setRelayer(await relayer.getAddress(), true)).wait();
  const bridgeDomain = { name: "NanoSwap V3 Bridge", version: "1", chainId: (await ethers.provider.getNetwork()).chainId, verifyingContract: await v3Yield.getAddress() };
  const bridgeTypes = { BridgeRelease: [
    { name: "escrowId", type: "uint256" }, { name: "sender", type: "address" }, { name: "recipient", type: "address" },
    { name: "destination", type: "bytes32" }, { name: "asset", type: "address" }, { name: "amount", type: "uint128" },
    { name: "expiry", type: "uint64" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }
  ] };
  const bridgeValue = { escrowId: bridgeId, sender: await trader.getAddress(), recipient: await users[2].getAddress(),
    destination: bridgeDestination, asset: d.external.usdt, amount: usd(10), expiry: bridgeExpiry,
    chainId: (await ethers.provider.getNetwork()).chainId, verifyingContract: await v3Yield.getAddress() };
  const bridgeSigs = await Promise.all(relayers.map(async (relayer) => ({
    address: await relayer.getAddress(), signature: await relayer.signTypedData(bridgeDomain, bridgeTypes, bridgeValue)
  })));
  bridgeSigs.sort((a, b) => a.address.toLowerCase().localeCompare(b.address.toLowerCase()));
  await (await v3Yield.completeBridgeEscrowWithAttestations(bridgeId, bridgeSigs.map((x) => x.signature))).wait();

  // Concurrent bot deposits use independent signers and exercise shared vault accounting.
  await Promise.all(users.slice(7, 17).map(async (user) => {
    await (await usdt.connect(user).approve(await v3Yield.getAddress(), usd(2))).wait();
    return v3Yield.connect(user).depositAlm(vaultId, usd(1));
  }).map(async (txPromise) => { const tx = await txPromise; await tx.wait(); }));

  // Gas comparison: singleton multi-hop estimate against standard two-pair router estimate.
  try {
    // Replenish balanced depth after V3 activity before measuring the multi-hop gas path.
    await (await wbnb.connect(admin).deposit({ value: E("0.2") })).wait();
    await (await usdt.connect(admin).mint(await admin.getAddress(), usd(400))).wait();
    await (await wbnb.connect(admin).approve(await v3Pool.getAddress(), E("0.2"))).wait();
    await (await usdt.connect(admin).approve(await v3Pool.getAddress(), usd(400))).wait();
    await (await v3Pool.addLiquidity(v3PoolId, E("0.2"), usd(400))).wait();
    await (await wbnb.connect(admin).approve(await v3Pool.getAddress(), E("0.01"))).wait();
    const singletonGas = await v3Pool.multiHopSwap.estimateGas([v3PoolId, v3PoolId], [true, false], E("0.001"), 1, await admin.getAddress());
    const standardRouter = await at("NanoDexRouter", d.routers.nano);
    await (await wbnb.connect(admin).approve(d.routers.nano, E("0.01"))).wait();
    const standardGas = await standardRouter.swapExactTokensForTokens.estimateGas(
      E("0.001"), 1, [d.external.wbnb, d.external.usdt, d.external.wbnb], await admin.getAddress(), await deadline()
    );
    console.log("Gas benchmark (estimate): singleton multi-hop", singletonGas.toString(), "vs standard multi-pair", standardGas.toString(),
      "; savings bps", (((standardGas - singletonGas) * 10000n) / standardGas).toString());
  } catch (error) {
    console.log("Gas benchmark unavailable on this deployment manifest:", error.shortMessage || error.message);
  }

  // EIP-712 RFQ solver fill with maker nonce protection and WBNB fee settlement.
  await (await usdt.connect(trader).approve(await v3Derivatives.getAddress(), usd(10))).wait();
  await (await wbnb.connect(admin).approve(await v3Derivatives.getAddress(), E("2"))).wait();
  const rfqDeadline = BigInt((await ethers.provider.getBlock("latest")).timestamp + 600);
  const rfqChainId = (await ethers.provider.getNetwork()).chainId;
  const rfqDomain = { name: "NanoSwap V3 RFQ", version: "1", chainId: rfqChainId, verifyingContract: await v3Derivatives.getAddress() };
  const rfqTypes = { RfqIntent: [
    { name: "maker", type: "address" }, { name: "tokenIn", type: "address" }, { name: "tokenOut", type: "address" },
    { name: "amountIn", type: "uint128" }, { name: "minOut", type: "uint128" }, { name: "minSolverOut", type: "uint128" },
    { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }, { name: "chainId", type: "uint256" },
    { name: "verifyingContract", type: "address" }
  ] };
  const rfqValue = { maker: await trader.getAddress(), tokenIn: d.external.usdt, tokenOut: d.external.wbnb,
    amountIn: usd(10), minOut: E("0.009"), minSolverOut: E("0.01"), nonce: 9001, deadline: rfqDeadline,
    chainId: rfqChainId, verifyingContract: await v3Derivatives.getAddress() };
  const rfqSignature = await trader.signTypedData(rfqDomain, rfqTypes, rfqValue);
  await (await v3Derivatives.fillSignedRfqIntent(
    rfqValue.maker, rfqValue.tokenIn, rfqValue.tokenOut, rfqValue.amountIn, rfqValue.minOut,
    rfqValue.minSolverOut, rfqValue.nonce, rfqDeadline, rfqSignature, E("0.011")
  )).wait();

  // WBNB-denominated V3 fees are already credited by each fee-producing module.
  console.log("V3 singleton swaps:", v3SwapCount, "; flash loans: 1; perp opens: 1; TWAP slices: 3; ALM deposits: 1; predictions settled: 1; Dutch auctions filled: 1.");
  console.log("V3 WBNB ledger credits: developer", ethers.formatEther((await treasury.devAccruedWbnb())-v3DevBefore), "WBNB; ecosystem", ethers.formatEther((await treasury.ecosystemAccruedWbnb())-v3EcoBefore), "WBNB.");
  const v3FeeSources = new Set([d.v3.singletonPool, d.v3.derivativesAndIntents, d.v3.yieldAndSocialEngine].map((address) => address.toLowerCase()));
  const v3LedgerCredits = await treasury.queryFilter(treasury.filters.LedgerCredited(), v3LedgerStartBlock, "latest");
  const v3FeeWbnb = v3LedgerCredits.reduce((total, event) => v3FeeSources.has(event.args.source.toLowerCase()) ? total + event.args.wbnbReceived : total, 0n);

  // Explicitly cross the $250 ecosystem threshold and $10k developer threshold.
  await (await users[0].sendTransaction({ to: d.treasury, value: E("0.5") })).wait();
  const accruedDev = await treasury.devAccruedWbnb();
  const devThresholdWbnb = E("10000") * E("1") / oraclePriceE18;
  if (accruedDev < devThresholdWbnb) {
    await (await users[0].sendTransaction({ to: d.treasury, value: (devThresholdWbnb - accruedDev) * 2n })).wait();
  }
  await advance(3600);
  await (await treasury.connect(users[1]).checkAndSweep()).wait();

  // Isolated NanoMMVault strategies for canonical NANO and two graduated public tokens.
  const botTokens = [
    { label: "Canonical $NANO", token: d.nano },
    ...launched.filter((item) => item.selectedDexMask === 7).slice(0, 2).map((item) => ({ label: "Public token #" + item.index, token: item.token })),
  ];
  const botMetrics = [];
  const creatorSuite = await at("NanoCreatorSuite", d.ecosystem.creatorSuite);
  const lifetimeLicenseFee = await creatorSuite.feeInWei(2500n * 10n ** 8n);
  await (await creatorSuite.connect(admin).purchaseBotSourceLicense({ value: lifetimeLicenseFee })).wait();
  const pancakeBotRouter = await at("NanoDexRouter", d.routers.pancakeswap);
  const mmVaultWbnbBeforeStrategies = await wbnb.balanceOf(await mmVault.getAddress());
  await (await wbnb.connect(admin).deposit({ value: E("0.8") })).wait();
  for (let index = 0; index < botTokens.length; index++) {
    const item = botTokens[index];
    const allocation = E("0.003") + BigInt(index) * E("0.001");
    await (await creatorSuite.connect(admin).registerBotStrategy(item.token)).wait();
    await (await mmVault.connect(admin).configureStrategy(item.token, true)).wait();
    await (await wbnb.connect(admin).deposit({ value: allocation })).wait();
    await (await wbnb.connect(admin).approve(await mmVault.getAddress(), allocation)).wait();
    await (await mmVault.connect(admin).depositStrategy(item.token, allocation, 0)).wait();
    const beforeLedger = await mmVault.strategies(await admin.getAddress(), item.token);
    if (beforeLedger.wbnbBalance !== allocation) throw new Error("NanoMMVault WBNB funding mismatch for " + item.label);
    let mode = "heartbeat";
    if (index > 0) {
      // Raise PancakeSwap's local price, then buy on NanoSwap and sell into the stronger venue.
      const priceImpactBuy = E("0.4");
      await (await wbnb.connect(admin).approve(d.routers.pancakeswap, priceImpactBuy)).wait();
      await (await pancakeBotRouter.connect(admin).swapExactTokensForTokens(
        priceImpactBuy, 1, [d.external.wbnb, item.token], d.treasury, await deadline()
      )).wait();
      mode = "arbitrage";
    }
    await (await mmVault.connect(admin).executeStrategyTrade(
      await admin.getAddress(), item.token, d.routers.nano, true, allocation, 0
    )).wait();
    const boughtLedger = await mmVault.strategies(await admin.getAddress(), item.token);
    if (boughtLedger.tokenInventory === 0n || boughtLedger.wbnbBalance !== 0n) throw new Error("NanoMMVault isolated buy failed for " + item.label);
    const sellRouter = index === 0 ? d.routers.nano : d.routers.pancakeswap;
    const minProfit = index === 0 ? 0n : E("0.00001");
    await (await mmVault.connect(admin).executeStrategyTrade(
      await admin.getAddress(), item.token, sellRouter, false, boughtLedger.tokenInventory, minProfit
    )).wait();
    const finalLedger = await mmVault.strategies(await admin.getAddress(), item.token);
    if (finalLedger.tokenInventory !== 0n || finalLedger.wbnbBalance === 0n) throw new Error("NanoMMVault reserve retention failed for " + item.label);
    if (mode === "arbitrage" && finalLedger.wbnbBalance <= allocation + minProfit) throw new Error("NanoMMVault failed to retain verified arbitrage profit for " + item.label);
    botMetrics.push({ label: item.label, mode, token: item.token, allocated: allocation, wbnbReserve: finalLedger.wbnbBalance, assetReserve: finalLedger.tokenInventory, pnl: finalLedger.wbnbBalance - allocation });
  }
  const isolatedReserveSum = botMetrics.reduce((sum, item) => sum + item.wbnbReserve, 0n);
  const vaultWbnbBalance = await wbnb.balanceOf(await mmVault.getAddress());
  const vaultWbnbDelta = vaultWbnbBalance - mmVaultWbnbBeforeStrategies;
  // The splitter's ecosystem bucket can credit platform WBNB to NanoMMVault during DEX trades.
  // Keep that protocol reserve separate from customer liabilities; only fail if physical assets fall below ledgers.
  if (vaultWbnbDelta < isolatedReserveSum) throw new Error("NanoMMVault physical WBNB is below the sum of isolated user/token liabilities");
  const platformReserveDelta = vaultWbnbDelta - isolatedReserveSum;
  console.log("NanoMMVault platform WBNB reserve delta (treasury bucket/fees):", ethers.formatEther(platformReserveDelta));
  for (const item of botTokens) if ((await mmVault.strategies(await admin.getAddress(), item.token)).tokenInventory !== 0n) throw new Error("Cross-token asset reserve contamination");
  console.log("NanoMMVault isolated token strategies:", botMetrics.length, "tokens; licensed user:", await admin.getAddress());
  for (const m of botMetrics) console.log("MMVAULT_TOKEN", m.label, m.mode, m.token, "WBNB reserve", ethers.formatEther(m.wbnbReserve), "asset reserve", ethers.formatEther(m.assetReserve), "realized P/L WBNB", ethers.formatEther(m.pnl));

  // Three regional waves. Each DEX pair receives a real taxed buy and sell; 30% extra pairs execute a second round trip.
  startTimestamp = (await ethers.provider.getBlock("latest")).timestamp;
  startBlock = await ethers.provider.getBlockNumber();
  const nanoDeadAtWaveStart = await nano.balanceOf(deadAddress);
  const nanoTreasuryBeforeWave = await nano.balanceOf(d.treasury);
  const publicTokenTaxBefore = new Map();
  const dead = "0x000000000000000000000000000000000000dEaD";
  for (const item of launched) { const token = await at("NanoCurveToken", item.token); publicTokenTaxBefore.set(item.token.toLowerCase(), { treasury: await token.balanceOf(d.treasury), dead: await token.balanceOf(dead) }); }
  const waveMetrics = [];
  for (const wave of ["Asia", "Europe-MENA", "Americas"]) {
    const wavePairs = publicTokenPairs.filter(x => x.wave === wave);
    const waveStart = await ethers.provider.getBlockNumber();
    let baseTx = 0; let boostTx = 0;
    const baseTxHashes = []; const boostTxHashes = []; const nanoTxHashes = [];
    for (let i = 0; i < wavePairs.length; i++) {
      const pairInfo = wavePairs[i]; const item = pairInfo.item;
      const user = users[(item.index + pairInfo.dex) % (users.length - 1) + 1];
      const token = await at("NanoCurveToken", item.token);
      const router = await at("NanoDexRouter", pairInfo.router);
      const trader = await user.getAddress();
      const amountIn = E("0.00005");
      const before = await token.balanceOf(trader);
      await (await wbnb.connect(user).approve(pairInfo.router, amountIn)).wait();
      const baseBuyReceipt = await (await router.connect(user).swapExactTokensForTokens(amountIn, 1, [d.external.wbnb, item.token], trader, await deadline())).wait();
      baseTxHashes.push(baseBuyReceipt.hash);
      const bought = (await token.balanceOf(trader)) - before;
      if (bought <= 0n) throw new Error("Taxed buy failed for public token " + item.index);
      await (await token.connect(user).approve(pairInfo.router, bought)).wait();
      const baseSellReceipt = await (await router.connect(user).swapExactTokensForTokensSupportingFeeOnTransferTokens(bought, 1, [item.token, d.external.wbnb], trader, await deadline())).wait();
      baseTxHashes.push(baseSellReceipt.hash);
      baseTx += 2;
      if (i % 10 < 3) {
        const boostBefore = await token.balanceOf(trader);
        await (await wbnb.connect(user).approve(pairInfo.router, amountIn)).wait();
        const boostBuyReceipt = await (await router.connect(user).swapExactTokensForTokens(amountIn, 1, [d.external.wbnb, item.token], trader, await deadline())).wait();
        boostTxHashes.push(boostBuyReceipt.hash);
        const boostBought = (await token.balanceOf(trader)) - boostBefore;
        await (await token.connect(user).approve(pairInfo.router, boostBought)).wait();
        const boostSellReceipt = await (await router.connect(user).swapExactTokensForTokensSupportingFeeOnTransferTokens(boostBought, 1, [item.token, d.external.wbnb], trader, await deadline())).wait();
        boostTxHashes.push(boostSellReceipt.hash);
        boostTx += 2;
      }
    }
    // Canonical NANO also trades on all three venues during every regional wave.
    let nanoWaveTx = 0;
    for (const [dexLabel, routerAddress] of venues) {
      const router = await at("NanoDexRouter", routerAddress);
      for (let u = 1; u <= 10; u++) {
        const user = users[u]; const trader = await user.getAddress(); const before = await nano.balanceOf(trader);
        await (await wbnb.connect(user).approve(routerAddress, E("0.001"))).wait();
        const nanoBuyReceipt = await (await router.connect(user).swapExactTokensForTokens(E("0.001"), 1, [d.external.wbnb, d.nano], trader, await deadline())).wait();
        nanoTxHashes.push(nanoBuyReceipt.hash);
        const bought = (await nano.balanceOf(trader)) - before;
        await (await nano.connect(user).approve(routerAddress, bought)).wait();
        const nanoSellReceipt = await (await router.connect(user).swapExactTokensForTokensSupportingFeeOnTransferTokens(bought, 1, [d.nano, d.external.wbnb], trader, await deadline())).wait();
        nanoTxHashes.push(nanoSellReceipt.hash);
        nanoWaveTx += 2;
      }
    }
    // Concurrent V2 MEV/SocialFi/Commerce and V3 singleton swaps in each regional wave.
    let v2WaveTx = 0; let v3WaveTx = 0;
    const waveUser = users[7];
    await (await usdt.connect(waveUser).approve(await defi.getAddress(), usd(10))).wait();
    await (await defi.connect(waveUser).submitMevBid(await users[0].getAddress(), usd(10))).wait(); v2WaveTx++;
    await (await usdt.connect(waveUser).approve(await social.getAddress(), usd(20))).wait();
    await (await social.connect(waveUser).createSocialLaunch(ethers.id("regional-social-" + wave))).wait(); v2WaveTx++;
    const waveV3User = users[8];
    await (await wbnb.connect(waveV3User).approve(await v3Pool.getAddress(), E("0.002"))).wait();
    await (await v3Pool.connect(waveV3User).swapExactInput(v3PoolId, true, E("0.001"), 1, await waveV3User.getAddress())).wait(); v3WaveTx++;
    await (await usdt.connect(waveV3User).approve(await v3Pool.getAddress(), usd(2))).wait();
    await (await v3Pool.connect(waveV3User).swapExactInput(v3PoolId, false, usd(1), 1, await waveV3User.getAddress())).wait(); v3WaveTx++;
    // Ecosystem buyback execution: fund and settle a V3 NANO buyback auction during this wave.
    const buybackUser = users[9];
    await (await nano.connect(admin).transfer(await buybackUser.getAddress(), E("1"))).wait();
    await (await nano.connect(buybackUser).approve(await v3Yield.getAddress(), E("1"))).wait();
    const waveBuybackDeadline = BigInt((await ethers.provider.getBlock("latest")).timestamp + 300);
    const waveBuybackId = await v3Yield.connect(buybackUser).createBuybackAuction.staticCall(d.nano, E("1"), waveBuybackDeadline);
    await (await v3Yield.connect(buybackUser).createBuybackAuction(d.nano, E("1"), waveBuybackDeadline)).wait();
    await (await wbnb.connect(admin).approve(await v3Yield.getAddress(), E("0.005"))).wait();
    await (await v3Yield.fundBuybackAuction(waveBuybackId, E("0.005"))).wait();
    await advance(301);
    await (await v3Yield.connect(users[10]).settleBuybackAuction(waveBuybackId)).wait();
    const waveEnd = await ethers.provider.getBlockNumber();
    waveMetrics.push({ name: wave, pairs: wavePairs.length, baseTx, boostTx, nanoTx: nanoWaveTx, v2Tx: v2WaveTx, v3Tx: v3WaveTx, buybackTx: 4, baseTxHashes, boostTxHashes, nanoTxHashes, startBlock: waveStart, endBlock: waveEnd });
    console.log("GLOBAL_WAVE", wave, "pairs", wavePairs.length, "base tx", baseTx, "post-liquidity +30% tx", boostTx);
    await advance(8 * 3600 - 301);
  }


  v3FeeWbnb = ((await treasury.devAccruedWbnb()) - v3DevBefore) + ((await treasury.ecosystemAccruedWbnb()) - v3EcoBefore);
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

  // Exact WBNB-denominated volume and V1 pair fees from on-chain Swap events across all three routers.
  let totalWbnbVolume = 0n; let v1FeesWbnb = 0n; let wbnbPairSwapCount = 0;
  const wbnbAddress = d.external.wbnb.toLowerCase();
  for (const routerAddress of [d.routers.nano, d.routers.pancakeswap, d.routers.biswap]) {
    const router = await at("NanoDexRouter", routerAddress);
    const factory = await at("NanoDexFactory", await router.factory());
    const pairCount = Number(await factory.allPairsLength());
    for (let i = 0; i < pairCount; i++) {
      const pair = await at("NanoDexPair", await factory.allPairs(i));
      const token0 = (await pair.token0()).toLowerCase(); const token1 = (await pair.token1()).toLowerCase();
      if (token0 !== wbnbAddress && token1 !== wbnbAddress) continue;
      const swaps = await pair.queryFilter(pair.filters.Swap(), startBlock, "latest");
      for (const event of swaps) {
        if (event.args.input.toLowerCase() === wbnbAddress) { totalWbnbVolume += event.args.amountIn; v1FeesWbnb += event.args.fee; }
        else { totalWbnbVolume += event.args.amountOut; const netTokenIn = event.args.amountIn - event.args.fee; if (netTokenIn > 0n) v1FeesWbnb += event.args.fee * event.args.amountOut / netTokenIn; }
        wbnbPairSwapCount++;
      }
    }
  }
  // Receipt-derived baseline vs. post-liquidity +30% volume, split by regional wave.
  const baseHashSet = new Set(waveMetrics.flatMap(x => x.baseTxHashes));
  const boostHashSet = new Set(waveMetrics.flatMap(x => x.boostTxHashes));
  const nanoHashSet = new Set(waveMetrics.flatMap(x => x.nanoTxHashes));
  let baselinePublicWbnbVolume = 0n; let boostPublicWbnbVolume = 0n; let waveNanoWbnbVolume = 0n;
  const waveVolumeRows = [];
  for (const wm of waveMetrics) {
    let volume = 0n; let swaps = 0;
    for (const routerAddress of [d.routers.nano, d.routers.pancakeswap, d.routers.biswap]) {
      const router = await at("NanoDexRouter", routerAddress);
      const factory = await at("NanoDexFactory", await router.factory());
      for (let i = 0; i < Number(await factory.allPairsLength()); i++) {
        const pair = await at("NanoDexPair", await factory.allPairs(i));
        const t0 = (await pair.token0()).toLowerCase(); const t1 = (await pair.token1()).toLowerCase();
        if (t0 !== wbnbAddress && t1 !== wbnbAddress) continue;
        const events = await pair.queryFilter(pair.filters.Swap(), wm.startBlock, wm.endBlock);
        for (const event of events) {
          const amount = event.args.input.toLowerCase() === wbnbAddress ? event.args.amountIn : event.args.amountOut;
          volume += amount; swaps++;
          const hash = event.transactionHash;
          if (baseHashSet.has(hash)) baselinePublicWbnbVolume += amount;
          else if (boostHashSet.has(hash)) boostPublicWbnbVolume += amount;
          else if (nanoHashSet.has(hash)) waveNanoWbnbVolume += amount;
        }
      }
    }
    const v3WaveEvents = await v3Pool.queryFilter(v3Pool.filters.Swap(), wm.startBlock, wm.endBlock);
    let v3WaveVolume = 0n;
    for (const event of v3WaveEvents) v3WaveVolume += event.args.wbnbForToken ? event.args.amountIn : event.args.amountOut;
    waveVolumeRows.push({ name: wm.name, volume, swaps, v3Volume: v3WaveVolume, v3Swaps: v3WaveEvents.length, baseTx: wm.baseTx, boostTx: wm.boostTx, nanoTx: wm.nanoTx });
  }
  const v3WaveWbnbVolume = waveVolumeRows.reduce((sum, row) => sum + row.v3Volume, 0n);
  const v3WaveSwapCount = waveVolumeRows.reduce((sum, row) => sum + row.v3Swaps, 0);
  const v2WaveTransactionCount = waveMetrics.reduce((sum, row) => sum + row.v2Tx, 0);
  const v3WaveTransactionCount = waveMetrics.reduce((sum, row) => sum + row.v3Tx, 0);
  const buybackWaveTransactionCount = waveMetrics.reduce((sum, row) => sum + row.buybackTx, 0);
  const totalWaveTransactions = wbnbPairSwapCount + v3WaveSwapCount + v2WaveTransactionCount + buybackWaveTransactionCount;
  const publicBoostBps = baselinePublicWbnbVolume > 0n ? boostPublicWbnbVolume * 10000n / baselinePublicWbnbVolume : 0n;
  if (publicBoostBps < 2900n || publicBoostBps > 3100n) throw new Error("Measured public-token post-injection volume uplift outside 30% tolerance: " + publicBoostBps);

  // Exact tax accounting: retained token balance plus splitter LedgerCredited conversions.
  const publicDexTax = [0,1,2].map(() => ({ protocol: 0n, creator: 0n, gross: 0n, treasury: 0n, converted: 0n, retained: 0n, wbnbReceived: 0n, events: 0 }));
  const publicPairMeta = new Map(publicTokenPairs.map(x => [x.pair.toLowerCase(), x]));
  let publicTokenBurns = 0n; let publicTreasuryTaxTotal = 0n; let publicGrossTaxTotal = 0n;
  let publicTaxEventCount = 0; let publicTaxConvertedWbnb = 0n; let publicTaxRetainedTokens = 0n;
  const publicTaxByCohort = { oneDex: 0n, twoDex: 0n, threeDex: 0n };
  for (const item of launched) {
    const token = await at("NanoCurveToken", item.token);
    const before = publicTokenTaxBefore.get(item.token.toLowerCase());
    const expectedPairCount = item.selectedDexMask === 1 ? 1 : (item.selectedDexMask === 3 ? 2 : 3);
    const activePairCount = Number(await token.activeDexPairCount());
    if (activePairCount !== expectedPairCount) throw new Error("Active DEX pair count mismatch for token " + item.index + ": " + activePairCount + " vs " + expectedPairCount);
    const events = await token.queryFilter(token.filters.TradingTaxCollected(), startBlock, "latest");
    const taxEventByHash = new Map(events.map(x => [x.transactionHash, x]));
    const ledgerEvents = await treasury.queryFilter(treasury.filters.LedgerCredited(item.token, item.token), startBlock, "latest");
    let convertedForToken = 0n; let convertedWbnbForToken = 0n;
    for (const ledger of ledgerEvents) {
      const taxEvent = taxEventByHash.get(ledger.transactionHash);
      if (!taxEvent) throw new Error("Splitter ledger receipt has no matching taxed swap for token " + item.index);
      const pairMeta = publicPairMeta.get(taxEvent.args.pair.toLowerCase());
      if (!pairMeta) throw new Error("Splitter ledger receipt references unknown DEX pair for token " + item.index);
      const dex = pairMeta.dex;
      publicDexTax[dex].converted += ledger.args.amount; publicDexTax[dex].treasury += ledger.args.amount;
      publicDexTax[dex].wbnbReceived += ledger.args.wbnbReceived;
      convertedForToken += ledger.args.amount; convertedWbnbForToken += ledger.args.wbnbReceived;
    }
    for (const event of events) {
      const pairMeta = publicPairMeta.get(event.args.pair.toLowerCase());
      if (!pairMeta) throw new Error("Tax event references an unregistered DEX pair for token " + item.index);
      const protocol = event.args.protocolTax; const creatorTax = event.args.creatorTax;
      publicDexTax[pairMeta.dex].protocol += protocol; publicDexTax[pairMeta.dex].creator += creatorTax;
      publicDexTax[pairMeta.dex].gross += protocol + creatorTax; publicDexTax[pairMeta.dex].events++;
      publicGrossTaxTotal += protocol + creatorTax; publicTaxEventCount++;
    }
    const retainedBalanceDelta = (await token.balanceOf(d.treasury)) - before.treasury;
    if (retainedBalanceDelta < 0n) throw new Error("Treasury token balance decreased during tax accounting for token " + item.index);
    // NanoSwap's originating pair is locked during its swap, so its tax remains as token balance;
    // external DEX tax is converted to WBNB and recorded in LedgerCredited.
    publicDexTax[0].retained += retainedBalanceDelta; publicDexTax[0].treasury += retainedBalanceDelta;
    const routedForToken = convertedForToken + retainedBalanceDelta;
    publicTaxConvertedWbnb += convertedWbnbForToken; publicTaxRetainedTokens += retainedBalanceDelta;
    publicTreasuryTaxTotal += routedForToken;
    const dexCount = expectedPairCount;
    publicTaxByCohort[dexCount === 1 ? "oneDex" : (dexCount === 2 ? "twoDex" : "threeDex")] += routedForToken;
    publicTokenBurns += (await token.balanceOf(dead)) - before.dead;
  }
  const nanoLedgerEvents = await treasury.queryFilter(treasury.filters.LedgerCredited(d.nano, d.nano), startBlock, "latest");
  const nanoExternalTaxTokens = nanoLedgerEvents.reduce((sum, x) => sum + x.args.amount, 0n);
  const nanoExternalTaxWbnb = nanoLedgerEvents.reduce((sum, x) => sum + x.args.wbnbReceived, 0n);
  const nanoInternalTaxTokens = (await nano.balanceOf(d.treasury)) - nanoTreasuryBeforeWave;
  canonicalNANOProtocolTax = nanoInternalTaxTokens + nanoExternalTaxTokens;
  const nanoVaultBurnEvents = await nano.queryFilter(nano.filters.VaultBurned(), startBlock, "latest");
  const nanoVaultBurned = nanoVaultBurnEvents.reduce((sum, event) => sum + event.args.amount, 0n);
  const nanoDeadAtClose = await nano.balanceOf(deadAddress);
  const nanoDeadIncrease = nanoDeadAtClose - nanoDeadAtWaveStart;
  const nanoGraduationDeadBurn = nanoDeadAfterGraduation - nanoDeadAtStart;
  const nanoTotalRemovedFromCirculation = nanoDeadIncrease + nanoVaultBurned;
  const nanoSupplyAtClose = await nano.totalSupply();
  const nanoCirculatingAtClose = nanoSupplyAtClose - nanoDeadAtClose;
  const nanoRouter = await at("NanoDexRouter", d.routers.nano);
  const nanoFactory = await at("NanoDexFactory", await nanoRouter.factory());
  const nanoPairAddress = await nanoFactory.getPair(d.nano, d.external.wbnb);
  const nanoPair = await at("NanoDexPair", nanoPairAddress);
  const [r0, r1] = await nanoPair.getReserves();
  const nanoReserve = (await nanoPair.token0()).toLowerCase() === d.nano.toLowerCase() ? r0 : r1;
  const wbnbReserve = (await nanoPair.token0()).toLowerCase() === d.external.wbnb.toLowerCase() ? r0 : r1;
  const nanoClosePriceBnbE18 = wbnbReserve * E("1") / nanoReserve;
  const nanoStartPriceBnbE18 = E("1") * E("1") / E("1500000000");
  const nanoStartPriceUsdE18 = nanoStartPriceBnbE18 * oraclePriceE18 / E("1");
  const nanoGraduationPriceUsdE18 = canonicalGraduationPriceBnbE18 * oraclePriceE18 / E("1");
  const nanoClosePriceUsdE18 = nanoClosePriceBnbE18 * oraclePriceE18 / E("1");
  const nanoStartToCloseBps = nanoClosePriceBnbE18 * 10000n / nanoStartPriceBnbE18 - 10000n;
  const nanoGraduationToCloseBps = nanoClosePriceBnbE18 * 10000n / canonicalGraduationPriceBnbE18 - 10000n;
  const projectFundEvents = await migration.queryFilter(migration.filters.ProjectManagementFunded(), lifecycleStartBlock, "latest");
  const canonicalProjectPayoutBnb = projectFundEvents.reduce((sum, event) => sum + event.args.bnbAmount, 0n);
  const canonicalProjectPayoutUsdE8 = projectFundEvents.reduce((sum, event) => sum + event.args.usdValue, 0n);
  if (canonicalProjectPayoutUsdE8 !== 35_000n * 10n ** 18n) throw new Error("Canonical $35k graduation developer payout event missing or incorrect");
  const waveBaseTxTotal = waveMetrics.reduce((sum, x) => sum + x.baseTx, 0);
  const waveBoostTxTotal = waveMetrics.reduce((sum, x) => sum + x.boostTx, 0);
  const waveNanoTxTotal = waveMetrics.reduce((sum, x) => sum + x.nanoTx, 0);
  const publicTaxInternal = publicDexTax[0].treasury;
  const publicTaxExternal = publicDexTax[1].treasury + publicDexTax[2].treasury;
  const publicTaxProtocol = publicDexTax.reduce((sum, x) => sum + x.protocol, 0n);
  const publicTaxCreator = publicDexTax.reduce((sum, x) => sum + x.creator, 0n);
  const publicTaxActualTreasury = publicDexTax.reduce((sum, x) => sum + x.treasury, 0n);
  if (publicTaxActualTreasury !== publicTreasuryTaxTotal) throw new Error("Public-token tax aggregate mismatch");
  const sweepAllocations = [0n,0n,0n,0n];
  for (const event of sweepEvents) for (let i=0;i<4;i++) sweepAllocations[i] += event.args.allocations[i];
  const autoDevUsd = autoDevTotal * oraclePriceE18 / E("1");
  console.log("\n========== NANOSWAP 24-HOUR LOCAL SIMULATION ==========");
  console.log("Duration: 24 simulated hours; transaction signers: 20");
  console.log("Total WBNB-denominated V1 pair volume:", ethers.formatEther(totalWbnbVolume), "WBNB; swaps:", wbnbPairSwapCount);
  console.log("V1 total pair fees (WBNB-equivalent; includes token-input sells):", ethers.formatEther(v1FeesWbnb), "WBNB");
  console.log("Public launches:", (await launchpad.totalCreated()).toString(), "(200 promo / 0 paid; 100 creators used twice each)");
  console.log("All public curve fees (Bought receipt events):", ethers.formatEther(paidCurveFees), "BNB");
  console.log("All public migration fees (Graduated receipt events):", ethers.formatEther(paidMigrationFees), "BNB ($7,500 at local $2,000/BNB oracle)");
  const canonicalDeveloperBnb = E("35000") * E("1") / oraclePriceE18;
  console.log("Canonical $NANO: $136k target / $35k dev (" + ethers.formatEther(canonicalDeveloperBnb) + " BNB) / $101k price-neutral tri-DEX LP (" + ethers.formatEther(target - canonicalDeveloperBnb) + " BNB)");
  console.log("Automatic developer payouts:", autoDev.length, "events;", ethers.formatEther(autoDevTotal), "WBNB total; USD:", ethers.formatEther(autoDevUsd));
  console.log("Ecosystem $250-threshold four-way sweeps:", sweepEvents.length, "events;", ethers.formatEther(sweepTotal), "WBNB total");
  console.log("Sweep allocations WBNB [MMVault, liquidity/buyback, Asia rebate, keeper gas]:", ...sweepAllocations.map((x) => ethers.formatEther(x)));
  console.log("NanoMMVault allocation:", ethers.formatEther(mmDelta), "WBNB");
  const isolatedBotReserveTotal = botMetrics.reduce((sum, item) => sum + item.wbnbReserve, 0n);
  console.log("NanoMMVault isolated bot reserve total:", ethers.formatEther(isolatedBotReserveTotal), "WBNB; token buckets:", botMetrics.length);
  console.log("NanoMMVault realized bot P/L total:", ethers.formatEther(botMetrics.reduce((sum, item) => sum + item.pnl, 0n)), "WBNB");
  console.log("Admin WBNB balance delta:", ethers.formatEther(adminDelta));
  console.log("Treasury WBNB balance delta:", ethers.formatEther(treasuryDelta));
  console.log("V2 USDT fee inflows:", ethers.formatUnits(v2UsdtFees, decimals), "USDT (DeFi MEV, SocialFi launches, Commerce SBTs).");
  console.log("V3 WBNB fee ledger total:", ethers.formatEther(v3FeeWbnb), "WBNB.");
  console.log("Launchpad sniper bot buys:", launchpadSniperBuys, "; DEX cohorts [1 / 2 / 3 DEX]:", cohortCounts.oneDex, "/", cohortCounts.twoDex, "/", cohortCounts.threeDex, "; graduated DEX pairs:", publicTokenPairs.length);
  console.log("Public-token taxed swap receipts: events", publicTaxEventCount, "; protocol tax", ethers.formatEther(publicTaxProtocol), "; creator tax", ethers.formatEther(publicTaxCreator), "; gross tax", ethers.formatEther(publicGrossTaxTotal), "tokens.");
  console.log("Public-token tax routed to NanoTreasurySplitter: NanoSwap/internal", ethers.formatEther(publicTaxInternal), "; PancakeSwap + Biswap/external", ethers.formatEther(publicTaxExternal), "; total", ethers.formatEther(publicTaxActualTreasury), "tokens; converted WBNB", ethers.formatEther(publicTaxConvertedWbnb), "; retained token tax", ethers.formatEther(publicTaxRetainedTokens), ".");
  console.log("Public-token treasury tax by DEX [NanoSwap, PancakeSwap, Biswap]:", ...publicDexTax.map(x => ethers.formatEther(x.treasury)));
  console.log("Public-token treasury tax by cohort [1 DEX, 2 DEX, 3 DEX]:", ethers.formatEther(publicTaxByCohort.oneDex), ethers.formatEther(publicTaxByCohort.twoDex), ethers.formatEther(publicTaxByCohort.threeDex));
  console.log("Public tokens permanently sent to dead address during 24h:", ethers.formatEther(publicTokenBurns), "(graduation dust is excluded by pre-wave baseline).");
  console.log("Canonical NANO 24h DEX tax: internal NanoSwap retained", ethers.formatEther(nanoInternalTaxTokens), "NANO; external Pancake/Biswap converted", ethers.formatEther(nanoExternalTaxTokens), "NANO ->", ethers.formatEther(nanoExternalTaxWbnb), "WBNB; total routed", ethers.formatEther(canonicalNANOProtocolTax), "NANO.");
  console.log("NANO graduation dead-address burn:", ethers.formatEther(nanoGraduationDeadBurn), "NANO; 24h VaultBurned receipts:", nanoVaultBurnEvents.length, "/", ethers.formatEther(nanoVaultBurned), "NANO; 24h buyback/dead-address increase", ethers.formatEther(nanoDeadIncrease), "NANO; total 24h removed from circulation", ethers.formatEther(nanoTotalRemovedFromCirculation), "NANO.");
  console.log("NANO supply start / close:", ethers.formatEther(nanoSupplyAtStart), "/", ethers.formatEther(nanoSupplyAtClose), "; circulating close:", ethers.formatEther(nanoCirculatingAtClose), "NANO.");
  console.log("NANO price USD: curve start", ethers.formatUnits(nanoStartPriceUsdE18, 18), "; graduation", ethers.formatUnits(nanoGraduationPriceUsdE18, 18), "; 24h close", ethers.formatUnits(nanoClosePriceUsdE18, 18), "; start-to-close gain", ethers.formatUnits(nanoStartToCloseBps, 2), "% ; graduation-to-close", ethers.formatUnits(nanoGraduationToCloseBps, 2), "%. ");
  console.log("24h public-token baseline / +30% post-liquidity tx:", waveBaseTxTotal, "/", waveBoostTxTotal, "; measured extra volume", ethers.formatEther(boostPublicWbnbVolume), "WBNB vs baseline", ethers.formatEther(baselinePublicWbnbVolume), "WBNB; measured volume uplift", ethers.formatUnits(publicBoostBps, 2), "%.");
  console.log("24h canonical NANO wave transactions:", waveNanoTxTotal, "; NANO WBNB wave volume", ethers.formatEther(waveNanoWbnbVolume), "WBNB.");
  console.log("24h WBNB volume (V1 pairs + V3 singleton):", ethers.formatEther(totalWbnbVolume + v3WaveWbnbVolume), "WBNB; V1", ethers.formatEther(totalWbnbVolume), "; V3", ethers.formatEther(v3WaveWbnbVolume), "; total swap/operation transactions", totalWaveTransactions, ".");
  console.log("Five exercised bot archetypes: launchpad snipers", launchpadSniperBuys, "; Tri-DEX internal MMVault", botMetrics.length, "token buckets; RFQ solver fills 1 (maker-signed, relayer-paid); liquidation/Dutch keepers 2; TWAP/ALM keeper 3 whale slices + ALM compounding.");
  console.log("Gasless USDT Paymaster: no Paymaster contract exists in the current deployment inventory; RFQ solver fills are gas-sponsored but are not represented as Paymaster transactions.");
  for (const row of waveVolumeRows) { const wm = waveMetrics.find(x => x.name === row.name); console.log("WAVE_ECONOMICS", row.name, "V1 WBNB volume", ethers.formatEther(row.volume), "V3 WBNB volume", ethers.formatEther(row.v3Volume), "V1 swaps", row.swaps, "V3 swaps", row.v3Swaps, "public baseline tx", row.baseTx, "public +30% tx", row.boostTx, "NANO tx", row.nanoTx, "V2 tx", wm.v2Tx, "V3 tx", wm.v3Tx, "buyback tx", wm.buybackTx); }
  console.log("Canonical $35k graduation developer payout receipt:", ethers.formatEther(canonicalProjectPayoutBnb), "BNB / USD", ethers.formatUnits(canonicalProjectPayoutUsdE8, 18));
  console.log("Developer net payouts: graduation", ethers.formatEther(canonicalProjectPayoutBnb), "BNB + automatic", ethers.formatEther(autoDevTotal), "WBNB; automatic USD", ethers.formatEther(autoDevUsd));
  console.log("Ecosystem four-way allocations [MMVault, buyback/liquidity, Asia rebate, keeper gas] WBNB:", ...sweepAllocations.map(x => ethers.formatEther(x)));
  console.log("NanoMMVault isolated reserves:", ethers.formatEther(botMetrics.reduce((sum, x) => sum + x.allocated, 0n)), "WBNB; retained bot P/L", ethers.formatEther(botMetrics.reduce((sum, x) => sum + x.pnl, 0n)), "WBNB.");
  console.log("Dashboard .env.local:", dashboardEnvPath);
  console.log("=======================================================");
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
