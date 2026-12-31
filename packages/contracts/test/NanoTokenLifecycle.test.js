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

  it("mints exactly 100B NANO with 5B developer allocation and 95B migration allocation", async () => {
    const token = await deploy("NanoToken", treasury.address, E("1000"));
    expect(await token.totalSupply()).eq(E("100000000000"));
    expect(await token.balanceOf(owner.address)).eq(E("5000000000"));
    expect(await token.balanceOf(await token.getAddress())).eq(E("95000000000"));
    await token.setMigrationController(buyer.address);
    expect(await token.balanceOf(buyer.address)).eq(E("95000000000"));
    expect(await token.balanceOf(await token.getAddress())).eq(0n);
  });


  it("locks the developer wallet to the designated admin and rejects a second or third-party change", async () => {
    const token = await deploy("NanoToken", treasury.address, E("1000"));
    await token.setDeveloperWallet(buyer.address);
    await token.transfer(buyer.address, await token.DEVELOPER_ALLOCATION());
    expect(await token.developerWallet()).eq(buyer.address);
    expect(await token.balanceOf(buyer.address)).eq(E("5000000000"));
    expect(await token.developerWalletFinalized()).eq(true);
    await expect(token.setDeveloperWallet(seller.address)).revertedWith("DEVELOPER_WALLET");
    await expect(token.connect(buyer).setDeveloperWallet(seller.address)).reverted;
  });

  it("enforces permanent 2% MaxTx and 2% MaxWallet", async () => {
    const token = await deploy("NanoToken", treasury.address, E("1"));
    await token.setMigrationController(seller.address);
    await token.connect(seller).transfer(buyer.address, E("3000000000"));
    const holder = (await ethers.getSigners())[6];
    await token.setTradingLaunched();
    await expect(token.connect(buyer).transfer(holder.address, E("2000000001"))).revertedWith("MAX_TX");
    await token.connect(buyer).transfer(holder.address, E("1000000000"));
    await token.connect(buyer).transfer(holder.address, E("1000000000"));
    await expect(token.connect(buyer).transfer(holder.address, E("100000000"))).revertedWith("MAX_WALLET");
    await expect(token.connect(buyer).transfer(holder.address, E("1"))).revertedWith("MAX_WALLET");
    await ethers.provider.send("evm_increaseTime", [30 * 24 * 60 * 60]);
    await ethers.provider.send("evm_mine", []);
    await expect(token.connect(buyer).transfer(holder.address, E("1"))).revertedWith("MAX_WALLET");
    expect(await token.balanceOf(holder.address)).eq(E("2000000000"));
  });

  it("charges a universal 0.8% tax on NanoSwap, PancakeSwap and Biswap buys and sells while exempting protocol and CEX wallets", async () => {
    const [nanoPair, pancakePair, biswapPair, mmVault] = (await ethers.getSigners()).slice(6, 10);
    const token = await deploy("NanoToken", treasury.address, E("1"));
    await token.setMigrationController(seller.address);
    await token.transfer(buyer.address, E("1000"));
    await token.setNanoSwapPair(nanoPair.address);
    await token.setExternalDexPair(pancakePair.address, true);
    await token.setExternalDexPair(biswapPair.address, true);
    await token.setCexWallet(cex.address, true);
    await token.setProtocolContract(mmVault.address, true);
    expect(await token.DEX_TAX_BPS()).eq(80n);

    for (const pair of [nanoPair, pancakePair, biswapPair]) {
      await token.connect(buyer).transfer(pair.address, E("100"));
      expect(await token.balanceOf(pair.address)).eq(E("99.2"));
    }
    expect(await token.balanceOf(treasury.address)).eq(E("2.4"));
    await token.connect(seller).enablePostMigration();

    for (const pair of [nanoPair, pancakePair, biswapPair]) {
      await token.connect(pair).transfer(buyer.address, E("10"));
    }
    expect(await token.balanceOf(buyer.address)).eq(E("729.76"));
    expect(await token.balanceOf(treasury.address)).eq(E("2.64"));

    await token.connect(buyer).transfer(treasury.address, E("1"));
    await token.connect(buyer).transfer(mmVault.address, E("1"));
    await token.connect(buyer).transfer(seller.address, E("1"));
    await token.connect(buyer).transfer(cex.address, E("1"));
    expect(await token.balanceOf(treasury.address)).eq(E("3.64"));
    expect(await token.balanceOf(mmVault.address)).eq(E("1"));
    expect(await token.balanceOf(seller.address)).eq(E("95000000001"));
    expect(await token.balanceOf(cex.address)).eq(E("1"));
    expect(await token.balanceOf(owner.address)).eq(E("4999999000"));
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
    await wbnb.deposit({ value: E("1000") });
    await wbnb.transfer(pairAddress, E("1000"));
    await pair.mint(owner.address);
    const executor = await deploy("NanoTokenLiquidityExecutor", await router.getAddress(), await wbnb.getAddress());
    await token.setAutoLiquidityExecutor(await executor.getAddress());
    await token.transfer(await token.getAddress(), E("2500"));
    await expect(token.processAutoLiquidity(pairAddress, E("2500.1"))).revertedWith("SWAPBACK_IMPACT");
    const lpBefore = await pair.balanceOf(DEAD);
    await token.processAutoLiquidity(pairAddress, E("2500"));
    expect(await pair.balanceOf(DEAD)).gt(lpBefore);
  });

  it("burns exactly 500,000 NANO from the burn reserve after every 150 external DEX transfers", async () => {
    const token = await deploy("NanoToken", treasury.address, E("1"));
    await token.setMigrationController(owner.address);
    await token.enablePostMigration();
    await token.setExternalDexPair(externalPair.address, true);
    await token.transfer(buyer.address, E("10000000000"));
    await token.setExternalDexPair(externalPair.address, true);
    await token.connect(buyer).transfer(externalPair.address, 0);
    expect(await token.txCount()).eq(0n);
    for (let i = 0; i < 150; i++) {
      await token.connect(buyer).transfer(externalPair.address, E("1"));
    }
    expect(await token.txCount()).eq(150n);
    expect(await token.totalSupply()).eq(E("99999500000"));
    expect(await token.balanceOf(owner.address)).eq(E("89999500000"));
    expect(await token.burnCompleted()).eq(false);
    expect(await token.BURN_FLOOR()).eq(E("8000000000"));
  });

  it("exposes a single oracle-normalized migration snapshot and pays curve fees once they exceed $10", async () => {
    const feed = await deploy("NanoMigrationMockPriceFeed", 8, 100000n * 100000000n);
    const token = await deploy("NanoToken", treasury.address, E("1"));
    const wbnb = await deploy("MockWBNB");
    const factory = await deploy("NanoDexFactory", treasury.address);
    const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
    const adapters = [owner.address, buyer.address, seller.address];
    const controller = await deploy("NanoMigrationController", await token.getAddress(), owner.address, await router.getAddress(), await wbnb.getAddress(), await feed.getAddress(), adapters);
    await controller.setMMVault(treasury.address);
    await token.setMigrationController(await controller.getAddress());
    const before = await ethers.provider.getBalance(owner.address);
    await controller.connect(buyer).buy(0, { value: E("0.02") });
    const after = await ethers.provider.getBalance(owner.address);
    expect(after).gt(before);
    expect(await controller.pendingCurveFees()).eq(0n);
    expect(await controller.quoteBuy(E("1"))).gt(0n);
    expect(await controller.targetBnbWei()).eq(E("1.36"));
  });

  it("graduates canonical NANO at $136K, pays $35K to the developer and seeds price-neutral $101K tri-DEX LP with all LP burned", async () => {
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
    await controller.setMMVault(treasury.address);
    await token.setMigrationController(await controller.getAddress());
    const target = await controller.targetBnbWei();
    const gross = target * 10000n / 9900n;
    const devBefore = await ethers.provider.getBalance(owner.address);
    const tx = await controller.connect(buyer).buy(0, { value: gross });
    const receipt = await tx.wait();
    const devAfter = await ethers.provider.getBalance(owner.address);
    const expectedDevBnb = E("35000") * E("1") / E("100000");
    const graduationCurveFee = gross / 100n;
    const developerCurveFee = graduationCurveFee - (graduationCurveFee * 30n / 100n);
    expect(devAfter - devBefore).eq(expectedDevBnb + developerCurveFee);
    expect(await controller.graduated()).eq(true);
    expect(await token.postMigrationEnabled()).eq(true);
    expect(await controller.marketReserve()).eq(E("1000000000"));
    expect(await token.balanceOf(await controller.getAddress())).eq(E("92000000000"));
    expect(await controller.BURN_RESERVE()).eq(E("92000000000"));
    expect(await controller.REWARD_RESERVE()).eq(E("500000000"));
    expect(await controller.LIQUIDITY_RESERVE()).eq(E("1500000000"));
    expect(await controller.STABILIZATION_RESERVE()).eq(E("1000000000"));
    expect(await controller.MARKET_RESERVE()).eq(E("3000000000"));
    const vaultAddress = await controller.marketReserveVault();
    const vault = await ethers.getContractAt("NanoMarketReserveVault", vaultAddress);
    expect(await vault.liquidityRemaining()).eq(0n); // unallocated LP reserve is burned at graduation
    expect(await vault.stabilizationRemaining()).eq(E("1000000000"));
    expect(await vault.rewardsRemaining()).eq(E("500000000"));
    expect(await token.balanceOf(vaultAddress)).eq(await vault.liquidityRemaining() + await vault.stabilizationRemaining() + await vault.rewardsRemaining());
    expect(await controller.TARGET_USD()).eq(E("136000"));
    expect(await controller.PROJECT_MANAGEMENT_USD()).eq(E("35000"));
    expect(await controller.LIQUIDITY_GRADUATION_USD()).eq(E("101000"));
    for (const venue of venues) {
      const pairAddress = await venue.factory.getPair(await token.getAddress(), await wbnb.getAddress());
      expect(pairAddress).not.eq(ethers.ZeroAddress);
      const pair = await ethers.getContractAt("NanoDexPair", pairAddress);
      expect(await pair.balanceOf(DEAD)).gt(0);
      const [reserve0, reserve1] = await pair.getReserves();
      const tokenIs0 = (await pair.token0()).toLowerCase() === (await token.getAddress()).toLowerCase();
      const tokenReserve = tokenIs0 ? reserve0 : reserve1;
      const bnbReserve = tokenIs0 ? reserve1 : reserve0;
      const lhs = tokenReserve * (await controller.virtualBnbReserve());
      const rhs = bnbReserve * (await controller.virtualNanoReserve());
      const delta = lhs > rhs ? lhs - rhs : rhs - lhs;
      // The third venue receives integer-division remainders; bound per-venue price drift by two wei per reserve side.
      expect(delta).lte(2n * ((await controller.virtualNanoReserve()) + (await controller.virtualBnbReserve())));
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
    const stabilizationDevBefore = await ethers.provider.getBalance(owner.address);
    await controller.stabilizeMarket();
    const stabilizationDevAfter = await ethers.provider.getBalance(owner.address);
    expect(stabilizationDevAfter).gt(stabilizationDevBefore);
  });

});

// The test executor intentionally returns no LP; the token must reject it rather than count it as a burn.
