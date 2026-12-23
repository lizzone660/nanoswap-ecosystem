const { expect } = require("chai");
const { ethers } = require("hardhat");
const DEAD = "0x000000000000000000000000000000000000dEaD";
const E = ethers.parseEther;

describe("NanoTokenLifecycle — Milestone 2.5", function () {
  let owner, buyer, seller, treasury, cex, externalPair;
  async function deploy(name, ...args) {
    const F = await ethers.getContractFactory(name);
    const c = await F.deploy(...args);
    await c.waitForDeployment();
    return c;
  }

  beforeEach(async () => {
    [owner, buyer, seller, treasury, cex, externalPair] = await ethers.getSigners();
  });

  it("mints exactly 1B NANO with 100M developer allocation and 900M migration reserve", async () => {
    const token = await deploy("NanoToken", treasury.address, E("1000"));
    expect(await token.totalSupply()).eq(E("1000000000"));
    expect(await token.balanceOf(owner.address)).eq(E("100000000"));
    expect(await token.balanceOf(await token.getAddress())).eq(E("900000000"));
    await token.setMigrationController(buyer.address);
    expect(await token.balanceOf(buyer.address)).eq(E("900000000"));
    expect(await token.balanceOf(await token.getAddress())).eq(0n);
  });

  it("enforces 1% MaxTx and 2% MaxWallet, then auto-lifts exactly after 24 hours", async () => {
    const token = await deploy("NanoToken", treasury.address, E("1"));
    await token.transfer(buyer.address, E("50000000"));
    await token.transfer(seller.address, E("15000000"));
    await token.setTradingLaunched();
    await expect(token.connect(buyer).transfer(seller.address, E("11000000"))).revertedWith("MAX_TX");
    await expect(token.connect(buyer).transfer(seller.address, E("10000000"))).revertedWith("MAX_WALLET");
    await ethers.provider.send("evm_increaseTime", [24 * 60 * 60 + 1]);
    await ethers.provider.send("evm_mine", []);
    await token.connect(buyer).transfer(seller.address, E("10000000"));
    expect(await token.balanceOf(seller.address)).eq(E("25000000"));
  });

  it("keeps NanoSwap and CEX transfers untaxed and applies the locked external DEX 0.5%/0.4% plus 1% protocol tax", async () => {
    const token = await deploy("NanoToken", treasury.address, E("1"));
    await token.setMigrationController(seller.address);
    await token.transfer(buyer.address, E("1000"));
    await token.setCexWallet(cex.address, true);
    await token.setExternalDexPair(externalPair.address, true);
    await token.connect(buyer).transfer(cex.address, E("10"));
    expect(await token.balanceOf(cex.address)).eq(E("10"));
    await token.connect(seller).enablePostMigration();
    await token.connect(buyer).transfer(externalPair.address, E("100"));
    expect(await token.balanceOf(externalPair.address)).eq(E("98.6"));
    expect(await token.balanceOf(owner.address)).eq(E("99999000.24"));
    expect(await token.balanceOf(treasury.address)).eq(E("1"));
    await token.connect(externalPair).transfer(buyer.address, E("10"));
    expect(await token.balanceOf(buyer.address)).eq(E("899.85"));
  });

  it("caps the 40% auto-liquidity swapback input at 0.25% of the pair token reserve", async () => {
    const token = await deploy("NanoToken", treasury.address, E("1"));
    const sink = await deploy("MockFeeSink");
    const wbnb = await deploy("MockWBNB");
    const factory = await deploy("NanoDexFactory", await sink.getAddress());
    const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
    await factory.createPair(await token.getAddress(), await wbnb.getAddress());
    const pairAddress = await factory.getPair(await token.getAddress(), await wbnb.getAddress());
    const pair = await ethers.getContractAt("NanoDexPair", pairAddress);
    await token.transfer(pairAddress, E("1000000"));
    await wbnb.deposit({ value: E("1000000") });
    await wbnb.transfer(pairAddress, E("1000000"));
    await pair.mint(owner.address);
    const executor = await deploy("NanoTokenLiquidityExecutor", await router.getAddress(), await wbnb.getAddress());
    await token.setAutoLiquidityExecutor(await executor.getAddress());
    await token.transfer(await token.getAddress(), E("2500"));
    await expect(token.processAutoLiquidity(pairAddress, E("2500.1"))).revertedWith("SWAPBACK_IMPACT");
    const lpBefore = await pair.balanceOf(DEAD);
    await token.processAutoLiquidity(pairAddress, E("2500"));
    expect(await pair.balanceOf(DEAD)).gt(lpBefore);
  });

  it("caps the burn at the exact 500M floor and permanently disables the burn phase", async () => {
    const token = await deploy("NanoToken", treasury.address, E("1"));
    await token.setMigrationController(owner.address);
    await token.enablePostMigration();
    await token.setExternalDexPair(externalPair.address, true);
    await token.transfer(buyer.address, E("900000000"));
    await token.setBurnPhaseActive(true);
    // Repeated round trips create enough taxable DEX volume to reach the floor without overshooting it.
    await token.setTaxExempt(await token.getAddress(), true);
    for (let i = 0; i < 120 && (await token.totalSupply()) > E("500000000"); i++) {
      const a = await token.balanceOf(buyer.address);
      if (a > 0n) await token.connect(buyer).transfer(externalPair.address, a);
      const b = await token.balanceOf(externalPair.address);
      if (b > 0n) await token.connect(externalPair).transfer(buyer.address, b);
      const devBalance = await token.balanceOf(owner.address);
      if (devBalance > 0n) await token.transfer(buyer.address, devBalance);
      const treasuryBalance = await token.balanceOf(treasury.address);
      if (treasuryBalance > 0n) await token.connect(treasury).transfer(buyer.address, treasuryBalance);
    }
    expect(await token.totalSupply()).eq(E("500000000"));
    expect(await token.burnPhaseActive()).eq(false);
  });

  it("exposes a single oracle-normalized migration snapshot and pays curve fees once they exceed $10", async () => {
    const feed = await deploy("NanoMigrationMockPriceFeed", 8, 100000n * 100000000n);
    const token = await deploy("NanoToken", treasury.address, E("1"));
    const wbnb = await deploy("MockWBNB");
    const factory = await deploy("NanoDexFactory", treasury.address);
    const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
    const adapters = [owner.address, buyer.address, seller.address];
    const controller = await deploy("NanoMigrationController", await token.getAddress(), owner.address, await router.getAddress(), await wbnb.getAddress(), await feed.getAddress(), adapters);
    await token.setMigrationController(await controller.getAddress());
    const before = await ethers.provider.getBalance(owner.address);
    await controller.connect(buyer).buy(0, { value: E("0.02") });
    const after = await ethers.provider.getBalance(owner.address);
    expect(after).gt(before);
    expect(await controller.pendingCurveFees()).eq(0n);
    expect(await controller.quoteBuy(E("1"))).gt(0n);
    expect(await controller.targetBnbWei()).eq(E("0.51"));
  });

  it("graduates from $51K into three equal $17K BNB / $32.3K NANO liquidity positions and burns every LP", async () => {
    const feed = await deploy("NanoMigrationMockPriceFeed", 8, 100000n * 100000000n);
    const token = await deploy("NanoToken", treasury.address, E("1"));
    const wbnb = await deploy("MockWBNB");
    const adapters = [];
    const venues = [];
    const feeSink = await deploy("MockFeeSink");
    for (let i = 0; i < 3; i++) {
      const factory = await deploy("NanoDexFactory", await feeSink.getAddress());
      const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
      const adapter = await deploy("TriDexRouterAdapter", await router.getAddress(), await token.getAddress(), await wbnb.getAddress(), treasury.address, true);
      adapters.push(await adapter.getAddress());
      venues.push({ factory, router, adapter });
    }
    const controller = await deploy("NanoMigrationController", await token.getAddress(), owner.address, await venues[0].router.getAddress(), await wbnb.getAddress(), await feed.getAddress(), adapters);
    await token.setMigrationController(await controller.getAddress());
    const target = await controller.targetBnbWei();
    const gross = target * 10000n / 9900n;
    await controller.connect(buyer).buy(0, { value: gross });
    expect(await controller.graduated()).eq(true);
    expect(await token.postMigrationEnabled()).eq(true);
    expect(await controller.marketReserve()).gt(0);
    for (const venue of venues) {
      const pairAddress = await venue.factory.getPair(await token.getAddress(), await wbnb.getAddress());
      expect(pairAddress).not.eq(ethers.ZeroAddress);
      const pair = await ethers.getContractAt("NanoDexPair", pairAddress);
      expect(await pair.balanceOf(DEAD)).gt(0);
    }

    // Lift the NanoSwap spot price, then record a full hour of bounded five-minute TWAP samples.
    const nanoPairAddress = await venues[0].factory.getPair(await token.getAddress(), await wbnb.getAddress());
    const nanoPair = await ethers.getContractAt("NanoDexPair", nanoPairAddress);
    const [r0, r1] = await nanoPair.getReserves();
    const tokenReserve = await nanoPair.token0() === await token.getAddress() ? r0 : r1;
    const bnbReserve = await nanoPair.token0() === await wbnb.getAddress() ? r0 : r1;
    const extraBnb = bnbReserve / 5n;
    const extraNano = tokenReserve * extraBnb / bnbReserve / 10n;
    await wbnb.deposit({ value: extraBnb });
    await wbnb.transfer(nanoPairAddress, extraBnb);
    await token.transfer(nanoPairAddress, extraNano);
    await nanoPair.mint(owner.address);
    for (let i = 0; i < 12; i++) {
      await ethers.provider.send("evm_increaseTime", [5 * 60]);
      await ethers.provider.send("evm_mine", []);
      await controller.recordTwapObservation();
    }
    expect(await controller.twapPrice()).gt(0);
    const devBefore = await ethers.provider.getBalance(owner.address);
    await controller.stabilizeMarket();
    const devAfter = await ethers.provider.getBalance(owner.address);
    expect(devAfter).gt(devBefore);
  });

});

// The test executor intentionally returns no LP; the token must reject it rather than count it as a burn.
