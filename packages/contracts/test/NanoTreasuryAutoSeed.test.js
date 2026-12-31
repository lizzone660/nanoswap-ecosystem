const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("NanoTreasurySplitter canonical NANO auto-seed", function () {
  const E = ethers.parseEther;
  let admin, feeSource, mmVault, liquidity, asia, keeper;
  let wbnb, router, oracle, treasury, seed;

  async function deploy(name, ...args) {
    const Factory = await ethers.getContractFactory(name);
    const instance = await Factory.deploy(...args);
    await instance.waitForDeployment();
    return instance;
  }

  beforeEach(async function () {
    [admin, feeSource, mmVault, liquidity, asia, keeper] = await ethers.getSigners();
    wbnb = await deploy("MockWBNB");
    router = await deploy("MockTreasuryRouter", await wbnb.getAddress());
    const block = await ethers.provider.getBlock("latest");
    oracle = await deploy("MockTreasuryOracle", 8, 200_000_000_000n, block.timestamp);
    treasury = await deploy("NanoTreasurySplitter", admin.address, feeSource.address, liquidity.address);
    await treasury.configureSettlement(await wbnb.getAddress(), await router.getAddress(), await oracle.getAddress(), 100, 86400);
    await treasury.configureBuckets(mmVault.address, liquidity.address, asia.address, keeper.address);
    seed = await deploy("MockNanoSeedController");
    await treasury.setMigrationController(await seed.getAddress());
  });

  it("executes five $2 batches, credits adminProfitWallet, and routes 20% to the keeper tank", async function () {
    await feeSource.sendTransaction({ to: await treasury.getAddress(), value: E("0.00625") });
    expect(await treasury.autoSeedUsdE8()).eq(1_000_000_000n);
    expect(await seed.seedCount()).eq(5n);
    expect(await seed.totalSeedBnb()).eq(E("0.005"));
    expect(await seed.lastRecipient()).eq(admin.address);expect(await seed.lastMinNanoOut()).gt(0n);
    expect(await wbnb.balanceOf(keeper.address)).eq(E("0.00125"));
    expect(await treasury.autoSeedAccumulatorWbnb()).eq(0n);

    await feeSource.sendTransaction({ to: await treasury.getAddress(), value: E("0.001") });
    expect(await treasury.devAccruedWbnb()).eq(E("0.0005"));
    expect(await treasury.ecosystemAccruedWbnb()).eq(E("0.0005"));
    expect(await treasury.autoSeedUsdE8()).eq(1_000_000_000n);
  });

  it("routes all fees through the standard 50/50 split if the canonical curve graduates early", async function () {
    await seed.setGraduated(true);
    await feeSource.sendTransaction({ to: await treasury.getAddress(), value: E("0.001") });
    expect(await seed.seedCount()).eq(0n);
    expect(await treasury.devAccruedWbnb()).eq(E("0.0005"));
    expect(await treasury.ecosystemAccruedWbnb()).eq(E("0.0005"));
    expect(await wbnb.balanceOf(keeper.address)).eq(0n);
  });
});
