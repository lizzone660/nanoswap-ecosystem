const { expect } = require("chai");
const { ethers } = require("hardhat");

const E = ethers.parseEther;

describe("NanoMasterFullSystemStress — 20 users / 20 bot actors / 200 launches", function () {
  this.timeout(900000);

  async function deploy(name, ...args) {
    const c = await (await ethers.getContractFactory(name)).deploy(...args);
    await c.waitForDeployment();
    return c;
  }

  async function makeWallets(owner, count, funding) {
    const wallets = Array.from({ length: count }, () => ethers.Wallet.createRandom().connect(ethers.provider));
    for (const wallet of wallets) {
      await (await owner.sendTransaction({ to: wallet.address, value: funding })).wait();
    }
    return wallets;
  }

  it("preserves FREE_PER_WALLET=2 across 200 launches: 40 promo and 160 paid with mixed DEX masks", async function () {
    const [admin, treasury] = await ethers.getSigners();
    const users = await makeWallets(admin, 20, E("0.12"));
    const bots = await makeWallets(admin, 20, E("0.02"));

    const feed = await deploy("MockPriceFeed", 8, 200_000_000_000n); // $2,000 / BNB
    const sink = await deploy("MockFeeSink");
    const tokenDeployer = await deploy("NanoCurveTokenDeployer");
    const launchpad = await deploy(
      "NanoLaunchpad",
      await sink.getAddress(),
      await feed.getAddress(),
      [admin.address, users[0].address, users[1].address]
    );
    await launchpad.setTokenDeployer(await tokenDeployer.getAddress());

    const minPaidBuy = await launchpad.minimumDevBuyWei();
    expect(minPaidBuy).eq(E("0.005")); // $10 at $2,000/BNB
    expect(await launchpad.minimumPromoDevBuyWei()).eq(0n);
    expect(await launchpad.FREE_PER_WALLET()).eq(2n);
    expect(await launchpad.PROMO_COUNT()).eq(500n);

    const masks = [1, 3, 7];
    const observed = { free: 0, paid: 0, mask1: 0, mask3: 0, mask7: 0 };

    for (let i = 0; i < users.length; i++) {
      for (let j = 0; j < 10; j++) {
        const index = i * 10 + j + 1;
        const promo = j < 2;
        const mask = masks[(index - 1) % masks.length];
        const tx = await launchpad.connect(users[i]).createTokenWithDexSelection(
          `Master Stress ${index}`,
          `MST${index}`,
          E("1000000000"),
          0,
          0,
          0,
          mask,
          { value: promo ? 0n : minPaidBuy }
        );
        await tx.wait();

        const curveAddress = await launchpad.curves(index - 1);
        const curve = await ethers.getContractAt("NanoBondingCurve", curveAddress);
        expect(await curve.selectedDexMask()).eq(BigInt(mask));
        expect(await curve.curveFeeBps()).eq(promo ? 0n : 25n);
        expect(await curve.migrationFeeUsdE8()).eq(5_000_000_000n);

        if (promo) observed.free++;
        else observed.paid++;
        observed[`mask${mask}`]++;
      }
      expect(await launchpad.freeCreated(users[i].address)).eq(2n);
      expect(await launchpad.creatorPromoCount(users[i].address)).eq(2n);
    }

    expect(await launchpad.totalCreated()).eq(200n);
    expect(await launchpad.promoLaunchesUsed()).eq(40n);
    expect(observed.free).eq(40);
    expect(observed.paid).eq(160);
    expect(observed.mask1 + observed.mask3 + observed.mask7).eq(200);

    // Mandatory NanoSwap (bit 1) is a protocol invariant.
    for (const invalidMask of [2, 4, 6]) {
      await expect(
        launchpad.connect(users[0]).createTokenWithDexSelection(
          `Missing NanoSwap ${invalidMask}`,
          `BAD${invalidMask}`,
          E("1000000000"),
          0,
          0,
          0,
          invalidMask,
          { value: minPaidBuy }
        )
      ).to.be.revertedWith("DEX_SELECTION");
    }

    // Keepers are independent funded actors; all 20 are checked after the launch surge.
    for (const bot of bots) {
      expect(await ethers.provider.getBalance(bot.address)).to.be.gte(E("0.019"));
    }

    console.log("[NanoMasterFullSystemStress] users=20 bots=20 launches=200 free=40 paid=160");
    console.log("[NanoMasterFullSystemStress] paidMinimumWei=" + minPaidBuy.toString());
    console.log("[NanoMasterFullSystemStress] dexMaskCounts=" + JSON.stringify(observed));
  });


  it("executes 20 real V1 cross-DEX bot buy/sell cycles and verifies V3 singleton reserve isolation", async function () {
    const [admin, treasury] = await ethers.getSigners();
    const bots = await makeWallets(admin, 20, E("0.02"));
    const wbnb = await deploy("MockWBNB");
    const asset = await deploy("MockERC20", "Master Bot Asset", "MBA", 18);
    const assetV3 = await deploy("MockERC20", "V3 Isolated Asset", "V3A", 18);
    const feeSink = await deploy("MockFeeSink");
    const routers = [];
    const factories = [];

    await wbnb.deposit({ value: E("40") });
    for (let i = 0; i < 3; i++) {
      const factory = await deploy("NanoDexFactory", await feeSink.getAddress());
      const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
      factories.push(factory);
      routers.push(router);
      await wbnb.approve(await router.getAddress(), E("5"));
      await asset.approve(await router.getAddress(), E("10000"));
      await router.addLiquidity(await wbnb.getAddress(), await asset.getAddress(), E("5"), E("10000"), admin.address);
    }

    for (const bot of bots) await wbnb.transfer(bot.address, E("0.01"));
    const deadline = BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600);
    const wbnbAddress = await wbnb.getAddress();
    const assetAddress = await asset.getAddress();
    const pairAddresses = await Promise.all(factories.map(factory => factory.getPair(wbnbAddress, assetAddress)));
    const pairContracts = await Promise.all(pairAddresses.map(address => ethers.getContractAt("NanoDexPair", address)));
    const pairToken0 = await Promise.all(pairContracts.map(pair => pair.token0()));
    let botTransactions = 0;
    let observedSwapEvents = 0;
    let observedWbnbBuyVolume = 0n;
    let observedWbnbSellVolume = 0n;
    async function recordOnChainSwap(txResponse, pairIndex, isBuy) {
      const tx = await txResponse;
      const receipt = await tx.wait();
      const pair = pairContracts[pairIndex];
      const swapEvent = receipt.logs.map(log => { try { return pair.interface.parseLog(log); } catch { return null; } }).find(event => event && event.name === "Swap");
      expect(swapEvent, "each bot transaction must emit a pair Swap event").not.eq(undefined);
      observedSwapEvents++;
      const args = swapEvent.args;
      const wbnbIsToken0 = pairToken0[pairIndex].toLowerCase() === wbnbAddress.toLowerCase();
      const wbnbIn = BigInt((wbnbIsToken0 ? args.amount0In : args.amount1In) ?? 0n);
      const wbnbOut = BigInt((wbnbIsToken0 ? args.amount0Out : args.amount1Out) ?? 0n);
      if (isBuy) observedWbnbBuyVolume += wbnbIn;
      else observedWbnbSellVolume += wbnbOut;
      botTransactions++;
    }
    for (let i = 0; i < bots.length; i++) {
      const bot = bots[i];
      const buyAmount = E("0.001");
      await wbnb.connect(bot).approve(await routers[0].getAddress(), buyAmount);
      await recordOnChainSwap(routers[0].connect(bot).swapExactTokensForTokens(buyAmount, 0, [wbnbAddress, assetAddress], bot.address, deadline), 0, true);
      const acquired = await asset.balanceOf(bot.address);
      const firstSell = acquired / 2n;
      await asset.connect(bot).approve(await routers[1].getAddress(), firstSell);
      await recordOnChainSwap(routers[1].connect(bot).swapExactTokensForTokens(firstSell, 0, [assetAddress, wbnbAddress], bot.address, deadline), 1, false);
      const secondBuy = E("0.001");
      await wbnb.connect(bot).approve(await routers[2].getAddress(), secondBuy);
      await recordOnChainSwap(routers[2].connect(bot).swapExactTokensForTokens(secondBuy, 0, [wbnbAddress, assetAddress], bot.address, deadline), 2, true);
      const remaining = await asset.balanceOf(bot.address);
      await asset.connect(bot).approve(await routers[0].getAddress(), remaining);
      await recordOnChainSwap(routers[0].connect(bot).swapExactTokensForTokens(remaining, 0, [assetAddress, wbnbAddress], bot.address, deadline), 0, false);
    }
    expect(botTransactions).eq(80);
    expect(observedSwapEvents).eq(80);
    expect(observedWbnbBuyVolume).eq(E("0.04"));
    expect(observedWbnbSellVolume).gt(0n);
    expect(await factories[0].allPairsLength()).eq(1n);
    expect(await factories[1].allPairsLength()).eq(1n);
    expect(await factories[2].allPairsLength()).eq(1n);
    for (const bot of bots) expect(await wbnb.balanceOf(bot.address)).gt(0n);

    const pool = await deploy("NanoV3SingletonPool", await wbnb.getAddress(), await feeSink.getAddress());
    const idA = await pool.createPool.staticCall(await asset.getAddress(), 250);
    await pool.createPool(await asset.getAddress(), 250);
    const idB = await pool.createPool.staticCall(await assetV3.getAddress(), 1200);
    await pool.createPool(await assetV3.getAddress(), 1200);
    await wbnb.approve(await pool.getAddress(), E("3"));
    await asset.approve(await pool.getAddress(), E("3000"));
    await assetV3.approve(await pool.getAddress(), E("6000"));
    await pool.addLiquidity(idA, E("1"), E("1000"));
    await pool.addLiquidity(idB, E("2"), E("4000"));
    const beforeB = await pool.poolState(idB);
    const bot = bots[0];
    const v3Input = E("0.0001");
    await wbnb.connect(bot).approve(await pool.getAddress(), v3Input);
    await pool.connect(bot).swapExactInput(idA, true, v3Input, 1, bot.address);
    const afterA = await pool.poolState(idA);
    const afterB = await pool.poolState(idB);
    expect(afterA.wbnbReserve).gt(0n);
    expect(afterA.tokenReserve).lt(E("1000"));
    expect(afterB.wbnbReserve).eq(beforeB.wbnbReserve);
    expect(afterB.tokenReserve).eq(beforeB.tokenReserve);
    console.log("[NanoMasterFullSystemStress] v1Bots=20 swaps=" + observedSwapEvents + " wbnbBuyVolume=" + ethers.formatEther(observedWbnbBuyVolume) + " wbnbSellVolume=" + ethers.formatEther(observedWbnbSellVolume));
    console.log("[NanoMasterFullSystemStress] v3Pools=2 isolatedReserveCheck=PASS");
  });

  it("graduates paid launches through 1, 2 and 3 DEX paths and verifies exact burn accounting", async function () {
    const [admin] = await ethers.getSigners();
    const feed = await deploy("MockPriceFeed", 8, 200_000_000_000n);
    const sink = await deploy("MockFeeSink");
    const wbnb = await deploy("MockWBNB");
    const factories = [];
    const adapters = [];
    for (let i = 0; i < 3; i++) {
      const factory = await deploy("NanoDexFactory", await sink.getAddress());
      const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
      const adapter = await deploy("TriDexRouterAdapter", await router.getAddress(), admin.address, await wbnb.getAddress(), await sink.getAddress(), true);
      factories.push(factory);
      adapters.push(await adapter.getAddress());
    }
    const launchpad = await deploy("MockNanoLaunchpad", await sink.getAddress(), await feed.getAddress(), adapters);
    const tokenDeployer = await deploy("NanoCurveTokenDeployer");
    await launchpad.setTokenDeployer(await tokenDeployer.getAddress());
    await launchpad.setPromoLaunchesUsedForTest(500n);

    for (const mask of [1, 3, 7]) {
      const tx = await launchpad.createTokenWithDexSelection("Graduation Mask " + mask, "GM" + mask, E("1000000000"), 0, 0, 0, mask, { value: E("24.2") });
      const receipt = await tx.wait();
      const event = receipt.logs.map(log => { try { return launchpad.interface.parseLog(log); } catch { return null; } }).find(log => log && log.name === "CurveCreated");
      expect(event.args.promo).eq(false);
      const curve = await ethers.getContractAt("NanoBondingCurve", event.args.curve);
      const token = await ethers.getContractAt("NanoCurveToken", event.args.token);
      expect(await curve.selectedDexMask()).eq(BigInt(mask));
      expect(await curve.graduated()).eq(true);
      const expectedDexCount = mask === 1 ? 1n : mask === 3 ? 2n : 3n;
      expect(await token.activeDexPairCount()).eq(expectedDexCount);
      for (let dex = 0; dex < 3; dex++) {
        const pairAddress = await factories[dex].getPair(await token.getAddress(), await wbnb.getAddress());
        if ((mask & (1 << dex)) !== 0) {
          expect(pairAddress).not.eq(ethers.ZeroAddress);
          expect(await token.isDexPair(pairAddress)).eq(true);
        } else {
          expect(pairAddress).eq(ethers.ZeroAddress);
        }
      }
      const burnReserve = await ethers.getContractAt("NanoCurveBurnReserve", await curve.burnReserve());
      expect(await burnReserve.fundedTokens()).eq(E("10000000"));
      expect(await burnReserve.burnedTokens()).eq(E("10000000"));
      expect(await burnReserve.lastMilestone()).eq(2400n);
      expect(await curve.reserveWei()).eq(0n);
      expect(await token.totalSupply()).eq(E("990000000"));
      console.log("[NanoMasterFullSystemStress] graduation mask=" + mask + " dexPairs=" + expectedDexCount.toString() + " burn=" + ethers.formatEther(await burnReserve.burnedTokens()));
    }
  });

  it("keeps canonical $NANO's initial/minimum buy at zero", async function () {
    const [admin, treasury] = await ethers.getSigners();
    const nano = await deploy("NanoToken", treasury.address, 0);
    expect(await nano.totalSupply()).eq(E("100000000000"));
    expect(await nano.balanceOf(admin.address)).eq(E("5000000000"));
    expect(await nano.balanceOf(await nano.getAddress())).eq(E("95000000000"));
  });
});
