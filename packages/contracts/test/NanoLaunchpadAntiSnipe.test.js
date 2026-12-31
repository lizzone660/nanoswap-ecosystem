const { expect } = require("chai");
const { ethers } = require("hardhat");
const E = ethers.parseEther;

describe("NanoLaunchpad promotional anti-snipe protections", function () {
  let owner, creator, buyer, treasury, launch, curve, token, promoMin;
  async function deploy(name, ...args) {
    const F = await ethers.getContractFactory(name);
    const c = await F.deploy(...args);
    await c.waitForDeployment();
    return c;
  }
  beforeEach(async function () {
    [owner, creator, buyer, treasury] = await ethers.getSigners();
    const feed = await deploy("MockPriceFeed", 8, 200_000_000_000n);
    const sink = await deploy("MockFeeSink");
    launch = await deploy("NanoLaunchpad", await sink.getAddress(), await feed.getAddress(), [owner.address, buyer.address, treasury.address]);
  const curveTokenDeployer0 = await deploy("NanoCurveTokenDeployer");
  await launch.setTokenDeployer(await curveTokenDeployer0.getAddress());
    promoMin = await launch.minimumPromoDevBuyWei();
    const tx = await launch.connect(creator).createToken("Promo Guard", "PG", E("1000000000"), 0, 0, 200);
    const receipt = await tx.wait();
    const event = receipt.logs.map(log => { try { return launch.interface.parseLog(log); } catch { return null; } }).find(x => x && x.name === "CurveCreated");
    token = await ethers.getContractAt("NanoCurveToken", event.args.token);
    curve = await ethers.getContractAt("NanoBondingCurve", event.args.curve);
  });

  it("keeps the 500 promotional-launch cutoff free and prices the regular minimum at $10", async function () {
    expect(await launch.PROMO_COUNT()).eq(500n);
    expect(await launch.curveFeeBpsForIndex(500)).eq(0n);
    expect(await launch.curveFeeBpsForIndex(501)).eq(25n);
    expect(await launch.migrationFeeUsdE8ForIndex(500)).eq(5_000_000_000n);
    expect(await launch.migrationFeeUsdE8ForIndex(501)).eq(5_000_000_000n);
    expect(await launch.minimumDevBuyWei()).eq(E("0.005"));
    expect(promoMin).eq(0n);
    const nextLaunch = await deploy("NanoLaunchpad", await launch.treasury(), await launch.priceFeed(), [owner.address, buyer.address, treasury.address]);
  const curveTokenDeployer1 = await deploy("NanoCurveTokenDeployer");
  await nextLaunch.setTokenDeployer(await curveTokenDeployer1.getAddress());
    await expect(nextLaunch.connect(buyer).createToken("Free Promo", "FREE", E("1000000000"), 0, 0, 200, { value: 1n })).revertedWith("PROMO_NO_INITIAL_BUY");
  });

  it("blocks third-party createTokenFor calls before creator-suite authorization", async function () {
    await expect(launch.connect(buyer).createTokenFor(creator.address,"Spoofed","SPF",E("1000000000"),0,0,200)).revertedWith("CREATOR_SUITE_ONLY");
  });

  it("reverts a contract sniper that buys and sells in the same block", async function () {
    const sniper = await deploy("NanoCurveSniperHarness");
    await expect(sniper.buyAndDump(await curve.getAddress(), await token.getAddress(), { value: E("0.0005") })).revertedWith("SAME_BLOCK_DUMP");
    expect(await token.balanceOf(await sniper.getAddress())).eq(0n);
  });

  it("caps cumulative buys per wallet during the first five ignition blocks", async function () {
    const sniper = await deploy("NanoCurveSniperHarness");
    await expect(token.connect(creator).setWalletExempt(await sniper.getAddress(), true)).revertedWith("INFRA_ONLY");
    const cap = await curve.ignitionWalletBuyCap();
    expect(cap).eq(E("20000000"));
    await sniper.buyRepeated(await curve.getAddress(), 1, { value: E("0.02") });
    expect(await curve.ignitionBought(await sniper.getAddress())).lt(cap);
    await expect(sniper.buyRepeated(await curve.getAddress(), 1, { value: E("0.005") })).revertedWith("IGNITION_MAX_BUY");
  });

  it("allows an organic wallet to buy, wait out ignition, buy again and sell normally", async function () {
    await curve.connect(buyer).buy(0, { value: E("0.0005") });
    await ethers.provider.send("hardhat_mine", ["0x5"]);
    await curve.connect(buyer).buy(0, { value: E("0.0005") });
    const balance = await token.balanceOf(buyer.address);
    const amount = balance / 2n;
    await token.connect(buyer).approve(await curve.getAddress(), amount);
    await expect(curve.connect(buyer).sell(amount, 0)).to.emit(curve, "Sold");
  });
});
