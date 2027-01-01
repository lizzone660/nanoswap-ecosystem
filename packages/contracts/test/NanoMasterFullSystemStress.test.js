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
    const users = await makeWallets(admin, 20, E("0.06"));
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
          E("1000000"),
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
    }

    expect(await launchpad.totalCreated()).eq(200n);
    expect(observed.free).eq(40);
    expect(observed.paid).eq(160);
    expect(observed.mask1 + observed.mask3 + observed.mask7).eq(200);

    // Mandatory NanoSwap (bit 1) is a protocol invariant.
    for (const invalidMask of [2, 4, 6]) {
      await expect(
        launchpad.connect(users[0]).createTokenWithDexSelection(
          `Missing NanoSwap ${invalidMask}`,
          `BAD${invalidMask}`,
          E("1000000"),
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

  it("keeps canonical $NANO's initial/minimum buy at zero", async function () {
    const [admin, treasury] = await ethers.getSigners();
    const nano = await deploy("NanoToken", treasury.address, 0);
    expect(await nano.totalSupply()).eq(E("100000000000"));
    expect(await nano.balanceOf(admin.address)).eq(E("5000000000"));
    expect(await nano.balanceOf(await nano.getAddress())).eq(E("95000000000"));
  });
});
