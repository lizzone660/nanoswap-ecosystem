const { expect } = require("chai");
const { ethers } = require("hardhat");
const E = ethers.parseEther;

describe("NanoCurveToken immutable protocol DEX tax", function () {
  async function deploy(name, ...args) {
    const F = await ethers.getContractFactory(name);
    const c = await F.deploy(...args);
    await c.waitForDeployment();
    return c;
  }

  async function fixture(count, creatorTaxBps = 0) {
    const [owner, creator, treasury, buyer] = await ethers.getSigners();
    const wbnb = await deploy("MockWBNB");
    const token = await deploy(
      "NanoCurveToken",
      "Protocol Test",
      "PT",
      E("1000000000"),
      creator.address,
      owner.address,
      treasury.address,
      creatorTaxBps,
      creatorTaxBps,
      10000,
      [ethers.ZeroAddress, ethers.ZeroAddress, ethers.ZeroAddress]
    );
    const pairs = [];
    for (let i = 0; i < count; i++) {
      const sink = await deploy("MockFeeSink");
      const factory = await deploy("NanoDexFactory", await sink.getAddress());
      await factory.createPair(await token.getAddress(), await wbnb.getAddress());
      const pairAddress = await factory.getPair(await token.getAddress(), await wbnb.getAddress());
      const pair = await ethers.getContractAt("NanoDexPair", pairAddress);
      await token.transfer(pairAddress, E("10000"));
      await wbnb.deposit({ value: E("100") });
      await wbnb.transfer(pairAddress, E("100"));
      await pair.mint(owner.address);
      await token.connect(owner).registerDexPair(pairAddress, await wbnb.getAddress());
      pairs.push(pair);
    }
    return { owner, creator, treasury, buyer, wbnb, token, pairs };
  }

  async function buyFromPair(ctx, pair, buyer) {
    const [r0, r1] = await pair.getReserves();
    const token0 = await pair.token0();
    const wbnbAddress = await ctx.wbnb.getAddress();
    const reserveIn = token0.toLowerCase() === wbnbAddress.toLowerCase() ? r0 : r1;
    const reserveOut = token0.toLowerCase() === wbnbAddress.toLowerCase() ? r1 : r0;
    const amountIn = E("1");
    await ctx.wbnb.deposit({ value: amountIn });
    await ctx.wbnb.transfer(await pair.getAddress(), amountIn);
    const feeBps = await pair.swapFeeBps();
    const netIn = amountIn * (10000n - feeBps) / 10000n;
    const amountOut = netIn * reserveOut / (reserveIn + netIn);
    const beforeBuyer = await ctx.token.balanceOf(buyer.address);
    const beforeTreasury = await ctx.token.balanceOf(ctx.treasury.address);
    const beforeCreator = await ctx.token.balanceOf(ctx.creator.address);
    await pair.swap(wbnbAddress, amountOut, buyer.address, buyer.address);
    const protocolTax = amountOut * 80n / 10000n;
    const optionalCreatorTax = amountOut * BigInt(await ctx.token.buyTaxBps()) / 10000n;
    const activeDexPairCount = await ctx.token.activeDexPairCount();
    const protocolCreatorShare = activeDexPairCount === 1n ? 0n : protocolTax / 2n;
    const creatorShare = protocolCreatorShare + optionalCreatorTax;
    const treasuryShare = protocolTax - protocolCreatorShare;
    expect(await ctx.token.balanceOf(buyer.address) - beforeBuyer).eq(amountOut - protocolTax - optionalCreatorTax);
    expect(await ctx.token.balanceOf(ctx.treasury.address) - beforeTreasury).eq(treasuryShare);
    expect(await ctx.token.balanceOf(ctx.creator.address) - beforeCreator).eq(creatorShare);
  }

  it("enforces the 80-bps baseline and routes 100% to the only primary DEX treasury", async function () {
    const ctx = await fixture(1);
    expect(await ctx.token.protocolTaxBps()).eq(80n);
    expect(await ctx.token.buyTaxBps()).eq(0n);
    expect(await ctx.token.sellTaxBps()).eq(0n);
    await buyFromPair(ctx, ctx.pairs[0], ctx.buyer);
  });

  it("uses the 50/50 treasury/creator split with two registered DEX pairs", async function () {
    const ctx = await fixture(2);
    expect(await ctx.token.activeDexPairCount()).eq(2n);
    await buyFromPair(ctx, ctx.pairs[0], ctx.buyer);
    await buyFromPair(ctx, ctx.pairs[1], ctx.buyer);
  });

  it("routes 40/40 bps uniformly on all three DEX pairs, including primary", async function () {
    const ctx = await fixture(3);
    expect(await ctx.token.activeDexPairCount()).eq(3n);
    expect(await ctx.token.primaryDexPair()).eq(await ctx.pairs[0].getAddress());
    await buyFromPair(ctx, ctx.pairs[0], ctx.buyer);
    await buyFromPair(ctx, ctx.pairs[1], ctx.buyer);
    await buyFromPair(ctx, ctx.pairs[2], ctx.buyer);
  });

  it("does not let creator or trader exemptions suppress the protocol tax or exempt a registered pair", async function () {
    const ctx = await fixture(1);
    await expect(ctx.token.connect(ctx.creator).setTaxExempt(ctx.buyer.address, true)).revertedWith("INFRA_ONLY");
    await expect(ctx.token.connect(ctx.creator).setTaxExempt(ctx.creator.address, true)).revertedWith("INFRA_ONLY");
    await expect(ctx.token.connect(ctx.creator).setExempt(ctx.buyer.address, true)).revertedWith("INFRA_ONLY");
    await expect(ctx.token.connect(ctx.creator).setExempt(ctx.creator.address, true)).revertedWith("INFRA_ONLY");
    await expect(
      ctx.token.connect(ctx.creator).setTaxExempt(await ctx.pairs[0].getAddress(), true)
    ).revertedWith("INFRA_ONLY");
    // The curve is a constructor-verified protocol contract and may be exempted.
    await ctx.token.connect(ctx.creator).setTaxExempt(await ctx.token.curve(), true);
    expect(await ctx.token.taxExempt(await ctx.token.curve())).eq(true);
    await buyFromPair(ctx, ctx.pairs[0], ctx.buyer);
  });

  it("routes optional creator-configured tax entirely to creator in every DEX configuration", async function () {
    for (const count of [1, 2, 3]) {
      const ctx = await fixture(count, 200);
      for (const pair of ctx.pairs) await buyFromPair(ctx, pair, ctx.buyer);
    }
  });

  it("rejects pair registration unless the pair contains this token and the registered WBNB", async function () {
    const ctx = await fixture(1);
    const wrong = await deploy("MockWBNB");
    const sink = await deploy("MockFeeSink");
    const factory = await deploy("NanoDexFactory", await sink.getAddress());
    await factory.createPair(await ctx.token.getAddress(), await wrong.getAddress());
    const wrongPair = await factory.getPair(await ctx.token.getAddress(), await wrong.getAddress());
    await expect(
      ctx.token.connect(ctx.owner).registerDexPair(wrongPair, await ctx.wbnb.getAddress())
    ).revertedWith("PAIR_ASSETS");
  });
});
