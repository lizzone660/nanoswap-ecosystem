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
  const startTimestamp = (await ethers.provider.getBlock("latest")).timestamp;
  const startBlock = await ethers.provider.getBlockNumber();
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
    if (bps !== 25n || migrationFee !== E("0.025")) {
      throw new Error("Unexpected paid launch fee configuration at index " + item.index + ": curveFeeBps=" + bps + ", migrationFeeWei=" + migrationFee);
    }
    const requiredNet = E("24") - await curve.reserveWei();
    const feeBps = BigInt(bps);
    const gross = requiredNet + (requiredNet * feeBps) / (10000n - feeBps);
    paidCurveFees += gross * bps / 10000n;
    paidMigrationFees += migrationFee;
    await (await curve.connect(users[(item.index - 1) % users.length]).buyFor(d.treasury, 0, { value: gross })).wait(); // treasury is wallet-exempt for controlled graduation-fill inventory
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

  // V3 singleton pools, multi-asset swaps and flash-loan fee settlement.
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
  const v3FeeWbnb = ((await treasury.devAccruedWbnb()) - v3DevBefore) + ((await treasury.ecosystemAccruedWbnb()) - v3EcoBefore);

  // Explicitly cross the $250 ecosystem threshold and $10k developer threshold.
  await (await users[0].sendTransaction({ to: d.treasury, value: E("0.5") })).wait();
  const accruedDev = await treasury.devAccruedWbnb();
  const devThresholdWbnb = E("10000") * E("1") / oraclePriceE18;
  if (accruedDev < devThresholdWbnb) {
    await (await users[0].sendTransaction({ to: d.treasury, value: (devThresholdWbnb - accruedDev) * 2n })).wait();
  }
  await advance(3600);
  await (await treasury.connect(users[1]).checkAndSweep()).wait();

  // Isolated NanoMMVault bot heartbeats for canonical NANO and two graduated public tokens.
  const botTokens = [
    { label: "Canonical $NANO", token: d.nano },
    ...launched.filter((item) => !item.promo && item.index <= 53).slice(0, 2).map((item) => ({ label: "Public token #" + item.index, token: item.token })),
  ];
  const botMetrics = [];
  let botIndex = 0;
  const pancakeBotRouter = await at("NanoDexRouter", d.routers.pancakeswap);
  await (await wbnb.transfer(await users[4].getAddress(), E("0.2"))).wait();
  for (const item of botTokens) {
    const index = botIndex++;
    const allocation = E("0.003") + BigInt(index) * E("0.001");
    await (await mmVault.allocateTokenReserve(item.token, allocation)).wait();
    const beforeReserve = await mmVault.tokenWbnbReserves(item.token);
    let mode = "heartbeat";
    if (index === 0) {
      await (await mmVault.executeTokenHeartbeatOrArbitrage(item.token, d.routers.nano, d.routers.pancakeswap, allocation, 0)).wait();
      const heldAsset = await mmVault.tokenAssetReserves(item.token);
      if (heldAsset === 0n || (await mmVault.tokenWbnbReserves(item.token)) !== beforeReserve - allocation) {
        throw new Error("NanoMMVault buy heartbeat isolation failed for " + item.label);
      }
      await (await mmVault.executeTokenHeartbeatOrArbitrage(item.token, d.routers.nano, d.routers.pancakeswap, 0, 0)).wait();
    } else {
      // Move the PancakeSwap-side price upward with an independent funded buy, creating a real arb spread.
      const priceImpactBuy = E("0.1");
      await (await wbnb.connect(users[4]).approve(d.routers.pancakeswap, priceImpactBuy)).wait();
      await (await pancakeBotRouter.connect(users[4]).swapExactTokensForTokens(
        priceImpactBuy, 1, [d.external.wbnb, item.token], d.treasury, await deadline()
      )).wait();
      const minProfit = E("0.00001");
      await (await mmVault.executeTokenHeartbeatOrArbitrage(item.token, d.routers.nano, d.routers.pancakeswap, allocation, minProfit)).wait();
      mode = "arbitrage";
    }
    const finalAsset = await mmVault.tokenAssetReserves(item.token);
    const finalReserve = await mmVault.tokenWbnbReserves(item.token);
    if (finalAsset !== 0n || finalReserve === 0n) throw new Error("NanoMMVault reserve retention failed for " + item.label);
    if (mode === "arbitrage" && finalReserve <= allocation + E("0.00001")) throw new Error("NanoMMVault failed to retain verified arbitrage profit for " + item.label);
    botMetrics.push({ label: item.label, mode, token: item.token, allocated: allocation, wbnbReserve: finalReserve, assetReserve: finalAsset, pnl: finalReserve - allocation });
  }
  const isolatedReserveSum = botMetrics.reduce((sum, item) => sum + item.wbnbReserve, 0n);
  if (isolatedReserveSum !== await mmVault.totalAllocatedWbnb()) throw new Error("NanoMMVault totalAllocatedWbnb does not equal the sum of per-token WBNB reserves");
  for (const item of botTokens) if (await mmVault.tokenAssetReserves(item.token) !== 0n) throw new Error("Cross-token asset reserve contamination");
  console.log("NanoMMVault isolated token heartbeats:", botMetrics.length, "tokens");
  for (const m of botMetrics) console.log("MMVAULT_TOKEN", m.label, m.mode, m.token, "WBNB reserve", ethers.formatEther(m.wbnbReserve), "asset reserve", ethers.formatEther(m.assetReserve), "realized P/L WBNB", ethers.formatEther(m.pnl));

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
        else totalWbnbVolume += event.args.amountOut;
        wbnbPairSwapCount++;
      }
    }
  }
  const sweepAllocations = [0n,0n,0n,0n];
  for (const event of sweepEvents) for (let i=0;i<4;i++) sweepAllocations[i] += event.args.allocations[i];
  const autoDevUsd = autoDevTotal * oraclePriceE18 / E("1");
  console.log("\n========== NANOSWAP 24-HOUR LOCAL SIMULATION ==========");
  console.log("Duration: 24 simulated hours; transaction signers: 20");
  console.log("Total WBNB-denominated V1 pair volume:", ethers.formatEther(totalWbnbVolume), "WBNB; swaps:", wbnbPairSwapCount);
  console.log("V1 WBNB pair fees:", ethers.formatEther(v1FeesWbnb), "WBNB");
  console.log("Public launches:", (await launchpad.totalCreated()).toString(), "(50 promo / 150 paid)");
  console.log("Paid curve fees (estimated from executed inputs):", ethers.formatEther(paidCurveFees), "BNB");
  console.log("Paid migration fees:", ethers.formatEther(paidMigrationFees), "BNB ($7,500 at local $2,000/BNB oracle)");
  const canonicalDeveloperBnb = E("35000") * E("1") / oraclePriceE18;
  console.log("Canonical $NANO: $136k target / $35k dev (" + ethers.formatEther(canonicalDeveloperBnb) + " BNB) / $101k price-neutral tri-DEX LP (" + ethers.formatEther(target - canonicalDeveloperBnb) + " BNB)");
  console.log("Automatic developer payouts:", autoDev.length, "events;", ethers.formatEther(autoDevTotal), "WBNB total; USD:", ethers.formatEther(autoDevUsd));
  console.log("Ecosystem $250-threshold four-way sweeps:", sweepEvents.length, "events;", ethers.formatEther(sweepTotal), "WBNB total");
  console.log("Sweep allocations WBNB [MMVault, liquidity/buyback, Asia rebate, keeper gas]:", ...sweepAllocations.map((x) => ethers.formatEther(x)));
  console.log("NanoMMVault allocation:", ethers.formatEther(mmDelta), "WBNB");
  console.log("NanoMMVault isolated bot reserve total:", ethers.formatEther(await mmVault.totalAllocatedWbnb()), "WBNB; token buckets:", botMetrics.length);
  console.log("NanoMMVault realized bot P/L total:", ethers.formatEther(botMetrics.reduce((sum, item) => sum + item.pnl, 0n)), "WBNB");
  console.log("Admin WBNB balance delta:", ethers.formatEther(adminDelta));
  console.log("Treasury WBNB balance delta:", ethers.formatEther(treasuryDelta));
  console.log("V2 USDT fee inflows:", ethers.formatUnits(v2UsdtFees, decimals), "USDT (DeFi MEV, SocialFi launches, Commerce SBTs).");
  console.log("V3 WBNB fee ledger total:", ethers.formatEther(v3FeeWbnb), "WBNB.");
  console.log("Dashboard .env.local:", dashboardEnvPath);
  console.log("=======================================================");
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
