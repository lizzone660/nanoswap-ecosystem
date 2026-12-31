const { expect } = require("chai");
const { ethers } = require("hardhat");

const E = ethers.parseEther;
const ZERO = ethers.ZeroAddress;

describe("NanoCreatorSuite mandatory splitter and monotonic curve burn reserve", function () {
  let owner, alice, bob, admin, buckets;
  async function deploy(name, ...args) {
    const F = await ethers.getContractFactory(name);
    const c = await F.deploy(...args);
    await c.waitForDeployment();
    return c;
  }

  beforeEach(async function () {
    [owner, alice, bob, admin, ...buckets] = await ethers.getSigners();
  });

  async function creatorFixture() {
    const wbnb = await deploy("MockWBNB");
    const usdt = await deploy("MockERC20", "USDT", "USDT", 18);
    const nano = await deploy("MockERC20", "NANO", "NANO", 18);
    const feed = await deploy("MockPriceFeed", 8, 200000000000n);
    const router = await deploy("MockTreasuryRouter", await wbnb.getAddress());
    await router.setQuote(E("2000"), E("2000"));
    const splitter = await deploy("NanoTreasurySplitter", admin.address, await nano.getAddress(), await usdt.getAddress());
    await splitter.configureSettlement(await wbnb.getAddress(), await router.getAddress(), await feed.getAddress(), 100, 86400);
    await splitter.configureBuckets(buckets[0].address, buckets[1].address, buckets[2].address, buckets[3].address);
    const launchpad = await deploy("NanoLaunchpad", await splitter.getAddress(), await feed.getAddress(), [ZERO, ZERO, ZERO]);
    const suite = await deploy("NanoCreatorSuite", await launchpad.getAddress(), await splitter.getAddress());
    await launchpad.setCreatorSuite(await suite.getAddress());
    return { wbnb, feed, splitter, launchpad, suite, router };
  }

  async function oddFee(feed, suite, usdE8) {
    const numerator = usdE8 * (10n ** 18n);
    for (let answer = 200000000000n; answer < 200001000000n; answer++) {
      if ((numerator / answer) % 2n === 1n) {
        await feed.setAnswer(answer);
        const fee = await suite.feeInWei(usdE8);
        expect(fee % 2n).eq(1n);
        return fee;
      }
    }
    throw new Error("Could not calibrate an odd-wei license fee");
  }

  async function assertSplit(receipt, wbnb, splitter, fee) {
    const credited = receipt.logs.map(log => { try { return splitter.interface.parseLog(log); } catch { return null; } }).find(log => log && log.name === "LedgerCredited");
    expect(credited).not.eq(undefined);
    const dev = fee / 2n;
    const eco = fee - dev;
    expect(credited.args.wbnbReceived).eq(fee);
    expect(credited.args.devShare).eq(dev);
    expect(credited.args.ecosystemShare).eq(eco);
    expect(await splitter.devAccruedWbnb()).eq(dev);
    expect(await splitter.ecosystemAccruedWbnb()).eq(0n);
    expect(await wbnb.balanceOf(await splitter.getAddress())).eq(dev);
    const q = eco / 4n;
    expect(await wbnb.balanceOf(buckets[0].address)).eq(q);
    expect(await wbnb.balanceOf(buckets[1].address)).eq(q);
    expect(await wbnb.balanceOf(buckets[2].address)).eq(q);
    expect(await wbnb.balanceOf(buckets[3].address)).eq(eco - q * 3n);
  }

  it("routes lifetime-license BNB only to NanoTreasurySplitter and credits odd wei floor/remainder", async function () {
    const usdE8 = 2500n * 10n ** 8n;
    const { wbnb, feed, splitter, suite, launchpad } = await creatorFixture();
    expect(await suite.treasury()).eq(await splitter.getAddress());
    await expect(deploy("NanoCreatorSuite", await launchpad.getAddress(), alice.address)).revertedWith("SPLITTER_REQUIRED");
    expect(suite.interface.fragments.some(f => f.type === "function" && f.name === "setTreasury")).eq(false);
    const fee = await oddFee(feed, suite, usdE8);
    expect(fee % 2n).eq(1n);
    const receipt = await (await suite.connect(alice).purchaseBotSourceLicense({ value: fee })).wait();
    expect(await suite.hasLifetimeBotLicense(alice.address)).eq(true);
    await assertSplit(receipt, wbnb, splitter, fee);
  });

  it("routes monthly subscriptions through the same splitter ledger with exact odd-wei remainder", async function () {
    const usdE8 = 1999n * 10n ** 8n;
    const { wbnb, feed, splitter, suite } = await creatorFixture();
    const fee = await oddFee(feed, suite, usdE8);
    expect(fee % 2n).eq(1n);
    const receipt = await (await suite.connect(bob).subscribeMonthlyBot(1, { value: fee })).wait();
    expect(await suite.isBotSubscriptionActive(bob.address)).eq(true);
    await assertSplit(receipt, wbnb, splitter, fee);
  });

  it("registers lifetime and monthly licenses against isolated (user, token) strategy ledgers", async function () {
    const { wbnb, suite, router } = await creatorFixture();
    const nano = await deploy("MockERC20", "NANO", "NANO", 18);
    const vault = await deploy("NanoMMVault", admin.address, await nano.getAddress(), await wbnb.getAddress(), await router.getAddress(), await router.getAddress(), await router.getAddress());
    await vault.setLicenseManager(await suite.getAddress(), true);
    await suite.setNanoMMVault(await vault.getAddress());
    const tokenA = await deploy("MockERC20", "External A", "EXTA", 18);
    const tokenB = await deploy("MockERC20", "External B", "EXTB", 18);
    const lifetimeFee = await suite.feeInWei(2500n * 10n ** 8n);
    const monthlyFee = await suite.feeInWei(1999n * 10n ** 8n);
    await suite.connect(alice).purchaseBotSourceLicense({ value: lifetimeFee });
    await suite.connect(bob).subscribeMonthlyBot(1, { value: monthlyFee });
    await suite.connect(alice).registerBotStrategy(await tokenA.getAddress());
    await suite.connect(bob).registerBotStrategy(await tokenB.getAddress());
    const aliceA = await vault.strategies(alice.address, await tokenA.getAddress());
    const bobB = await vault.strategies(bob.address, await tokenB.getAddress());
    const aliceB = await vault.strategies(alice.address, await tokenB.getAddress());
    const bobA = await vault.strategies(bob.address, await tokenA.getAddress());
    expect(aliceA.licensedTier).eq(2);
    expect(bobB.licensedTier).eq(1);
    expect(aliceB.licensedTier).eq(0);
    expect(bobA.licensedTier).eq(0);
    await vault.connect(alice).configureStrategy(await tokenA.getAddress(), true);
    await vault.connect(bob).configureStrategy(await tokenB.getAddress(), true);
    expect((await vault.strategies(alice.address, await tokenA.getAddress())).active).eq(true);
    await wbnb.connect(bob).deposit({ value: E("0.1") });
    await wbnb.connect(bob).approve(await vault.getAddress(), E("0.1"));
    await vault.connect(bob).depositStrategy(await tokenB.getAddress(), E("0.1"), 0n);
    await ethers.provider.send("evm_increaseTime", [31 * 24 * 60 * 60]);
    await ethers.provider.send("evm_mine", []);
    await expect(vault.executeStrategyTrade(bob.address, await tokenB.getAddress(), await router.getAddress(), true, 1n, 0n)).revertedWith("LICENSE_EXPIRED");
    await vault.connect(bob).configureStrategy(await tokenB.getAddress(), false);
    expect((await vault.strategies(bob.address, await tokenB.getAddress())).active).eq(false);
    await vault.connect(bob).withdrawStrategy(await tokenB.getAddress(), E("0.1"), 0n);
    expect(await wbnb.balanceOf(bob.address)).eq(E("0.1"));
  });

  it("funds the separate burn reserve tax-free even when creator buy tax is configured", async function () {
    const feed = await deploy("MockPriceFeed", 8, 200000000000n);
    const curve = await deploy("NanoBondingCurve", admin.address, await feed.getAddress(), 0, 5000n * 10n ** 8n, [ZERO, ZERO, ZERO]);
    const supply = E("1000000000");
    const token = await deploy("NanoCurveToken", "Taxed Curve Asset", "TCA", supply, alice.address, await curve.getAddress(), admin.address, 500, 500, 200, [ZERO, ZERO, ZERO]);
    await curve.bindToken(await token.getAddress(), false, alice.address);
    const reserve = await ethers.getContractAt("NanoCurveBurnReserve", await curve.burnReserve());
    const expectedReserve = supply / 100n;
    expect(await token.balanceOf(await reserve.getAddress())).eq(expectedReserve);
    expect(await reserve.fundedTokens()).eq(expectedReserve);
    expect(await token.taxExempt(await reserve.getAddress())).eq(true);
    expect(await token.walletExempt(await reserve.getAddress())).eq(true);
  });

  it("burns only on strictly increasing net-reserve high-water milestones; reversible wash trades do not retrigger", async function () {
    const feed = await deploy("MockPriceFeed", 8, 200000000000n);
    const curve = await deploy("NanoBondingCurve", admin.address, await feed.getAddress(), 0, 5000n * 10n ** 8n, [ZERO, ZERO, ZERO]);
    const token = await deploy("NanoCurveToken", "Curve Asset", "CRV", E("1000000000"), alice.address, await curve.getAddress(), admin.address, 0, 0, 200, [ZERO, ZERO, ZERO]);
    await curve.bindToken(await token.getAddress(), false, alice.address);

    const reserveAddress = await curve.burnReserve();
    const reserve = await ethers.getContractAt("NanoCurveBurnReserve", reserveAddress);
    const funded = await reserve.fundedTokens();
    expect(funded).eq(E("10000000"));
    expect(await token.balanceOf(reserveAddress)).eq(funded);

    await curve.connect(alice).buy(0, { value: E("0.02") });
    expect(await curve.reserveHighWaterWei()).eq(E("0.02"));
    expect(await reserve.lastMilestone()).eq(2n);
    const burnedAtTwo = await reserve.burnedTokens();
    expect(burnedAtTwo).eq(funded * 2n / 2400n);
    expect(await token.totalSupply()).eq(E("1000000000") - burnedAtTwo);

    const sellAmount = E("10000000");
    await token.connect(alice).approve(await curve.getAddress(), sellAmount);
    await curve.connect(alice).sell(sellAmount, 0);
    expect(await curve.reserveWei()).lt(await curve.reserveHighWaterWei());
    const restore = await curve.reserveHighWaterWei() - await curve.reserveWei();
    await curve.connect(alice).buy(0, { value: restore });
    expect(await curve.reserveHighWaterWei()).eq(E("0.02"));
    expect(await reserve.lastMilestone()).eq(2n);
    expect(await reserve.burnedTokens()).eq(burnedAtTwo);

    await curve.connect(bob).buy(0, { value: E("0.01") });
    expect(await curve.reserveHighWaterWei()).eq(E("0.03"));
    expect(await reserve.lastMilestone()).eq(3n);
    const burnedAtThree = await reserve.burnedTokens();
    expect(burnedAtThree).gt(burnedAtTwo);

    const bobSell = E("5000000");
    await token.connect(bob).approve(await curve.getAddress(), bobSell);
    await curve.connect(bob).sell(bobSell, 0);
    const restoreThree = await curve.reserveHighWaterWei() - await curve.reserveWei();
    await curve.connect(bob).buy(0, { value: restoreThree });
    expect(await reserve.lastMilestone()).eq(3n);
    expect(await reserve.burnedTokens()).eq(burnedAtThree);
  });
});
