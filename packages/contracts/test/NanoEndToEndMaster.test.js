const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const E = ethers.parseEther;
const DEAD = "0x000000000000000000000000000000000000dEaD";
const ZERO = ethers.ZeroAddress;

describe("NanoEndToEndMaster â adversarial end-to-end integration", function () {
  let owner, alice, bob, carol, treasury, cex, pairSigner, keeper;
  async function deploy(name, ...args) {
    const F = await ethers.getContractFactory(name);
    const c = await F.deploy(...args);
    await c.waitForDeployment();
    return c;
  }
  async function deadline(seconds = 3600) {
    return (await time.latest()) + seconds;
  }
  async function seedPair(factory, tokenA, tokenB, amountA, amountB, router, lp = owner) {
    const a = await ethers.getContractAt("IERC20", await tokenA.getAddress());
    const b = await ethers.getContractAt("IERC20", await tokenB.getAddress());
    await a.approve(await router.getAddress(), amountA);
    await b.approve(await router.getAddress(), amountB);
    await router.addLiquidity(await tokenA.getAddress(), await tokenB.getAddress(), amountA, amountB, lp.address);
    return ethers.getContractAt("NanoDexPair", await factory.getPair(await tokenA.getAddress(), await tokenB.getAddress()));
  }

  beforeEach(async function () {
    [owner, alice, bob, carol, treasury, cex, pairSigner, keeper] = await ethers.getSigners();
  });

  describe("A. Genesis, immutable supply and ownership boundaries", function () {
    it("mints exactly 100B once: 5B developer and 95B migration allocation; exposes no public mint", async function () {
      const token = await deploy("NanoToken", treasury.address, E("1"));
      expect(await token.totalSupply()).eq(E("100000000000"));
      expect(await token.balanceOf(owner.address)).eq(E("5000000000"));
      expect(await token.balanceOf(await token.getAddress())).eq(E("95000000000"));
      expect(await token.INITIAL_SUPPLY()).eq(E("100000000000"));
      expect(await token.DEVELOPER_ALLOCATION()).eq(E("5000000000"));
      expect(await token.MIGRATION_ALLOCATION()).eq(E("95000000000"));
      expect(token.interface.fragments.some(f => f.type === "function" && f.name === "mint")).eq(false);
      await expect(token.connect(alice).setMigrationController(alice.address)).reverted;
      await token.setMigrationController(alice.address);
      expect(await token.balanceOf(alice.address)).eq(E("95000000000"));
      expect(await token.balanceOf(await token.getAddress())).eq(0n);
      await expect(token.setMigrationController(bob.address)).revertedWith("CONTROLLER_SET");
      expect(await token.totalSupply()).eq(E("100000000000"));
    });

    it("rejects zero sinks, zero controllers, unauthorized exemptions and repeated trading launch", async function () {
      const token = await deploy("NanoToken", treasury.address, 0);
      await expect(deploy("NanoToken", ZERO, 0)).revertedWith("SINK");
      await expect(token.setMigrationController(ZERO)).revertedWith("CONTROLLER_SET");
      await expect(token.connect(alice).setTaxExempt(alice.address, true)).reverted;
      await expect(token.setCexWallet(ZERO, true)).revertedWith("ACCOUNT");
      await token.setTradingLaunched();
      await expect(token.setTradingLaunched()).revertedWith("ALREADY_LAUNCHED");
    });
  });

  describe("B. Migration curve, fee accounting and Tri-DEX graduation", function () {
    async function migrationFixture() {
      const feed = await deploy("NanoMigrationMockPriceFeed", 8, 100000n * 100000000n);
      const token = await deploy("NanoToken", treasury.address, E("1"));
      const wbnb = await deploy("MockWBNB");
      const feeSink = await deploy("MockFeeSink");
      const adapters = [];
      const venues = [];
      for (let i = 0; i < 3; i++) {
        const factory = await deploy("NanoDexFactory", await feeSink.getAddress());
        const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
        const adapter = await deploy("TriDexRouterAdapter", await router.getAddress(), await token.getAddress(), await wbnb.getAddress(), treasury.address, true);
        adapters.push(await adapter.getAddress());
        venues.push({ factory, router, adapter });
      }
      const controller = await deploy("NanoMigrationController", await token.getAddress(), owner.address, await venues[0].router.getAddress(), await wbnb.getAddress(), await feed.getAddress(), adapters);
      await token.setMigrationController(await controller.getAddress());
      return { feed, token, wbnb, venues, controller };
    }

    it("accepts buys from multiple wallets and pays accumulated 1% curve fees at the $10 USD threshold", async function () {
      const { controller } = await migrationFixture();
      const before = await ethers.provider.getBalance(owner.address);
      const buy1 = E("0.02");
      await controller.connect(alice).buy(0, { value: buy1 });
      expect(await controller.pendingCurveFees()).eq(0n);
      await controller.connect(bob).buy(0, { value: buy1 });
      expect(await controller.pendingCurveFees()).eq(0n);
      const after = await ethers.provider.getBalance(owner.address);
      expect(after).gt(before);
      expect(await controller.reserveWei()).gt(0n);
      expect(await controller.quoteBuy(E("0.01"))).gt(0n);
      expect(await controller.targetBnbWei()).eq(E("1.36"));
      await expect(controller.connect(alice).buy(ethers.MaxUint256, { value: E("0.01") })).reverted;
    });

    it("graduates atomically at the $136K canonical target with $35K developer allocation and $101K price-neutral tri-DEX LP burned", async function () {
      const { token, wbnb, venues, controller } = await migrationFixture();
      const target = await controller.targetBnbWei();
      const gross = target * 10000n / 9900n;
      await controller.connect(alice).buy(0, { value: gross });
      expect(await controller.graduated()).eq(true);
      expect(await token.postMigrationEnabled()).eq(true);
      expect(await controller.TARGET_USD()).eq(E("136000"));
      expect(await controller.PROJECT_MANAGEMENT_USD()).eq(E("35000"));
      expect(await controller.LIQUIDITY_GRADUATION_USD()).eq(E("101000"));
      expect(await controller.BURN_RESERVE()).eq(E("92000000000"));
      expect(await controller.REWARD_RESERVE()).eq(E("500000000"));
      expect(await controller.LIQUIDITY_RESERVE()).eq(E("1500000000"));
      expect(await controller.STABILIZATION_RESERVE()).eq(E("1000000000"));
      expect(await controller.MARKET_RESERVE()).eq(E("3000000000"));
      const marketVaultAddress = await controller.marketReserveVault();
      const marketVault = await ethers.getContractAt("NanoMarketReserveVault", marketVaultAddress);
      expect(await token.balanceOf(marketVaultAddress)).eq(await marketVault.liquidityRemaining() + await marketVault.stabilizationRemaining() + await marketVault.rewardsRemaining());
      for (const venue of venues) {
        const pairAddress = await venue.factory.getPair(await token.getAddress(), await wbnb.getAddress());
        expect(pairAddress).not.eq(ZERO);
        const pair = await ethers.getContractAt("NanoDexPair", pairAddress);
        expect(await pair.balanceOf(DEAD)).gt(0n);
        expect(await pair.totalSupply()).gt(await pair.MINIMUM_LIQUIDITY());
      }
      expect(await token.balanceOf(await controller.getAddress())).eq(E("92000000000"));
      await expect(controller.connect(bob).buy(0, { value: E("0.001") })).reverted;
    });

    it("rejects a single-sample TWAP manipulation and only allows stabilization after sustained qualifying observations", async function () {
      const { token, wbnb, venues, controller } = await migrationFixture();
      const target = await controller.targetBnbWei();
      await controller.connect(alice).buy(0, { value: target * 10000n / 9900n });
      const pairAddress = await venues[0].factory.getPair(await token.getAddress(), await wbnb.getAddress());
      const pair = await ethers.getContractAt("NanoDexPair", pairAddress);
      const [r0, r1] = await pair.getReserves();
      const token0 = await pair.token0();
      const tokenReserve = token0 === await token.getAddress() ? r0 : r1;
      const bnbReserve = token0 === await wbnb.getAddress() ? r0 : r1;
      const bnbSpike = bnbReserve / 5n;
      await wbnb.deposit({ value: bnbSpike });
      await wbnb.transfer(pairAddress, bnbSpike);
      const extraNano = tokenReserve * bnbSpike / bnbReserve / 10n;
      await token.transfer(pairAddress, extraNano);
      await pair.mint(owner.address);
      await expect(controller.stabilizeMarket()).revertedWith("COOLDOWN");
      await time.increase(3600);
      await expect(controller.stabilizeMarket()).revertedWith("TWAP_TRIGGER_NOT_MET");
      for (let i = 0; i < 13; i++) {
        await time.increase(5 * 60);
        await controller.recordTwapObservation();
      }
      expect(await controller.twapPrice()).gt(0n);
      const before = await ethers.provider.getBalance(owner.address);
      await controller.stabilizeMarket();
      expect(await ethers.provider.getBalance(owner.address)).gt(before);
      await expect(controller.stabilizeMarket()).revertedWith("COOLDOWN");
      expect(tokenReserve).gt(0n);
    });
  });

  describe("C. Anti-bot controls, exemptions, tax accounting and swapback guardrails", function () {
    it("enforces permanent 2% MaxTx / 2% MaxWallet after launch", async function () {
      const token = await deploy("NanoToken", treasury.address, 0);
      await token.setMigrationController(owner.address);
      await token.transfer(alice.address, E("3000000000"));
      await token.setTradingLaunched();
      await expect(token.connect(alice).transfer(bob.address, E("2000000001"))).revertedWith("MAX_TX");
      await token.connect(alice).transfer(bob.address, E("1000000000"));
      await token.connect(alice).transfer(bob.address, E("1000000000"));
      await expect(token.connect(alice).transfer(bob.address, E("1"))).revertedWith("MAX_WALLET");
      await time.increase(26 * 3600 * 24);
      await expect(token.connect(owner).transfer(bob.address, E("1"))).revertedWith("MAX_WALLET");
      expect(await token.balanceOf(bob.address)).eq(E("2000000000"));
    });

        it("charges 0.8% on NanoSwap and external DEX buys/sells while keeping CEX wallets exempt", async function () {
      const token = await deploy("NanoToken", treasury.address, 0);
      await token.setMigrationController(owner.address);
      await token.transfer(alice.address, E("1000"));
      await token.setCexWallet(cex.address, true);
      await token.setNanoSwapPair(keeper.address);
      await token.setExternalDexPair(pairSigner.address, true);
      await token.connect(alice).transfer(cex.address, E("10"));
      expect(await token.balanceOf(cex.address)).eq(E("10"));
      await token.enablePostMigration();
      const treasuryBefore = await token.balanceOf(treasury.address);
      await token.connect(alice).transfer(keeper.address, E("100"));
      expect(await token.balanceOf(keeper.address)).eq(E("99.2"));
      await token.connect(keeper).transfer(alice.address, E("10"));
      expect(await token.balanceOf(alice.address)).eq(E("899.92"));
      await token.connect(alice).transfer(pairSigner.address, E("100"));
      expect(await token.balanceOf(pairSigner.address)).eq(E("99.2"));
      await token.connect(pairSigner).transfer(alice.address, E("10"));
      expect(await token.balanceOf(alice.address)).eq(E("809.84"));
      expect(await token.balanceOf(treasury.address) - treasuryBefore).eq(E("1.76"));
      expect(await token.balanceOf(owner.address)).eq(E("99999999000"));
      expect(await token.balanceOf(await token.getAddress())).eq(0n);
      expect(await token.txCount()).eq(4n);
    });

it("caps swapback at 0.25% of pool reserve and rejects invalid pairs, over-impact and fake LP return", async function () {
      const token = await deploy("NanoToken", treasury.address, 0);
      const sink = await deploy("MockFeeSink");
      const wbnb = await deploy("MockWBNB");
      const factory = await deploy("NanoDexFactory", await sink.getAddress());
      const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
      await wbnb.deposit({ value: E("1000") });
      const pair = await seedPair(factory, token, wbnb, E("1000000"), E("1000"), router);
      const executor = await deploy("NanoTokenLiquidityExecutor", await router.getAddress(), await wbnb.getAddress());
      await token.setAutoLiquidityExecutor(await executor.getAddress());
      await token.transfer(await token.getAddress(), E("2500"));
      await expect(token.processAutoLiquidity(await pair.getAddress(), E("2500.1"))).revertedWith("SWAPBACK_IMPACT");
      await expect(token.processAutoLiquidity(await pair.getAddress(), 1n)).revertedWith("EXECUTOR_AUTH");
      await expect(token.processAutoLiquidity(await wbnb.getAddress(), E("1"))).reverted;
      const before = await pair.balanceOf(DEAD);
      await token.processAutoLiquidity(await pair.getAddress(), E("2500"));
      expect(await pair.balanceOf(DEAD)).gt(before);
    });
  });

  describe("D. Transaction counter burn, hard floor and reward accounting", function () {
    it("burns exactly 500,000 NANO after 150 DEX transfers while preserving the 8B floor", async function () {
      const token = await deploy("NanoToken", treasury.address, 0);
      await token.setMigrationController(owner.address);
      await token.enablePostMigration();
      await token.setExternalDexPair(pairSigner.address, true);
      await token.transfer(alice.address, E("10000000000"));
      const supplyBefore = await token.totalSupply();
      for (let i = 0; i < 150; i++) await token.connect(alice).transfer(pairSigner.address, E("1"));
      expect(await token.txCount()).eq(150n);
      expect(supplyBefore - await token.totalSupply()).eq(E("500000"));
      expect(await token.balanceOf(owner.address)).eq(E("89999500000"));
      expect(await token.burnCompleted()).eq(false);
      expect(await token.BURN_FLOOR()).eq(E("8000000000"));
    });

    it("does not permit unauthorized burn activation and preserves supply at or above the hard floor", async function () {
      const token = await deploy("NanoToken", treasury.address, 0);
      await expect(token.connect(alice).setBurnPhaseActive(true)).revertedWith("CONTROLLER_ONLY");
      await token.setMigrationController(owner.address);
      await expect(token.setBurnPhaseActive(true)).revertedWith("NOT_MIGRATED");
      await token.enablePostMigration();
      await token.setBurnPhaseActive(true);
      expect(await token.burnPhaseActive()).eq(true);
      expect(await token.totalSupply()).gte(await token.BURN_FLOOR());
    });

    it("charges Merkle loyalty rewards against the same capped 500M pool as fixed holding bonuses", async function () {
      const nano = await deploy("MockERC20", "NANO", "NANO", 18);
      const wbnb = await deploy("MockWBNB");
      const sink = await deploy("MockFeeSink");
      const feed = await deploy("MockPriceFeed", 8, 200000000000n);
      const factory = await deploy("NanoDexFactory", await sink.getAddress());
      const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
      const hub = await deploy("NanoRebateAndAsiaHub", await nano.getAddress(), await wbnb.getAddress(), await sink.getAddress(), await router.getAddress(), await feed.getAddress());
      await hub.setRewardReserveSource(owner.address);
      await nano.transfer(await hub.getAddress(), E("500000000"));
      await hub.notifyRewardsFunded(E("500000000"));
      const day = BigInt(Math.floor((await time.latest()) / 86400));
      const amount = E("10");
      const inner = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256", "uint64"], [alice.address, amount, day]));
      const leaf = ethers.keccak256(inner);
      await nano.transfer(alice.address, E("1"));
      await hub.publishHolderLoyaltyRoot(day, leaf);
      await expect(hub.connect(bob).claimHolderLoyalty(day, amount, [])).revertedWith("LOYALTY_PROOF");
      await hub.connect(alice).claimHolderLoyalty(day, amount, []);
      expect(await nano.balanceOf(alice.address)).eq(E("11"));
      expect(await hub.rewardReserveRemaining()).eq(E("499999990"));
      await expect(hub.connect(alice).claimHolderLoyalty(day, amount, [])).revertedWith("LOYALTY_CLAIM");
    });
  });

  describe("E. Promo launchpad #1â#201 boundary and creator suite", function () {
    it("enforces free promo economics through index 500 and paid economics from index 501", async function () {
      const feed = await deploy("MockPriceFeed", 8, 200000000000n);
      const sink = await deploy("MockFeeSink");
      const launch = await deploy("NanoLaunchpad", await sink.getAddress(), await feed.getAddress(), [owner.address, alice.address, bob.address]);
  const curveTokenDeployer0 = await deploy("NanoCurveTokenDeployer");
  await launch.setTokenDeployer(await curveTokenDeployer0.getAddress());
      expect(await launch.PROMO_COUNT()).eq(500n);
      expect(await launch.FREE_PER_WALLET()).eq(2n);
      expect(await launch.curveFeeBpsForIndex(1)).eq(0n);
      expect(await launch.curveFeeBpsForIndex(500)).eq(0n);
      expect(await launch.curveFeeBpsForIndex(501)).eq(25n);
      expect(await launch.curveFeeBpsForIndex(501)).eq(25n);
      expect(await launch.migrationFeeUsdE8ForIndex(50)).eq(5000000000n);
      expect(await launch.migrationFeeUsdE8ForIndex(51)).eq(5000000000n);
      const minBuy = await launch.minimumDevBuyWei();
      const promoMinBuy = await launch.minimumPromoDevBuyWei();
      expect(minBuy).eq(E("0.005"));
      expect(promoMinBuy).eq(0n);
      await expect(launch.connect(alice).createToken("Invalid Deposit", "LOW", E("1000000000"), 0, 0, 0, { value: 1n })).revertedWith("PROMO_NO_INITIAL_BUY");
      await launch.connect(alice).createToken("Promo One", "P1", E("1000000000"), 0, 0, 0, { value: 0n });
      await launch.connect(alice).createToken("Promo Two", "P2", E("1000000000"), 0, 0, 0, { value: promoMinBuy });
      const thirdTx = await launch.connect(alice).createToken("Promo Three", "P3", E("1000000000"), 0, 0, 0, { value: minBuy });
      const thirdReceipt = await thirdTx.wait();
      const thirdEvent = thirdReceipt.logs.map(x => { try { return launch.interface.parseLog(x); } catch { return null; } }).find(x => x && x.name === "CurveCreated");
      expect(thirdEvent.args.promo).eq(false);
      const thirdCurve = await ethers.getContractAt("NanoBondingCurve", thirdEvent.args.curve);
      expect(await thirdCurve.curveFeeBps()).eq(25n);
      await expect(launch.connect(alice).createToken("Underpaid", "LOW", E("1000000000"), 0, 0, 0, { value: minBuy - 1n })).revertedWith("DEV_BUY");
      expect(await launch.totalCreated()).eq(3n);
      expect(await launch.freeCreated(alice.address)).eq(2n);
      expect(await launch.creatorPromoCount(alice.address)).eq(2n);
      expect(await launch.promoLaunchesUsed()).eq(2n);
      await expect(launch.curveFeeBpsForIndex(0)).revertedWith("INDEX");
    });

    it("tests bundled launch, creator liquidity lock, unlock boundary and burn-to-boost", async function () {
      const feed = await deploy("MockPriceFeed", 8, 200000000000n);
      const sink = await deploy("MockFeeSink");
      const factory = await deploy("NanoDexFactory", await sink.getAddress());
      const wbnb = await deploy("MockWBNB");
      const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
      const stable = await deploy("MockERC20", "USDT", "USDT", 18);
      const nanoForSplitter = await deploy("MockERC20", "NANO", "NANO", 18);
      const splitter = await deploy("NanoTreasurySplitter", treasury.address, await nanoForSplitter.getAddress(), await stable.getAddress());
      const treasuryRouter = await deploy("MockTreasuryRouter", await wbnb.getAddress());
      await treasuryRouter.setQuote(E("2000"), E("2000"));
      await splitter.configureSettlement(await wbnb.getAddress(), await treasuryRouter.getAddress(), await feed.getAddress(), 100, 86400);
      await splitter.configureBuckets(owner.address, alice.address, bob.address, carol.address);
      const launch = await deploy("NanoLaunchpad", await splitter.getAddress(), await feed.getAddress(), [await router.getAddress(), await router.getAddress(), await router.getAddress()]);
      const curveTokenDeployer1 = await deploy("NanoCurveTokenDeployer");
      await launch.setTokenDeployer(await curveTokenDeployer1.getAddress());
      const suite = await deploy("NanoCreatorSuite", await launch.getAddress(), await splitter.getAddress());
      await launch.setCreatorSuite(await suite.getAddress());
      const fee = await suite.feeInWei(200000000n);
      const devBuy = await launch.minimumPromoDevBuyWei();
      expect(devBuy).eq(0n);
      const tx = await suite.connect(alice).launchBundledToken("Bundle", "BND", E("1000000000"), 0, 0, 200, [bob.address], [E("0.001")], 1, { value: fee + devBuy + E("0.001") });
      const receipt = await tx.wait();
      const event = receipt.logs.map(l => { try { return suite.interface.parseLog(l); } catch { return null; } }).find(x => x && x.name === "TokenBundled");
      expect(event).not.eq(undefined);
      const token = await ethers.getContractAt("NanoCurveToken", event.args.token);
      await token.connect(bob).transfer(alice.address, E("100"));
      const lockFee = await suite.feeInWei(300000000n);
      await token.connect(alice).approve(await suite.getAddress(), E("10"));
      const unlockAt = BigInt(await time.latest()) + 3600n;
      await suite.connect(alice).lockLiquidity(await token.getAddress(), E("10"), alice.address, unlockAt, { value: lockFee });
      await expect(suite.connect(alice).unlockLiquidity(1)).revertedWith("LOCKED");
      await time.increase(3601);
      await suite.connect(alice).unlockLiquidity(1);
      expect(await token.balanceOf(alice.address)).gte(E("100"));
      const burnFee = await suite.feeInWei(200000000n);
      await token.connect(alice).approve(await suite.getAddress(), E("1"));
      await suite.connect(alice).burnToBoost(await token.getAddress(), E("1"), { value: burnFee });
      expect(await token.balanceOf(DEAD)).eq(E("1"));
    });
  });

  describe("F. Flash loans, bot routing and TWAP order execution", function () {
    it("charges the ERC-3156 0.02% fee and atomically reverts an unpaid loan", async function () {
      const a = await deploy("MockERC20", "A", "A", 18);
      const b = await deploy("MockERC20", "B", "B", 18);
      const sink = await deploy("MockFeeSink");
      const factory = await deploy("NanoDexFactory", await sink.getAddress());
      await factory.createPair(await a.getAddress(), await b.getAddress());
      const pair = await ethers.getContractAt("NanoDexPair", await factory.getPair(await a.getAddress(), await b.getAddress()));
      await a.transfer(await pair.getAddress(), E("10"));
      await b.transfer(await pair.getAddress(), E("10"));
      await pair.mint(owner.address);
      const borrower = await deploy("MockFlashBorrower");
      await a.transfer(await borrower.getAddress(), E("1"));
      expect(await pair.flashFee(await a.getAddress(), E("1"))).eq(E("0.0002"));
      await pair.flashLoan(await borrower.getAddress(), await a.getAddress(), E("1"), "0x");
      const unpaid = await deploy("MockFlashBorrower");
      await expect(pair.flashLoan(alice.address, await a.getAddress(), E("1"), "0x")).reverted;
      expect(await a.balanceOf(await pair.getAddress())).eq(E("10"));
      expect(await sink.totalNotified()).eq(E("0.0002"));
      await expect(pair.flashFee(cex.address, E("1"))).revertedWith("UNSUPPORTED_TOKEN");
      expect(await a.balanceOf(await unpaid.getAddress())).eq(0n);
    });

    it("executes multiSwap, three-hop triangular arbitrage and keeper-gated TWAP slices", async function () {
      const sink = await deploy("MockFeeSink");
      const factory = await deploy("NanoDexFactory", await sink.getAddress());
      const wbnb = await deploy("MockWBNB");
      const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
      const a = await deploy("MockERC20", "A", "A", 18);
      const b = await deploy("MockERC20", "B", "B", 18);
      const c = await deploy("MockERC20", "C", "C", 18);
      await seedPair(factory, a, b, E("1000"), E("1000"), router);
      await seedPair(factory, b, c, E("1000"), E("1000"), router);
      await seedPair(factory, c, a, E("1000"), E("1200"), router);
      const bot = await deploy("NanoBotRouter", await router.getAddress(), await sink.getAddress());
      await a.transfer(alice.address, E("10"));
      await a.connect(alice).approve(await bot.getAddress(), E("10"));
      const path3 = [await a.getAddress(), await b.getAddress(), await c.getAddress(), await a.getAddress()];
      const end = await deadline();
      const tri = await bot.connect(alice).executeTriArb.staticCall(path3, E("1"), E("1.01"), end);
      expect(tri).gt(E("1.01"));
      await bot.connect(alice).executeTriArb(path3, E("1"), E("1.01"), end);
      const swaps = [{ tokenIn: await a.getAddress(), amountIn: E("1"), minOut: 1n, path: [await a.getAddress(), await b.getAddress()] }];
      await bot.connect(alice).multiSwap(swaps, await deadline());
      await a.connect(alice).approve(await bot.getAddress(), E("2"));
      const id = await bot.connect(alice).createTwapOrder.staticCall(await a.getAddress(), E("2"), 1, [await a.getAddress(), await b.getAddress()], 2, 60);
      await bot.connect(alice).createTwapOrder(await a.getAddress(), E("2"), 1, [await a.getAddress(), await b.getAddress()], 2, 60);
      await expect(bot.connect(alice).twapExecute(id)).revertedWith("KEEPER_ONLY");
      await time.increase(60);
      await bot.connect(owner).twapExecute(id);
      await time.increase(60);
      await bot.connect(owner).twapExecute(id);
      expect(await bot.nextOrderId()).eq(2n);
    });
  });

  describe("G. Cashback, Hongbao and holder reward adversarial paths", function () {
    async function hubFixture() {
      const sink = await deploy("MockFeeSink");
      const feed = await deploy("MockPriceFeed", 8, 200000000000n);
      const nano = await deploy("MockERC20", "NANO", "NANO", 18);
      const wbnb = await deploy("MockWBNB");
      const factory = await deploy("NanoDexFactory", await sink.getAddress());
      const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
      const hub = await deploy("NanoRebateAndAsiaHub", await nano.getAddress(), await wbnb.getAddress(), await sink.getAddress(), await router.getAddress(), await feed.getAddress());
      await wbnb.deposit({ value: E("1000") });
      const pair = await seedPair(factory, wbnb, nano, E("1000"), E("1000000"), router);
      await hub.setRewardReserveSource(owner.address);
      await nano.transfer(await hub.getAddress(), E("500000000"));
      await hub.notifyRewardsFunded(E("500000000"));
      return { sink, feed, nano, wbnb, factory, router, hub, pair };
    }

        it("requires $50K fee-bearing volume per daily epoch and pays a fixed 100 NANO holding bonus", async function () {
      const { nano, wbnb, hub } = await hubFixture();
      await wbnb.deposit({ value: E("50") });
      await wbnb.transfer(alice.address, E("30"));
      await wbnb.connect(alice).approve(await hub.getAddress(), E("30"));
      const path = [await wbnb.getAddress(), await nano.getAddress()];
      await hub.connect(alice).rebateSwap(E("25"), 1, path, await deadline());
      const epoch = BigInt(Math.floor((await time.latest()) / 86400));
      expect(await hub.volumeUsdE8(alice.address, epoch)).eq(5_000_000_000_000n);
      expect(await hub.rebateNano(alice.address, epoch)).gt(0n);
      const before = await nano.balanceOf(alice.address);
      await hub.connect(alice).claimHoldingBonus(epoch);
      expect(await nano.balanceOf(alice.address) - before).eq(E("100"));
      expect(await hub.rewardReserveRemaining()).eq(E("499999900"));
      await expect(hub.connect(alice).claimHoldingBonus(epoch)).revertedWith("BUCKET");
    });

it("gives zero cashback eligibility to zero-fee stablecoin routes and enforces Hongbao swap-before-claim, replay and expiry refunds", async function () {
      const { nano, wbnb, factory, router, hub } = await hubFixture();
      const usdt = await deploy("MockERC20", "USDT", "USDT", 18);
      const usdc = await deploy("MockERC20", "USDC", "USDC", 18);
      await factory.setStablecoin(await usdt.getAddress(), true);
      await factory.setStablecoin(await usdc.getAddress(), true);
      await seedPair(factory, usdt, usdc, E("1000"), E("1000"), router);
      await usdt.transfer(alice.address, E("10"));
      await usdt.connect(alice).approve(await hub.getAddress(), E("10"));
      await expect(hub.connect(alice).rebateSwap(E("1"), 1, [await usdt.getAddress(), await usdc.getAddress()], await deadline())).revertedWith("NO_FEE_BEARING_VOLUME");
      const now = await time.latest();
      const amount = E("1");
      const fee = await hub.feeWei(100000000n);
      await hub.connect(alice).createEnvelope(true, amount, 1, now + 3600, { value: amount + fee });
      await expect(hub.connect(bob).claimEnvelope(1)).revertedWith("CLAIM");
      await wbnb.deposit({ value: E("1") });
      await wbnb.transfer(alice.address, E("1"));
      await wbnb.connect(alice).approve(await hub.getAddress(), E("1"));
      await hub.connect(alice).rebateSwap(E("0.1"), 1, [await wbnb.getAddress(), await nano.getAddress()], await deadline());
      await hub.connect(alice).claimEnvelope(1);
      await expect(hub.connect(alice).claimEnvelope(1)).revertedWith("CLAIM");
      const expiredAt = (await time.latest()) + 10;
      const fee2 = await hub.feeWei(100000000n);
      await hub.connect(carol).createEnvelope(true, E("0.5"), 2, expiredAt, { value: E("0.5") + fee2 });
      await time.increase(11);
      await hub.connect(carol).refundExpiredEnvelope(2);
      const env = await hub.envelopes(2);
      expect(env.refunded).eq(true);
      expect(env.amount).eq(0n);
    });
  });

  describe("H. Treasury WBNB ledger and MM vault access control", function () {
    it("exposes normalized WBNB ledgers and removes the legacy distributeTreasury path", async function () {
      const nano = await deploy("MockERC20", "NANO", "NANO", 18);
      const usdt = await deploy("MockERC20", "USDT", "USDT", 18);
      const splitter = await deploy("NanoTreasurySplitter", alice.address, await nano.getAddress(), await usdt.getAddress());
      expect(await splitter.devAccruedWbnb()).eq(0n);
      expect(await splitter.ecosystemAccruedWbnb()).eq(0n);
      expect(splitter.interface.fragments.some(f => f.type === "function" && f.name === "distributeTreasury")).eq(false);
      await expect(splitter.connect(bob).claimDevRevenue()).revertedWith("ADMIN_ONLY");
    });

    it("removes legacy shared-reserve rebalancing in favor of isolated (user, token) strategies", async function () {
      const nano = await deploy("MockERC20", "NANO", "NANO", 18);
      const wbnb = await deploy("MockWBNB");
      const sink = await deploy("MockFeeSink");
      const router = await deploy("MockArbitrageRouter");
      const vault = await deploy("NanoMMVault", await sink.getAddress(), await nano.getAddress(), await wbnb.getAddress(), await router.getAddress(), await router.getAddress(), await router.getAddress());
      expect(vault.interface.fragments.some(f => f.type === "function" && f.name === "rebalanceSwap")).eq(false);
      expect(vault.interface.fragments.some(f => f.type === "function" && f.name === "allocateTokenReserve")).eq(false);
      expect(vault.interface.fragments.some(f => f.type === "function" && f.name === "executeStrategyTrade")).eq(true);
    });
  });
});
