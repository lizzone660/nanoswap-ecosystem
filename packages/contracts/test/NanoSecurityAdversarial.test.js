const { expect } = require("chai");
const { ethers } = require("hardhat");
const E = ethers.parseEther;

describe("NanoSwap adversarial security regressions", function () {
  async function deploy(name, ...args) { const c = await (await ethers.getContractFactory(name)).deploy(...args); await c.waitForDeployment(); return c; }

  it("fails closed on zero, stale and incomplete Chainlink rounds (no stale-price fallback is configured)", async function () {
    const [owner, treasury, developer, buyer, w1, w2, w3] = await ethers.getSigners();
    const feed = await deploy("AdversarialChainlinkFeed", 8, 200000000000n);
    const nano = await deploy("NanoToken", treasury.address, E("100000000000"));
    const wbnb = await deploy("MockWBNB");
    const factory = await deploy("NanoDexFactory", treasury.address);
    const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
    const controller = await deploy("NanoMigrationController", await nano.getAddress(), developer.address, await router.getAddress(), await wbnb.getAddress(), await feed.getAddress(), [w1.address, w2.address, w3.address]);
    await nano.setMigrationController(await controller.getAddress());
    expect(await controller.targetBnbWei()).gt(0n);
    await feed.setRound(2, 0, (await ethers.provider.getBlock("latest")).timestamp, 2);
    await expect(controller.targetBnbWei()).revertedWith("BAD_BNB_ORACLE");
    await feed.setRound(3, 200000000000n, (await ethers.provider.getBlock("latest")).timestamp - 86401, 3);
    await expect(controller.targetBnbWei()).revertedWith("BAD_BNB_ORACLE");
    await feed.setRound(4, 200000000000n, (await ethers.provider.getBlock("latest")).timestamp, 3);
    await expect(controller.targetBnbWei()).revertedWith("BAD_BNB_ORACLE");
  });

  it("removes shared token reserve APIs that could cross-debit customer strategies", async function () {
    const [owner, treasury] = await ethers.getSigners();
    const wbnb = await deploy("MockWBNB");
    const token = await deploy("MockERC20", "Asset", "AST", 18);
    const router = await deploy("MockArbitrageRouter");
    const vault = await deploy("NanoMMVault", treasury.address, await token.getAddress(), await wbnb.getAddress(), await router.getAddress(), await router.getAddress(), await router.getAddress());
    for (const name of ["rebalanceSwap", "allocateTokenReserve", "executeSignedRebalance", "executeSignedTriDexArbitrage"]) {
      expect(vault.interface.fragments.some(f => f.type === "function" && f.name === name)).eq(false);
    }
    expect(vault.interface.fragments.some(f => f.type === "function" && f.name === "executeStrategyTrade")).eq(true);
  });

  it("uses the configured WBNB/USDT DEX quote as a fallback when Chainlink is zero or stale", async function () {
    const [owner] = await ethers.getSigners();
    const nano = await deploy("MockERC20", "Nano", "NANO", 18);
    const usdt = await deploy("MockERC20", "Tether", "USDT", 18);
    const wbnb = await deploy("MockWBNB");
    const router = await deploy("MockV2Router");
    const feed = await deploy("AdversarialChainlinkFeed", 8, 200000000000n);
    const treasury = await deploy("NanoTreasurySplitter", owner.address, await nano.getAddress(), await usdt.getAddress());
    await treasury.configureSettlement(await wbnb.getAddress(), await router.getAddress(), await feed.getAddress(), 100, 86400);
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    await feed.setRound(2, 0, now, 2);
    await owner.sendTransaction({ to: await treasury.getAddress(), value: E("1") });
    expect(await treasury.devAccruedWbnb()).eq(E("0.5"));
    expect(await treasury.ecosystemAccruedWbnb()).eq(E("0.5"));
    await feed.setRound(3, 200000000000n, now - 86401, 3);
    await owner.sendTransaction({ to: await treasury.getAddress(), value: E("1") });
    expect(await treasury.devAccruedWbnb()).eq(E("1"));
    expect(await treasury.ecosystemAccruedWbnb()).eq(E("1"));
    expect(await treasury.devAccruedUsdE8()).eq(100000000n);
    expect(await treasury.ecosystemAccruedUsdE8()).eq(100000000n);
  });

  it("queues canonical NANO DEX tax during the swap and converts it after the pair call returns", async function () {
    const [owner, trader] = await ethers.getSigners();
    const placeholderNano = await deploy("MockERC20", "Placeholder", "PH", 18);
    const usdt = await deploy("MockERC20", "Tether", "USDT", 18);
    const wbnb = await deploy("MockWBNB");
    const feed = await deploy("AdversarialChainlinkFeed", 8, 200000000000n);
    const treasury = await deploy("NanoTreasurySplitter", owner.address, await placeholderNano.getAddress(), await usdt.getAddress());
    const token = await deploy("NanoToken", await treasury.getAddress(), E("100000000000"));
    const factory = await deploy("NanoDexFactory", await treasury.getAddress());
    await treasury.setFeeSourceFactory(await factory.getAddress(), true);
    const router = await deploy("NanoDexRouter", await factory.getAddress(), await wbnb.getAddress());
    await treasury.configureSettlement(await wbnb.getAddress(), await router.getAddress(), await feed.getAddress(), 100, 86400);
    await wbnb.deposit({ value: E("10") });
    await token.approve(await router.getAddress(), E("1000000"));
    await wbnb.approve(await router.getAddress(), E("10"));
    await router.addLiquidity(await token.getAddress(), await wbnb.getAddress(), E("1000000"), E("10"), owner.address);
    const pair = await factory.getPair(await token.getAddress(), await wbnb.getAddress());
    await token.setNanoSwapPair(pair);
    await token.setTradingLaunched();
    await wbnb.connect(trader).deposit({ value: E("1") });
    await wbnb.connect(trader).approve(await router.getAddress(), E("1"));
    const deadline = (await ethers.provider.getBlock("latest")).timestamp + 120;
    await router.connect(trader).swapExactTokensForTokensSupportingFeeOnTransferTokens(E("0.1"), 0, [await wbnb.getAddress(), await token.getAddress()], trader.address, deadline);
    const queued = await treasury.pendingFeeAmounts(await token.getAddress());
    expect(queued).gt(0n);
    const devBefore = await treasury.devAccruedWbnb();
    await treasury.processPendingERC20Fees(await token.getAddress(), queued);
    expect(await treasury.pendingFeeAmounts(await token.getAddress())).eq(0n);
    expect(await treasury.devAccruedWbnb()).gt(devBefore);
  });


  it("rejects fee-credit calls from arbitrary contracts even when the treasury holds WBNB", async function () {
    const [owner] = await ethers.getSigners();
    const nano = await deploy("MockERC20", "Nano", "NANO", 18);
    const usdt = await deploy("MockERC20", "Tether", "USDT", 18);
    const wbnb = await deploy("MockWBNB");
    const router = await deploy("MockV2Router");
    const feed = await deploy("AdversarialChainlinkFeed", 8, 200000000000n);
    const treasury = await deploy("NanoTreasurySplitter", owner.address, await nano.getAddress(), await usdt.getAddress());
    await treasury.configureSettlement(await wbnb.getAddress(), await router.getAddress(), await feed.getAddress(), 100, 86400);
    const attacker = await deploy("MockFeeNotifier");
    await wbnb.deposit({ value: E("1") });
    await wbnb.transfer(await treasury.getAddress(), E("1"));
    await expect(attacker.notify(await treasury.getAddress(), await wbnb.getAddress(), E("1"))).revertedWith("FEE_SOURCE");
    expect(await treasury.devAccruedWbnb()).eq(0n);
  });

  it("binds the gasless relayer fee to the user's signature", async function () {
    const [owner, user, relayer] = await ethers.getSigners();
    const placeholderNano = await deploy("MockERC20", "Placeholder", "PH", 18);
    const usdt = await deploy("MockERC20", "Tether", "USDT", 18);
    const wbnb = await deploy("MockWBNB");
    const router = await deploy("MockV2Router");
    const feed = await deploy("AdversarialChainlinkFeed", 8, 200000000000n);
    const treasury = await deploy("NanoTreasurySplitter", owner.address, await placeholderNano.getAddress(), await usdt.getAddress());
    await treasury.configureSettlement(await wbnb.getAddress(), await router.getAddress(), await feed.getAddress(), 100, 86400);
    const engine = await deploy("NanoV3YieldAndSocialEngine", await wbnb.getAddress(), await usdt.getAddress(), await treasury.getAddress(), "0x000000000000000000000000000000000000dEaD");
    await treasury.setFeeSource(await engine.getAddress(), true);
    const target = await deploy("MockERC20", "Target", "TGT", 18);
    await engine.setRelayer(relayer.address, true);
    await wbnb.connect(user).deposit({ value: E("1") });
    await wbnb.connect(user).approve(await engine.getAddress(), E("1"));
    const callData = target.interface.encodeFunctionData("mint", [user.address, 1n]);
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const deadline = (await ethers.provider.getBlock("latest")).timestamp + 3600;
    const fee = E("0.01");
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const digestFor = (amount, nonce) => ethers.keccak256(coder.encode(
      ["address", "uint256", "address", "address", "address", "bytes32", "uint256", "uint256", "uint256"],
      [engine.target, chainId, user.address, relayer.address, target.target, ethers.keccak256(callData), amount, nonce, deadline]
    ));
    const signature = await user.signMessage(ethers.getBytes(digestFor(fee, 0n)));
    await engine.connect(relayer).gaslessUSDT(user.address, target.target, callData, fee, 0, deadline, signature);
    expect(await target.balanceOf(user.address)).eq(1n);
    const alteredFeeSignature = await user.signMessage(ethers.getBytes(digestFor(fee, 1n)));
    await expect(engine.connect(relayer).gaslessUSDT(user.address, target.target, callData, E("0.02"), 1, deadline, alteredFeeSignature)).to.be.revertedWith("SIGNATURE");
  });

  it("keeps V3 net liquidity reserves separate from exact WBNB fee credits in both swap directions", async function () {
    const [owner, trader] = await ethers.getSigners();
    const placeholderNano = await deploy("MockERC20", "Placeholder", "PH", 18);
    const usdt = await deploy("MockERC20", "Tether", "USDT", 18);
    const token = await deploy("MockERC20", "V3 Token", "V3T", 18);
    const wbnb = await deploy("MockWBNB");
    const router = await deploy("MockV2Router");
    const feed = await deploy("AdversarialChainlinkFeed", 8, 200000000000n);
    const treasury = await deploy("NanoTreasurySplitter", owner.address, await placeholderNano.getAddress(), await usdt.getAddress());
    await treasury.configureSettlement(await wbnb.getAddress(), await router.getAddress(), await feed.getAddress(), 100, 86400);
    const pool = await deploy("NanoV3SingletonPool", await wbnb.getAddress(), await treasury.getAddress());
    await treasury.setFeeSource(await pool.getAddress(), true);
    const poolId = await pool.createPool.staticCall(await token.getAddress(), 250);
    await pool.createPool(await token.getAddress(), 250);
    await wbnb.deposit({ value: E("100") });
    await wbnb.approve(await pool.getAddress(), E("100"));
    await token.approve(await pool.getAddress(), E("1000000"));
    await pool.addLiquidity(poolId, E("100"), E("1000000"));

    const firstFee = E("1") * 250n / 1_000_000n;
    const firstReserve = await pool.pools(poolId);
    await wbnb.connect(trader).deposit({ value: E("1") });
    await wbnb.connect(trader).approve(await pool.getAddress(), E("1"));
    await pool.connect(trader).swapExactInput(poolId, true, E("1"), 0, trader.address);
    const afterBuy = await pool.pools(poolId);
    expect(afterBuy.wbnbReserve).eq(firstReserve.wbnbReserve + E("1") - firstFee);
    expect(await wbnb.balanceOf(await treasury.getAddress())).eq(firstFee);
    expect(await treasury.devAccruedWbnb()).eq(firstFee / 2n);
    expect(await treasury.ecosystemAccruedWbnb()).eq(firstFee / 2n);

    const sellAmount = E("1000");
    const beforeSell = await pool.pools(poolId);
    const grossOut = sellAmount * beforeSell.wbnbReserve / (beforeSell.tokenReserve + sellAmount);
    const secondFee = grossOut * 250n / 1_000_000n;
    const secondOut = grossOut - secondFee;
    const treasuryBeforeSell = await wbnb.balanceOf(await treasury.getAddress());
    const devBeforeSell = await treasury.devAccruedWbnb();
    const userBeforeSell = await wbnb.balanceOf(trader.address);
    await token.connect(trader).approve(await pool.getAddress(), sellAmount);
    await pool.connect(trader).swapExactInput(poolId, false, sellAmount, 0, trader.address);
    const afterSell = await pool.pools(poolId);
    expect(afterSell.wbnbReserve).eq(beforeSell.wbnbReserve - grossOut);
    expect(await wbnb.balanceOf(await treasury.getAddress())).eq(treasuryBeforeSell + secondFee);
    expect(await wbnb.balanceOf(trader.address)).eq(userBeforeSell + secondOut);
    expect(await treasury.devAccruedWbnb()).eq(devBeforeSell + secondFee / 2n);
    expect(await treasury.ecosystemAccruedWbnb()).eq(firstFee / 2n + secondFee / 2n);
  });

});
