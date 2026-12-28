const { expect } = require("chai");
const { ethers } = require("hardhat");
const E = ethers.parseEther;

describe("NanoSwap V2 Step 1 — permanent anti-dump and execution protections", function () {
  let owner, treasury, controller, alice, bob, carol;
  async function deploy(name, ...args) {
    const F = await ethers.getContractFactory(name);
    const c = await F.deploy(...args);
    await c.waitForDeployment();
    return c;
  }
  beforeEach(async function () {
    [owner, treasury, controller, alice, bob, carol] = await ethers.getSigners();
  });

  it("executes a master-signed EIP-712 rebalance for an ephemeral keeper without an on-chain keeper whitelist", async function () {
    const token = await deploy("MockERC20", "Asset", "AST", 18);
    const wbnb = await deploy("MockWBNB");
    const sink = await deploy("MockFeeSink");
    const factory = await deploy("NanoDexFactory", await sink.getAddress());
    const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
    await token.approve(await router.getAddress(), E("1000"));
    await wbnb.deposit({ value: E("10") });
    await wbnb.approve(await router.getAddress(), E("10"));
    await router.addLiquidity(await wbnb.getAddress(), await token.getAddress(), E("10"), E("1000"), owner.address);
    const vault = await deploy("NanoMMVault", await sink.getAddress(), await token.getAddress(), await wbnb.getAddress(), await router.getAddress(), await router.getAddress(), await router.getAddress());
    await wbnb.deposit({ value: E("1") });
    await wbnb.transfer(await vault.getAddress(), E("1"));
    const nonce = 0n;
    const block = await ethers.provider.getBlock("latest");
    const deadline = BigInt(block.timestamp + 120);
    const domain = { name: "NanoMMVault", version: "1", chainId: (await ethers.provider.getNetwork()).chainId, verifyingContract: await vault.getAddress() };
    const types = { Rebalance: [
      { name: "keeper", type: "address" }, { name: "router", type: "address" },
      { name: "tokenIn", type: "address" }, { name: "tokenOut", type: "address" },
      { name: "amountIn", type: "uint256" }, { name: "minOut", type: "uint256" },
      { name: "deadline", type: "uint256" }, { name: "nonce", type: "uint256" }
    ]};
    const value = { keeper: alice.address, router: await router.getAddress(), tokenIn: await wbnb.getAddress(), tokenOut: await token.getAddress(), amountIn: E("1"), minOut: 1n, deadline, nonce };
    const signature = await owner.signTypedData(domain, types, value);
    await vault.connect(alice).executeSignedRebalance(alice.address, value.router, value.tokenIn, value.tokenOut, value.amountIn, value.minOut, deadline, nonce, signature);
    expect(await vault.keeperNonces(alice.address)).eq(1n);
    expect(await token.balanceOf(await vault.getAddress())).gt(0n);
    await expect(vault.connect(alice).executeSignedRebalance(alice.address, value.router, value.tokenIn, value.tokenOut, value.amountIn, value.minOut, deadline, nonce, signature)).revertedWith("NONCE");
  });

  it("routes 30% of the 1% curve fee immediately to NanoMMVault and accumulates only 70% for the developer", async function () {
    const feed = await deploy("NanoMigrationMockPriceFeed", 8, 100000n * 100000000n);
    const token = await deploy("NanoToken", treasury.address, E("1"));
    const wbnb = await deploy("MockWBNB");
    const sink = await deploy("MockFeeSink");
    const factory = await deploy("NanoDexFactory", await sink.getAddress());
    const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
    const vault = await deploy("NanoMMVault", await sink.getAddress(), await token.getAddress(), await wbnb.getAddress(), await router.getAddress(), await router.getAddress(), await router.getAddress());
    const controller = await deploy("NanoMigrationController", await token.getAddress(), owner.address, await router.getAddress(), await wbnb.getAddress(), await feed.getAddress(), [owner.address, alice.address, bob.address]);
    await controller.setMMVault(await vault.getAddress());
    await token.setMigrationController(await controller.getAddress());
    const amount = E("0.02"), fee = amount / 100n, expectedVault = fee * 30n / 100n;
    const beforeVault = await ethers.provider.getBalance(await vault.getAddress());
    await controller.connect(alice).buy(0, { value: amount });
    expect(await ethers.provider.getBalance(await vault.getAddress()) - beforeVault).eq(expectedVault);
    expect(await controller.totalCurveFeesToMMVault()).eq(expectedVault);
    expect(await controller.pendingCurveFees()).eq(0n);
  });

  it("keeps NanoToken 2% MaxTx and 2% MaxWallet permanently active after launch", async function () {
    const token = await deploy("NanoToken", treasury.address, E("1"));
    await token.setMigrationController(controller.address);
    await token.connect(controller).transfer(alice.address, E("4000000000"));
    await token.connect(controller).transfer(carol.address, E("2000000000"));
    await token.setTradingLaunched();
    expect(await token.MAX_TX()).eq(E("2000000000"));
    expect(await token.MAX_WALLET()).eq(E("2000000000"));
    await expect(token.connect(alice).transfer(bob.address, E("2000000001"))).revertedWith("MAX_TX");
    await token.connect(alice).transfer(bob.address, E("2000000000"));
    await ethers.provider.send("evm_increaseTime", [26 * 24 * 60 * 60]);
    await ethers.provider.send("evm_mine", []);
    await expect(token.connect(controller).transfer(carol.address, 1)).revertedWith("MAX_WALLET");
    expect(await token.balanceOf(carol.address)).eq(E("2000000000"));
  });

  it("forces every NanoCurveToken public wallet to a fixed 2% cap and limits curve trades to 2%", async function () {
    const curve = (await ethers.getSigners())[7];
    const token = await deploy("NanoCurveToken", "Curve Asset", "CURVE", E("1000"), owner.address, curve.address, treasury.address, 0, 0, 0, [ethers.ZeroAddress, ethers.ZeroAddress, ethers.ZeroAddress]);
    expect(await token.maxWalletBps()).eq(200n);
    expect(await token.maxWallet()).eq(E("20"));
    expect(await token.maxTx()).eq(E("20"));
    await token.connect(curve).transfer(alice.address, E("20"));
    await expect(token.connect(curve).transfer(alice.address, 1)).revertedWith("MAX_WALLET");
    await expect(token.connect(curve).transfer(bob.address, E("20.01"))).revertedWith("MAX_TX");
  });

  it("blocks opposite-direction same-block pair trades and permits the explicitly whitelisted NanoBotRouter", async function () {
    const token = await deploy("NanoToken", treasury.address, E("1"));
    const wbnb = await deploy("MockWBNB");
    const sink = await deploy("MockFeeSink");
    const factory = await deploy("NanoDexFactory", await sink.getAddress());
    const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
    await factory.createPair(await token.getAddress(), await wbnb.getAddress());
    const pairAddress = await factory.getPair(await token.getAddress(), await wbnb.getAddress());
    const pair = await ethers.getContractAt("NanoDexPair", pairAddress);
    await token.approve(await router.getAddress(), E("1000000"));
    await wbnb.deposit({ value: E("10") });
    await wbnb.approve(await router.getAddress(), E("10"));
    await router.addLiquidity(await token.getAddress(), await wbnb.getAddress(), E("1000000"), E("10"), owner.address);
    await token.transfer(alice.address, E("100"));
    await wbnb.deposit({ value: E("1") });
    await wbnb.transfer(alice.address, E("1"));
    await wbnb.connect(alice).approve(await router.getAddress(), E("1"));
    await token.connect(alice).approve(await router.getAddress(), E("100"));
    const buyPath = [await wbnb.getAddress(), await token.getAddress()];
    const sellPath = [await token.getAddress(), await wbnb.getAddress()];
    const block = await ethers.provider.getBlock("latest");
    const deadline = BigInt(block.timestamp + 600);
    await ethers.provider.send("evm_setAutomine", [false]);
    let first;
    let second;
    try {
      first = await router.connect(alice).swapExactTokensForTokens(E("0.1"), 1, buyPath, alice.address, deadline);
      second = await router.connect(alice).swapExactTokensForTokens(E("1"), 1, sellPath, alice.address, deadline);
      await ethers.provider.send("evm_mine", []);
      await first.wait();
      let reverted = false;
      try { await second.wait(); } catch (_) { reverted = true; }
      expect(reverted).eq(true);
    } finally {
      await ethers.provider.send("evm_setAutomine", [true]);
    }
    const bot = await deploy("NanoBotRouter", await router.getAddress(), await sink.getAddress());
    await factory.setTraderExempt(await bot.getAddress(), true);
    expect(await pair.traderExempt(await bot.getAddress())).eq(true);
  });

  it("executes stealthSwap with an exact block deadline, zero quote slippage and a 5 BPS treasury fee", async function () {
    const token = await deploy("NanoToken", treasury.address, E("1"));
    const wbnb = await deploy("MockWBNB");
    const sink = await deploy("MockFeeSink");
    const factory = await deploy("NanoDexFactory", await sink.getAddress());
    const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
    await factory.createPair(await token.getAddress(), await wbnb.getAddress());
    await token.approve(await router.getAddress(), E("1000000"));
    await wbnb.deposit({ value: E("10") });
    await wbnb.approve(await router.getAddress(), E("10"));
    await router.addLiquidity(await token.getAddress(), await wbnb.getAddress(), E("1000000"), E("10"), owner.address);
    const bot = await deploy("NanoBotRouter", await router.getAddress(), await sink.getAddress());
    await factory.setTraderExempt(await bot.getAddress(), true);
    await wbnb.deposit({ value: E("1") });
    await wbnb.transfer(alice.address, E("1"));
    await wbnb.connect(alice).approve(await bot.getAddress(), E("1"));
    const amount = E("1");
    const fee = amount * 5n / 10_000n;
    const net = amount - fee;
    const path = [await wbnb.getAddress(), await token.getAddress()];
    const quote = await router.getAmountsOut(net, path);
    const beforeFee = await wbnb.balanceOf(await sink.getAddress());
    const current = await ethers.provider.getBlockNumber();
    await bot.connect(alice).stealthSwap(await wbnb.getAddress(), amount, quote[1], path, current + 1);
    const pairFee = net * 10n / 10_000n;
    expect(await wbnb.balanceOf(await sink.getAddress()) - beforeFee).eq(fee + pairFee);
    await expect(bot.connect(alice).stealthSwap(await wbnb.getAddress(), amount, quote[1], path, current + 1)).revertedWith("STEALTH_BLOCK");
  });

  it("sets the $50K holding bonus to 100 NANO and a five-million-winner maximum", async function () {
    const token = await deploy("NanoToken", treasury.address, E("1"));
    const wbnb = await deploy("MockWBNB");
    const feed = await deploy("MockPriceFeed", 8, 200_000_000_000n);
    const pair = await deploy("MockAsiaPair");
    const factory = await deploy("MockAsiaFactory", await pair.getAddress());
    const router = await deploy("MockAsiaRouter", await factory.getAddress(), await wbnb.getAddress(), await token.getAddress());
    const hub = await deploy("NanoRebateAndAsiaHub", await token.getAddress(), await wbnb.getAddress(), await treasury.getAddress(), await router.getAddress(), await feed.getAddress());
    expect(await hub.HOLDING_BONUS()).eq(E("100"));
    expect(await hub.MAX_REWARD_RESERVE() / await hub.HOLDING_BONUS()).eq(5_000_000n);
  });

  it("sells permanent $2,500 source licenses and renewable $1,999/30-day bot subscriptions at Chainlink BNB/USD rates", async function () {
    const feed = await deploy("MockPriceFeed", 8, 200_000_000_000n); // $2,000 per BNB
    const sink = await deploy("MockFeeSink");
    const launchpad = await deploy("NanoLaunchpad", await sink.getAddress(), await feed.getAddress(), [owner.address, owner.address, owner.address]);
  const curveTokenDeployer0 = await deploy("NanoCurveTokenDeployer");
  await launchpad.setTokenDeployer(await curveTokenDeployer0.getAddress());
    const suite = await deploy("NanoCreatorSuite", await launchpad.getAddress(), await sink.getAddress());
    const lifetimeFee = await suite.feeInWei(2500n * 10n ** 8n);
    const monthlyFee = await suite.feeInWei(1999n * 10n ** 8n);
    expect(lifetimeFee).eq(E("1.25"));
    expect(monthlyFee).eq(E("0.9995"));
    await suite.connect(alice).purchaseBotSourceLicense({ value: lifetimeFee });
    expect(await suite.hasLifetimeBotLicense(alice.address)).eq(true);
    await expect(suite.connect(alice).purchaseBotSourceLicense({ value: lifetimeFee })).revertedWith("LICENSE_EXISTS");
    await suite.connect(bob).subscribeMonthlyBot(1, { value: monthlyFee });
    const firstExpiry = await suite.botSubscriptionExpiry(bob.address);
    expect(await suite.isBotSubscriptionActive(bob.address)).eq(true);
    await suite.connect(bob).subscribeMonthlyBot(1, { value: monthlyFee });
    const secondExpiry = await suite.botSubscriptionExpiry(bob.address);
    expect(secondExpiry).gt(firstExpiry);
    await ethers.provider.send("evm_increaseTime", [61 * 24 * 60 * 60]);
    await ethers.provider.send("evm_mine", []);
    expect(await suite.isBotSubscriptionActive(bob.address)).eq(false);
    await suite.connect(bob).subscribeMonthlyBot(1, { value: monthlyFee });
    expect(await suite.isBotSubscriptionActive(bob.address)).eq(true);
    expect(await ethers.provider.getBalance(await sink.getAddress())).eq(lifetimeFee + monthlyFee * 3n);
  });
});
