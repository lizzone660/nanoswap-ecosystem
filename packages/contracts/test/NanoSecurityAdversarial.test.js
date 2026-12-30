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

  it("rejects unauthorized keeper and owner calls and preserves independent per-token WBNB reserves", async function () {
    const [owner, treasury, keeper, outsider] = await ethers.getSigners();
    const wbnb = await deploy("MockWBNB");
    const tokenA = await deploy("MockERC20", "Asset A", "A", 18);
    const tokenB = await deploy("MockERC20", "Asset B", "B", 18);
    const buy = await deploy("MockArbitrageRouter");
    const sell = await deploy("MockArbitrageRouter");
    const nanoRouter = await deploy("MockArbitrageRouter");
    const vault = await deploy("NanoMMVault", treasury.address, await tokenA.getAddress(), await wbnb.getAddress(), await nanoRouter.getAddress(), await buy.getAddress(), await sell.getAddress());
    await expect(vault.connect(outsider).setKeeper(outsider.address, true)).reverted;
    await expect(vault.connect(outsider).rebalanceSwap(await buy.getAddress(), await tokenA.getAddress(), await tokenB.getAddress(), 1, 0, (await ethers.provider.getBlock("latest")).timestamp + 60)).revertedWith("KEEPER");
    await (await wbnb.deposit({ value: E("10") })).wait();
    await (await wbnb.transfer(await vault.getAddress(), E("10"))).wait();
    await vault.allocateTokenReserve(await tokenA.getAddress(), E("2"));
    await vault.allocateTokenReserve(await tokenB.getAddress(), E("3"));
    expect(await vault.tokenWbnbReserves(await tokenA.getAddress())).eq(E("2"));
    expect(await vault.tokenWbnbReserves(await tokenB.getAddress())).eq(E("3"));
    expect(await vault.totalAllocatedWbnb()).eq(E("5"));
    await expect(vault.allocateTokenReserve(await tokenB.getAddress(), E("6"))).revertedWith("UNALLOCATED_WBNB");
    expect(await vault.tokenWbnbReserves(await tokenA.getAddress())).eq(E("2"));
    expect(await vault.tokenWbnbReserves(await tokenB.getAddress())).eq(E("3"));
  });

  it("blocks a malicious router's nested rebalance call with the reentrancy guard", async function () {
    const [owner, treasury] = await ethers.getSigners();
    const tokenA = await deploy("MockERC20", "Asset A", "A", 18);
    const tokenB = await deploy("MockERC20", "Asset B", "B", 18);
    const attacker = await deploy("ReentrantMockRouter");
    const other = await deploy("MockArbitrageRouter");
    const vault = await deploy("NanoMMVault", treasury.address, await tokenA.getAddress(), await tokenB.getAddress(), await attacker.getAddress(), await other.getAddress(), await other.getAddress());
    await attacker.setVault(await vault.getAddress());
    await vault.setKeeper(await attacker.getAddress(), true);
    await tokenA.transfer(await vault.getAddress(), E("10"));
    const deadline = (await ethers.provider.getBlock("latest")).timestamp + 120;
    await vault.rebalanceSwap(await attacker.getAddress(), await tokenA.getAddress(), await tokenB.getAddress(), E("1"), 0, deadline);
    expect(await attacker.reentryAttempted()).eq(true);
    expect(await attacker.reentryBlocked()).eq(true);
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
