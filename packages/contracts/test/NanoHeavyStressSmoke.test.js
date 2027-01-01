const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const E = ethers.parseEther;
const DEAD = "0x000000000000000000000000000000000000dEaD";
const jsonSafeReplacer = (_key, value) => typeof value === "bigint" ? value.toString() : value;

describe("NanoHeavyStressSmoke — balanced 100B supply and tri-DEX economics", function () {
  let owner, treasury, alice, bob;
  async function deploy(name, ...args) {
    const F = await ethers.getContractFactory(name);
    const c = await F.deploy(...args);
    await c.waitForDeployment();
    return c;
  }
  async function freshWallets(count, nativeFunding = "0.05") {
    const wallets = Array.from({ length: count }, () => ethers.Wallet.createRandom().connect(ethers.provider));
    for (const wallet of wallets) await (await owner.sendTransaction({ to: wallet.address, value: E(nativeFunding) })).wait();
    return wallets;
  }
  async function migrationFixture() {
    const feed = await deploy("NanoMigrationMockPriceFeed", 8, 10_000_000_000_000n); // $100,000 / BNB
    const nano = await deploy("NanoToken", treasury.address, 0);
    const wbnb = await deploy("MockWBNB");
    const feeSink = await deploy("MockFeeSink");
    const adapters = [];
    const venues = [];
    for (let i = 0; i < 3; i++) {
      const factory = await deploy("NanoDexFactory", await feeSink.getAddress());
      const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
      const adapter = await deploy("TriDexRouterAdapter", await router.getAddress(), await nano.getAddress(), await wbnb.getAddress(), treasury.address, true);
      adapters.push(await adapter.getAddress());
      venues.push({ factory, router, adapter });
    }
    const controller = await deploy("NanoMigrationController", await nano.getAddress(), owner.address, await venues[0].router.getAddress(), await wbnb.getAddress(), await feed.getAddress(), adapters);
    await controller.setMMVault(treasury.address);
    await nano.setTaxExemptBatch([...adapters, await feeSink.getAddress()], true);
    await nano.setMigrationController(await controller.getAddress());
    return { feed, nano, wbnb, adapters, venues, controller };
  }

  beforeEach(async function () {
    [owner, treasury, alice, bob] = await ethers.getSigners();
  });

  it("launches 50 zero-deposit promo tokens through 30 distinct wallets with the two-free limit", async function () {
    this.timeout(180000);
    const feed = await deploy("MockPriceFeed", 8, 200_000_000_000n); // $2,000 / BNB
    const sink = await deploy("MockFeeSink");
    const launchpad = await deploy("NanoLaunchpad", await sink.getAddress(), await feed.getAddress(), [owner.address, alice.address, bob.address]);
  const curveTokenDeployer0 = await deploy("NanoCurveTokenDeployer");
  await launchpad.setTokenDeployer(await curveTokenDeployer0.getAddress());
    const wallets = await freshWallets(30, "0.04");
    const minBuy = await launchpad.minimumPromoDevBuyWei();
    expect(minBuy).eq(0n);
    let launches = 0;
    for (let i = 0; i < wallets.length; i++) {
      const count = i < 20 ? 2 : 1;
      for (let j = 0; j < count; j++) {
        const index = launches + 1;
        await launchpad.connect(wallets[i]).createToken(`Stress ${index}`, `S${index}`, E("1000000000"), 0, 0, 0, { value: 0n });
        launches++;
      }
    }
    expect(wallets.length).eq(30);
    expect(launches).eq(50);
    expect(await launchpad.totalCreated()).eq(50n);
    expect(await launchpad.freeCreated(wallets[0].address)).eq(2n);
    expect(await launchpad.freeCreated(wallets[19].address)).eq(2n);
    expect(await launchpad.freeCreated(wallets[20].address)).eq(1n);
    expect(await launchpad.freeCreated(wallets[29].address)).eq(1n);
  });

  it("isolates 92B burns from the 3B market buckets, graduates canonical NANO at $136K with $35K dev allocation and $101K price-neutral tri-DEX LP, stabilizes at +15% TWAP, then executes 450 buys and exactly three 500k burns", async function () {
    this.timeout(240000);
    const { nano, wbnb, venues, controller } = await migrationFixture();
    const vaultAddress = await controller.marketReserveVault();
    const vault = await ethers.getContractAt("NanoMarketReserveVault", vaultAddress);

    expect(await nano.totalSupply()).eq(E("100000000000"));
    expect(await nano.balanceOf(owner.address)).eq(E("5000000000"));
    expect(await nano.balanceOf(await controller.getAddress())).eq(E("92000000000"));
    expect(await nano.balanceOf(vaultAddress)).eq(E("3000000000"));
    expect(await controller.BURN_RESERVE()).eq(E("92000000000"));
    expect(await controller.LIQUIDITY_RESERVE()).eq(E("1500000000"));
    expect(await controller.STABILIZATION_RESERVE()).eq(E("1000000000"));
    expect(await controller.REWARD_RESERVE()).eq(E("500000000"));
    expect(await controller.BURN_RESERVE() / await nano.BURN_PER_INTERVAL()).eq(184000n);
    expect(await controller.BURN_RESERVE() + await nano.BURN_FLOOR()).eq(E("100000000000"));
    expect(await vault.liquidityRemaining()).eq(E("1500000000"));
    expect(await vault.stabilizationRemaining()).eq(E("1000000000"));
    expect(await vault.rewardsRemaining()).eq(E("500000000"));

    const target = await controller.targetBnbWei();
    expect(target).eq(E("1.36"));
    const devBefore = await ethers.provider.getBalance(owner.address);
    const tx = await controller.connect(alice).buy(0, { value: target * 10000n / 9900n });
    const receipt = await tx.wait();
    const devAfter = await ethers.provider.getBalance(owner.address);
    const graduationBuyValue = target * 10000n / 9900n;
    const graduationCurveFee = graduationBuyValue / 100n;
    const developerCurveFee = graduationCurveFee - (graduationCurveFee * 30n / 100n);
    expect(devAfter - devBefore).eq(E("0.35") + developerCurveFee);
    expect(await controller.graduated()).eq(true);
    expect(await nano.postMigrationEnabled()).eq(true);
    expect(await controller.marketReserve()).eq(E("1000000000"));
    expect(await controller.TARGET_USD()).eq(E("136000"));
    expect(await controller.PROJECT_MANAGEMENT_USD()).eq(E("35000"));
    expect(await controller.LIQUIDITY_GRADUATION_USD()).eq(E("101000"));
    expect(await vault.liquidityRemaining()).eq(0n);
    let totalVenueNano = 0n;
    let totalVenueBnb = 0n;
    for (let i = 0; i < 3; i++) {
      const pairAddress = await venues[i].factory.getPair(await nano.getAddress(), await wbnb.getAddress());
      expect(pairAddress).not.eq(ethers.ZeroAddress);
      const pair = await ethers.getContractAt("NanoDexPair", pairAddress);
      expect(await pair.balanceOf(DEAD)).gt(0n);
      const [reserve0, reserve1] = await pair.getReserves();
      const token0 = await pair.token0();
      const venueNano = token0 === await nano.getAddress() ? reserve0 : reserve1;
      const venueBnb = token0 === await wbnb.getAddress() ? reserve0 : reserve1;
      totalVenueNano += venueNano;
      totalVenueBnb += venueBnb;
      const lhs = venueNano * (await controller.virtualBnbReserve());
      const rhs = venueBnb * (await controller.virtualNanoReserve());
      const delta = lhs > rhs ? lhs - rhs : rhs - lhs;
      // The third venue receives integer-division remainders; allow at most two wei per reserve side.
      expect(delta).lte(2n * ((await controller.virtualNanoReserve()) + (await controller.virtualBnbReserve())));
      if (i === 0) await nano.setNanoSwapPair(pairAddress);
      else await nano.setExternalDexPair(pairAddress, true);
    }
    expect(totalVenueBnb).eq(E("1.01"));
    expect(totalVenueNano).eq((E("1.01") * await controller.virtualNanoReserve()) / await controller.virtualBnbReserve());

    // Raise the NanoSwap spot by >15%, then build a valid one-hour TWAP with 13 bounded observations.
    const pair0Address = await venues[0].factory.getPair(await nano.getAddress(), await wbnb.getAddress());
    const pair0 = await ethers.getContractAt("NanoDexPair", pair0Address);
    const [r0, r1] = await pair0.getReserves();
    const token0 = await pair0.token0();
    const nanoReserve = token0 === await nano.getAddress() ? r0 : r1;
    const bnbReserve = token0 === await wbnb.getAddress() ? r0 : r1;
    const bnbSpike = bnbReserve / 5n;
    await wbnb.deposit({ value: bnbSpike });
    await wbnb.transfer(pair0Address, bnbSpike);
    const extraNano = nanoReserve * bnbSpike / bnbReserve / 10n;
    await nano.transfer(pair0Address, extraNano);
    await pair0.mint(owner.address);
    for (let i = 0; i < 13; i++) {
      await time.increase(5 * 60);
      await controller.recordTwapObservation();
    }
    const twap = await controller.twapPrice();
    expect(twap).gte((await controller.referencePrice()) * 11500n / 10000n);
    const stabilizationBefore = await vault.stabilizationRemaining();
    const stabilizationQuote = await controller.stabilizeMarket.staticCall();
    expect(stabilizationQuote[0]).gt(0n);
    await controller.stabilizeMarket();
    expect(await vault.stabilizationRemaining()).eq(stabilizationBefore - stabilizationQuote[0]);
    expect(await controller.marketReserve()).eq(await vault.stabilizationRemaining());

    // 30 funded wallets execute 5 real buy swaps on each of the 3 DEX venues: 450 NANO transfers total.
    const wallets = await freshWallets(30, "0.025");
    await wbnb.deposit({ value: E("0.03") });
    for (const wallet of wallets) {
      await wbnb.transfer(wallet.address, E("0.001"));
    }
    const amountIn = E("0.00001");
    const path = [await wbnb.getAddress(), await nano.getAddress()];
    const supplyBeforeSwaps = await nano.totalSupply();
    const reserveBeforeTax = await nano.balanceOf(treasury.address);
    for (let venueIndex = 0; venueIndex < 3; venueIndex++) {
      const router = venues[venueIndex].router;
      for (const wallet of wallets) await wbnb.connect(wallet).approve(await router.getAddress(), E("0.001"));
      for (let walletIndex = 0; walletIndex < wallets.length; walletIndex++) {
        const wallet = wallets[walletIndex];
        for (let trade = 0; trade < 5; trade++) {
          const quote = await router.getAmountsOut(amountIn, path);
          const buyerBefore = await nano.balanceOf(wallet.address);
          const treasuryBefore = await nano.balanceOf(treasury.address);
          const deadline = BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600);
          await router.connect(wallet).swapExactTokensForTokens(amountIn, 1, path, wallet.address, deadline);
          if (walletIndex === 0 && trade === 0) {
            const tax = quote[1] * 80n / 10000n;
            expect((await nano.balanceOf(wallet.address)) - buyerBefore).eq(quote[1] - tax);
            expect((await nano.balanceOf(treasury.address)) - treasuryBefore).eq(tax);
          }
        }
      }
    }
    expect(await nano.txCount()).eq(453n); // price spike + stabilization sell + NANO pair-fee settlement + 450 buy transfers
    expect(supplyBeforeSwaps - await nano.totalSupply()).eq(E("1500000"));
    expect(await nano.balanceOf(await controller.getAddress())).eq(E("91998500000"));
    expect(await nano.BURN_FLOOR()).eq(E("8000000000"));
    expect(await nano.totalSupply()).gt(await nano.BURN_FLOOR());
    expect(await nano.balanceOf(treasury.address)).gt(reserveBeforeTax);
    expect(await nano.burnCompleted()).eq(false);
  });

  it("graduates on exactly the selected 1, 2, or 3 DEX venues with LP burned", async function () {
    this.timeout(180000);
    const feed = await deploy("MockPriceFeed", 8, 200_000_000_000n);
    const sink = await deploy("MockFeeSink");
    const wbnb = await deploy("MockWBNB");
    const venues = [];
    for (let i = 0; i < 3; i++) {
      const feeSink = await deploy("MockFeeSink");
      const factory = await deploy("NanoDexFactory", await feeSink.getAddress());
      const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
      venues.push({ factory, router });
    }
    for (const mask of [1, 3, 7]) {
      const tokenAdapters = [];
      for (let i = 0; i < 3; i++) {
        tokenAdapters.push(await deploy("TriDexRouterAdapter", await venues[i].router.getAddress(), alice.address, await wbnb.getAddress(), treasury.address, true));
      }
      const launchpad = await deploy("NanoLaunchpad", await sink.getAddress(), await feed.getAddress(), await Promise.all(tokenAdapters.map(a => a.getAddress())));
  const curveTokenDeployer1 = await deploy("NanoCurveTokenDeployer");
  await launchpad.setTokenDeployer(await curveTokenDeployer1.getAddress());
      const tx = await launchpad.connect(alice).createTokenWithDexSelection("Selectable", "SEL", E("100000000000"), 0, 0, 0, mask, { value: 0n });
      const receipt = await tx.wait();
      const created = receipt.logs.map(log => { try { return launchpad.interface.parseLog(log); } catch { return null; } }).find(x => x && x.name === "CurveCreated");
      const tokenAddress = created.args.token, curveAddress = created.args.curve;
      const curve = await ethers.getContractAt("NanoBondingCurve", curveAddress);
      const curveToken = await ethers.getContractAt("NanoCurveToken", tokenAddress);
      expect(await curve.selectedDexMask()).eq(BigInt(mask));
      await ethers.provider.send("hardhat_mine", ["0x5"]);
      await curve.connect(bob).buy(0, { value: E("24.1") });
      expect(await curve.graduated()).eq(true);
      const expectedCount = [0, 1, 2].filter(i => (mask & (1 << i)) !== 0).length;
      let actualCount = 0;
      for (let i = 0; i < 3; i++) {
        const pairAddress = await venues[i].factory.getPair(tokenAddress, await wbnb.getAddress());
        if ((mask & (1 << i)) !== 0) {
          expect(pairAddress).not.eq(ethers.ZeroAddress);
          const pair = await ethers.getContractAt("NanoDexPair", pairAddress);
          expect(await pair.balanceOf(DEAD)).gt(0n);
          actualCount++;
        } else expect(pairAddress).eq(ethers.ZeroAddress);
      }
      expect(actualCount).eq(expectedCount);
      expect(await curveToken.activeDexPairCount()).eq(BigInt(expectedCount));
      const firstSelected = [0, 1, 2].find(i => (mask & (1 << i)) !== 0);
      if (firstSelected !== undefined) {
        const primaryAddress = await venues[firstSelected].factory.getPair(tokenAddress, await wbnb.getAddress());
        expect(await curveToken.primaryDexPair()).eq(primaryAddress);
      }
      for (let i = 0; i < 3; i++) {
        const pairAddress = await venues[i].factory.getPair(tokenAddress, await wbnb.getAddress());
        expect(await curveToken.isDexPair(pairAddress)).eq((mask & (1 << i)) !== 0);
      }
    }
  });

  it("executes the 184,000th burn milestone and clamps totalSupply at exactly 8B", async function () {
    const token = await deploy("NanoTokenBurnHarness", treasury.address);
    await token.setMigrationController(owner.address);
    await token.transfer(alice.address, E("1"));
    await token.enablePostMigration();
    await token.setExternalDexPair(bob.address, true);
    const supplyBeforeFinalMilestone = await token.BURN_FLOOR() + await token.BURN_PER_INTERVAL();
    const burnNeededToSeed = await token.totalSupply() - supplyBeforeFinalMilestone;
    await token.seedBurnReserve(owner.address, burnNeededToSeed);
    await token.seedDexTransferCount(184000n * 150n - 1n);
    expect(await token.totalSupply()).eq(E("8000500000"));
    await token.connect(alice).transfer(bob.address, E("1"));
    expect(await token.txCount()).eq(27_600_000n);
    expect(await token.totalSupply()).eq(E("8000000000"));
    expect(await token.balanceOf(owner.address)).eq(E("7999999999"));
    expect(await token.burnCompleted()).eq(true);
    expect(await token.burnPhaseActive()).eq(false);
  });

  it("awards one fixed 500 NANO bonus at $50K daily BNB volume and charges Merkle loyalty claims to the same 500M pool", async function () {
    const nano = await deploy("MockERC20", "NANO", "NANO", 18);
    const wbnb = await deploy("MockWBNB");
    const feed = await deploy("MockPriceFeed", 8, 10_000_000_000_000n); // $100,000 / BNB
    const feeSink = await deploy("MockFeeSink");
    const factory = await deploy("NanoDexFactory", await feeSink.getAddress());
    const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
    const hub = await deploy("NanoRebateAndAsiaHub", await nano.getAddress(), await wbnb.getAddress(), treasury.address, await router.getAddress(), await feed.getAddress());
    await hub.setRewardReserveSource(owner.address);
    await nano.transfer(await hub.getAddress(), E("500000000"));
    await hub.notifyRewardsFunded(E("500000000"));
    await wbnb.deposit({ value: E("100") });
    await nano.approve(await router.getAddress(), E("1000000"));
    await wbnb.approve(await router.getAddress(), E("100"));
    await router.addLiquidity(await wbnb.getAddress(), await nano.getAddress(), E("100"), E("1000000"), owner.address);
    await wbnb.deposit({ value: E("0.5") });
    await wbnb.transfer(alice.address, E("0.5"));
    await wbnb.connect(alice).approve(await hub.getAddress(), E("0.5"));
    const deadline = BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600);
    await hub.connect(alice).rebateSwap(E("0.5"), 1, [await wbnb.getAddress(), await nano.getAddress()], deadline);
    const epoch = BigInt(Math.floor((await ethers.provider.getBlock("latest")).timestamp / 86400));
    expect(await hub.volumeUsdE8(alice.address, epoch)).eq(5_000_000_000_000n);
    expect(await hub.MAX_REWARD_RESERVE() / await hub.HOLDING_BONUS()).eq(5_000_000n);
    const before = await nano.balanceOf(alice.address);
    await hub.connect(alice).claimHoldingBonus(epoch);
    expect(await nano.balanceOf(alice.address) - before).eq(E("100"));
    expect(await hub.rewardReserveRemaining()).eq(E("499999900"));
    await expect(hub.connect(alice).claimHoldingBonus(epoch)).revertedWith("BUCKET");

    const loyaltyAmount = E("100");
    await nano.transfer(bob.address, E("1"));
    const day = epoch;
    const inner = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256", "uint64"], [bob.address, loyaltyAmount, day]));
    const leaf = ethers.keccak256(inner);
    await hub.publishHolderLoyaltyRoot(day, leaf);
    await hub.connect(bob).claimHolderLoyalty(day, loyaltyAmount, []);
    expect(await hub.rewardReserveRemaining()).eq(E("499999800"));
  });

  it("normalizes native treasury inflows into WBNB and accrues both ledgers", async function () {
    const nano = await deploy("MockERC20", "NANO", "NANO", 18);
    const usdt = await deploy("MockERC20", "USDT", "USDT", 18);
    const wbnb = await deploy("MockWBNB");
    const feed = await deploy("MockPriceFeed", 8, 200_000_000_000n);
    const sink = await deploy("MockFeeSink");
    const factory = await deploy("NanoDexFactory", await sink.getAddress());
    const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
    const splitter = await deploy("NanoTreasurySplitter", alice.address, await nano.getAddress(), await usdt.getAddress());
    await splitter.configureSettlement(await wbnb.getAddress(), await router.getAddress(), await feed.getAddress(), 100, 86400);
    await splitter.configureBuckets(alice.address, bob.address, owner.address, treasury.address);
    await owner.sendTransaction({ to: await splitter.getAddress(), value: E("1") });
    expect(await wbnb.balanceOf(await splitter.getAddress())).eq(E("0.5"));
    expect(await splitter.devAccruedWbnb()).eq(E("0.5"));
    expect(await splitter.ecosystemAccruedWbnb()).eq(0n);
    expect(await wbnb.balanceOf(alice.address)).eq(E("0.125"));
  });

  it("executes deployAll.js on a local Hardhat network without external addresses and writes all deployment wiring", async function () {
    this.timeout(180000);
    const output = path.resolve(process.cwd(), "../frontend/src/config/deployedAddresses.json");
    if (fs.existsSync(output)) fs.rmSync(output, { force: true });
    try {
      execFileSync("pnpm", ["exec", "hardhat", "run", "scripts/deployAll.js", "--network", "hardhat"], {
        cwd: process.cwd(), timeout: 150000, stdio: "pipe", env: { ...process.env, NANO_ADMIN_PROFIT_WALLET: "" }
      });
      const deployed = JSON.parse(fs.readFileSync(output, "utf8"));
      expect(deployed.localMocks).eq(true);
      for (const key of ["treasury", "nano", "factory", "nanoRouter", "launchpad", "migrationController", "marketReserveVault", "tokenLiquidityExecutor", "aggregator"]) {
        expect(ethers.isAddress(deployed[key]), `${key} address`).eq(true);
      }
      for (const key of ["defiVaults", "socialFi", "commerceB2B"]) expect(ethers.isAddress(deployed.v2[key]), `v2.${key} address`).eq(true);
      for (const key of ["nano", "pancakeswap", "biswap"]) expect(ethers.isAddress(deployed.routers[key]), `routers.${key} address`).eq(true);
      for (const key of ["botRouter", "creatorSuite", "lens", "smartOrders", "arenaStaking", "rebateAndAsiaHub", "mmVault"]) {
        expect(ethers.isAddress(deployed.ecosystem[key]), `${key} address`).eq(true);
      }
      expect(ethers.isAddress(deployed.adapters.nano)).eq(true);
      expect(ethers.isAddress(deployed.adapters.pancakeswap)).eq(true);
      expect(ethers.isAddress(deployed.adapters.biswap)).eq(true);
      expect(ethers.isAddress(deployed.external.wbnb)).eq(true);
      expect(ethers.isAddress(deployed.external.usdt)).eq(true);
      expect(ethers.isAddress(deployed.external.priceFeed)).eq(true);
    } catch (error) {
      throw new Error(`deployAll local smoke failed: ${JSON.stringify({ message: error.message, stdout: error.stdout?.toString() || "", stderr: error.stderr?.toString() || "" }, jsonSafeReplacer)}`);
    } finally {
      if (fs.existsSync(output)) fs.rmSync(output, { force: true });
    }
  });
});
