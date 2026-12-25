const { expect } = require("chai");
const { ethers } = require("hardhat");
const E = ethers.parseEther;

describe("NanoRebateAndAsiaHub â fixed holding bonus", function () {
  let owner, trader, treasury;
  async function deploy(name, ...args) {
    const F = await ethers.getContractFactory(name);
    const c = await F.deploy(...args);
    await c.waitForDeployment();
    return c;
  }

  beforeEach(async () => { [owner, trader, treasury] = await ethers.getSigners(); });

  it("awards exactly 100 NANO once per daily epoch after $50,000 fee-bearing BNB volume and protects the 500M reserve", async () => {
    const token = await deploy("NanoToken", treasury.address, E("1000"));
    const wbnb = await deploy("MockWBNB");
    const feed = await deploy("MockPriceFeed", 8, 10_000_000_000n); // $100 per BNB
    const pair = await deploy("MockAsiaPair");
    const factory = await deploy("MockAsiaFactory", await pair.getAddress());
    const router = await deploy("MockAsiaRouter", await factory.getAddress(), await wbnb.getAddress(), await token.getAddress());
    const hub = await deploy("NanoRebateAndAsiaHub", await token.getAddress(), await wbnb.getAddress(), treasury.address, await router.getAddress(), await feed.getAddress());

    await hub.setRewardReserveSource(owner.address);
    await token.transfer(await hub.getAddress(), E("500000000"));
    await hub.notifyRewardsFunded(E("500000000"));
    await token.transfer(await router.getAddress(), E("1000000"));
    await wbnb.connect(trader).deposit({ value: E("500") });
    await wbnb.connect(trader).approve(await hub.getAddress(), ethers.MaxUint256);
    const path = [await wbnb.getAddress(), await token.getAddress()];
    const deadline = (await ethers.provider.getBlock("latest")).timestamp + 3600;

    await hub.connect(trader).rebateSwap(E("499"), 0, path, deadline);
    const epoch = BigInt((await ethers.provider.getBlock("latest")).timestamp) / 86_400n;
    expect(await hub.volumeUsdE8(trader.address, epoch)).eq(4_990_000_000_000n);
    await expect(hub.connect(trader).claimHoldingBonus(epoch)).revertedWith("THRESHOLD");

    await hub.connect(trader).rebateSwap(E("1"), 0, path, deadline);
    expect(await hub.volumeUsdE8(trader.address, epoch)).eq(5_000_000_000_000n);
    const before = await token.balanceOf(trader.address);
    await hub.connect(trader).claimHoldingBonus(epoch);
    expect((await token.balanceOf(trader.address)) - before).eq(E("100"));
    expect(await hub.rewardReserveRemaining()).eq(E("499999900"));
    await expect(hub.connect(trader).claimHoldingBonus(epoch)).revertedWith("BUCKET");
    await expect(hub.recoverToken(await token.getAddress(), owner.address, 1)).revertedWith("RESERVE_PROTECTED");
  });


  it("receives the dedicated 500M reserve immediately after the controller and rewards hub are wired", async () => {
    const token = await deploy("MockMigrationReserveToken");
    const wbnb = await deploy("MockWBNB");
    const feed = await deploy("MockPriceFeed", 8, 10_000_000_000n);
    const pair = await deploy("MockAsiaPair");
    const factory = await deploy("MockAsiaFactory", await pair.getAddress());
    const router = await deploy("MockAsiaRouter", await factory.getAddress(), await wbnb.getAddress(), await token.getAddress());
    const hub = await deploy("NanoRebateAndAsiaHub", await token.getAddress(), await wbnb.getAddress(), treasury.address, await router.getAddress(), await feed.getAddress());
    const migration = await deploy("NanoMigrationController", await token.getAddress(), owner.address, await router.getAddress(), await wbnb.getAddress(), await feed.getAddress(), [owner.address, trader.address, treasury.address]);

    await hub.setRewardReserveSource(await migration.getAddress());
    await token.initializeController(await migration.getAddress());
    await migration.setRewardsHub(await hub.getAddress());

    expect(await migration.rewardsVaultFunded()).eq(true);
    expect(await token.balanceOf(await hub.getAddress())).eq(E("500000000"));
    expect(await hub.rewardReserveRemaining()).eq(E("500000000"));
    expect(await token.balanceOf(await migration.getAddress())).eq(E("92000000000"));
    expect(await token.balanceOf(await migration.marketReserveVault())).eq(E("2500000000"));
    await expect(migration.setRewardsHub(await pair.getAddress())).revertedWith("REWARDS_ALREADY_FUNDED");
  });

  it("rejects reward funding from an unauthorized source and caps the reserve at 500M NANO", async () => {
    const token = await deploy("NanoToken", treasury.address, E("1000"));
    const wbnb = await deploy("MockWBNB");
    const feed = await deploy("MockPriceFeed", 8, 10_000_000_000n);
    const pair = await deploy("MockAsiaPair");
    const factory = await deploy("MockAsiaFactory", await pair.getAddress());
    const router = await deploy("MockAsiaRouter", await factory.getAddress(), await wbnb.getAddress(), await token.getAddress());
    const hub = await deploy("NanoRebateAndAsiaHub", await token.getAddress(), await wbnb.getAddress(), treasury.address, await router.getAddress(), await feed.getAddress());
    await hub.setRewardReserveSource(owner.address);
    await token.transfer(await hub.getAddress(), E("500000000"));
    await expect(hub.connect(trader).notifyRewardsFunded(E("500000000"))).revertedWith("RESERVE_SOURCE");
    await hub.notifyRewardsFunded(E("500000000"));
    await expect(hub.notifyRewardsFunded(1)).revertedWith("RESERVE_CAP");
  });
});
