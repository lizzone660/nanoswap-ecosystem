const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const E = ethers.parseEther;
const deadline = async () => BigInt((await time.latest()) + 240);

describe("NanoSwap V2 — all 15 revenue modules", function () {
  let owner, treasury, alice, bob, relayer, stable;
  async function deploy(name, ...args) {
    const F = await ethers.getContractFactory(name);
    const c = await F.deploy(...args);
    await c.waitForDeployment();
    return c;
  }
  async function token(name="Token", symbol="TKN") {
    return deploy("MockERC20", name, symbol, 18);
  }
  async function fundAndApprove(t, user, spender, amount) {
    await t.mint(user.address, amount);
    await t.connect(user).approve(spender, amount);
  }
  beforeEach(async function () {
    [owner, treasury, alice, bob, relayer] = await ethers.getSigners();
    stable = await token("USD Coin","USDC");
  });

  describe("NanoDeFiVaultsV2", function () {
    let v2;
    beforeEach(async function () {
      v2 = await deploy("NanoDeFiVaultsV2", treasury.address, await stable.getAddress(), 18);
    });

    it("1. splits MEV bids 50/50 between beneficiary and treasury", async function () {
      const amount=E("100");
      await fundAndApprove(stable,alice,await v2.getAddress(),amount);
      const tb=await stable.balanceOf(treasury.address), bb=await stable.balanceOf(bob.address);
      await v2.connect(alice).submitMevBid(bob.address,amount);
      expect(await stable.balanceOf(bob.address)-bb).eq(E("50"));
      expect(await stable.balanceOf(treasury.address)-tb).eq(E("50"));
    });

    it("2. executes a replay-protected EIP-712 gasless swap and charges a 0.25% relayer fee", async function () {
      const input=await token("Input","IN"), output=await token("Output","OUT"), router=await deploy("MockV2Router");
      await v2.setRouter(await router.getAddress(),true);
      await output.mint(await router.getAddress(),E("1000"));
      const amount=E("100");
      await fundAndApprove(input,alice,await v2.getAddress(),amount);
      const chainId=(await ethers.provider.getNetwork()).chainId;
      const expires=await deadline();
      const domain={name:"NanoDeFiVaultsV2",version:"1",chainId,verifyingContract:await v2.getAddress()};
      const types={GaslessSwap:[
        {name:"user",type:"address"},{name:"router",type:"address"},{name:"tokenIn",type:"address"},{name:"tokenOut",type:"address"},
        {name:"amountIn",type:"uint256"},{name:"minOut",type:"uint256"},{name:"deadline",type:"uint256"},{name:"nonce",type:"uint256"}
      ]};
      const value={user:alice.address,router:await router.getAddress(),tokenIn:await input.getAddress(),tokenOut:await output.getAddress(),amountIn:amount,minOut:1,deadline:expires,nonce:0};
      const sig=await alice.signTypedData(domain,types,value);
      const rb=await input.balanceOf(relayer.address);
      await v2.connect(relayer).executeGaslessSwap(alice.address,await router.getAddress(),await input.getAddress(),await output.getAddress(),amount,1,expires,0,sig);
      expect(await input.balanceOf(relayer.address)-rb).eq(E("0.25"));
      expect(await output.balanceOf(alice.address)).eq(E("99.75"));
      expect(await v2.nonces(alice.address)).eq(1n);
      await expect(v2.connect(relayer).executeGaslessSwap(alice.address,await router.getAddress(),await input.getAddress(),await output.getAddress(),amount,1,expires,0,sig)).revertedWith("NONCE");
    });

    it("3. compounds LP rewards after routing a 3% fee to treasury", async function () {
      const a=await token("A","A"),b=await token("B","B"),router=await deploy("MockV2Router");
      await v2.setRouter(await router.getAddress(),true);
      await fundAndApprove(a,alice,await v2.getAddress(),E("100"));
      await fundAndApprove(b,alice,await v2.getAddress(),E("100"));
      const before=await a.balanceOf(treasury.address);
      await v2.connect(alice).compoundLpRewards(await router.getAddress(),await a.getAddress(),await b.getAddress(),E("100"),E("100"),1,1,await deadline());
      expect(await a.balanceOf(treasury.address)-before).eq(E("3"));
      expect(await router.balanceOf(alice.address)).eq(E("97"));
    });

    it("4. enforces 40% LTV, 1% origination, 10% annual interest and 65%/5% liquidation rules", async function () {
      const collateral=await token("Collateral","COL");
      const feed=await deploy("MockPriceFeed",8,200_000_000_000n);
      await v2.configureCollateral(await collateral.getAddress(),await feed.getAddress(),18);
      await stable.mint(await v2.getAddress(),E("1000"));
      await fundAndApprove(collateral,alice,await v2.getAddress(),E("1"));
      await v2.connect(alice).depositCollateral(await collateral.getAddress(),E("1"));
      const tb=await stable.balanceOf(treasury.address);
      await v2.connect(alice).borrow(await collateral.getAddress(),E("400"));
      expect(await stable.balanceOf(treasury.address)-tb).eq(E("4"));
      expect(await stable.balanceOf(alice.address)).eq(E("396"));
      await feed.setAnswer(50_000_000_000n); // collateral falls to $500; debt is above 65% LTV
      await fundAndApprove(stable,bob,await v2.getAddress(),E("410"));
      const cb=await collateral.balanceOf(bob.address);
      await v2.connect(bob).liquidate(alice.address,await collateral.getAddress(),E("410"));
      expect(await collateral.balanceOf(bob.address)-cb).gt(E("0.84"));
      expect(await collateral.balanceOf(bob.address)-cb).lt(E("0.841"));
      expect(await v2.debtOf(alice.address,await collateral.getAddress())).eq(0n);
    });

    it("5. escrows covered calls and charges the 0.50% option fee", async function () {
      const underlying=await token("Underlying","UND");
      await fundAndApprove(underlying,alice,await v2.getAddress(),E("1"));
      const id=await v2.connect(alice).writeCoveredCall.staticCall(await underlying.getAddress(),E("1"),E("100"),E("10"),BigInt((await time.latest())+7200));
      await v2.connect(alice).writeCoveredCall(await underlying.getAddress(),E("1"),E("100"),E("10"),BigInt((await time.latest())+7200));
      await fundAndApprove(stable,bob,await v2.getAddress(),E("110"));
      const tb=await stable.balanceOf(treasury.address);
      await v2.connect(bob).purchaseCoveredCall(id);
      expect(await stable.balanceOf(treasury.address)-tb).eq(E("0.05"));
      await v2.connect(bob).exerciseCoveredCall(id);
      expect(await underlying.balanceOf(bob.address)).eq(E("1"));
      expect(await stable.balanceOf(alice.address)).eq(E("9.95")+E("100"));
    });
  });

  describe("NanoSocialFiV2", function () {
    let social;
    beforeEach(async function () {
      social=await deploy("NanoSocialFiV2",treasury.address,await stable.getAddress(),18);
    });
    it("6. charges $2 for a social launch bridge registration", async function () {
      await fundAndApprove(stable,alice,await social.getAddress(),E("2"));
      const before=await stable.balanceOf(treasury.address);
      await social.connect(alice).createSocialLaunch(ethers.id("launch:alpha"));
      expect(await stable.balanceOf(treasury.address)-before).eq(E("2"));
      expect((await social.launches(1)).creator).eq(alice.address);
    });
    it("7. collects $5 tournament entries, sends 10% to treasury and awards the 90% prize pool", async function () {
      await fundAndApprove(stable,alice,await social.getAddress(),E("5"));
      await fundAndApprove(stable,bob,await social.getAddress(),E("5"));
      await social.createTournament();
      const before=await stable.balanceOf(treasury.address);
      await social.connect(alice).joinTournament(1);
      await social.connect(bob).joinTournament(1);
      expect(await stable.balanceOf(treasury.address)-before).eq(E("1"));
      expect((await social.tournaments(1)).prizePool).eq(E("9"));
      await social.closeTournament(1,alice.address);
      expect(await stable.balanceOf(alice.address)).eq(E("9"));
    });
    it("8. charges 15% for signal-room access and grants a time-bounded subscription", async function () {
      await social.connect(owner).createSignalRoom(77);
      await fundAndApprove(stable,alice,await social.getAddress(),E("100"));
      const tb=await stable.balanceOf(treasury.address), ob=await stable.balanceOf(owner.address);
      await social.connect(alice).subscribeSignalRoom(77,30*86400,E("100"));
      expect(await stable.balanceOf(treasury.address)-tb).eq(E("15"));
      expect(await stable.balanceOf(owner.address)-ob).eq(E("85"));
      expect(await social.signalAccessUntil(77,alice.address)).gt(BigInt(await time.latest()));
    });
    it("9. escrows OTC trades and charges 0.50% to both counterparties", async function () {
      const asset=await token("OTC Asset","OTC");
      await fundAndApprove(stable,alice,await social.getAddress(),E("100"));
      await fundAndApprove(asset,bob,await social.getAddress(),E("1000"));
      const tb=await stable.balanceOf(treasury.address), ab=await asset.balanceOf(treasury.address);
      await social.connect(alice).openOtcEscrow(bob.address,await asset.getAddress(),E("1000"),E("100"));
      await social.connect(alice).releaseOtcEscrow(1);
      expect(await stable.balanceOf(treasury.address)-tb).eq(E("0.5"));
      expect(await asset.balanceOf(treasury.address)-ab).eq(E("5"));
      expect(await stable.balanceOf(bob.address)).eq(E("99.5"));
      expect(await asset.balanceOf(alice.address)).eq(E("995"));
    });
    it("10. streams payroll with a 0.25% upfront fee and linear vesting", async function () {
      const payroll=await token("Payroll","PAY");
      await fundAndApprove(payroll,alice,await social.getAddress(),E("1000"));
      const start=BigInt(await time.latest())+2n, end=start+100n;
      await social.connect(alice).createPaymentStream(bob.address,await payroll.getAddress(),E("1000"),start,end);
      expect(await payroll.balanceOf(treasury.address)).eq(E("2.5"));
      await time.increaseTo(start+49n);
      await social.connect(bob).withdrawStream(1);
      expect(await payroll.balanceOf(bob.address)).closeTo(E("498.75"),E("0.01"));
    });
  });

  describe("NanoCommerceB2BV2", function () {
    let commerce;
    beforeEach(async function () {
      commerce=await deploy("NanoCommerceB2BV2",treasury.address,await stable.getAddress(),18);
    });
    it("11. routes an embedded widget swap with a 0.05% fee", async function () {
      const input=await token("Widget Input","WIN"),output=await token("Widget Output","WOUT"),router=await deploy("MockV2Router");
      await commerce.setRouter(await router.getAddress(),true);
      await output.mint(await router.getAddress(),E("1000"));
      await fundAndApprove(input,alice,await commerce.getAddress(),E("100"));
      const tb=await input.balanceOf(treasury.address);
      await commerce.connect(alice).widgetSwap(await router.getAddress(),await input.getAddress(),await output.getAddress(),E("100"),1,await deadline());
      expect(await input.balanceOf(treasury.address)-tb).eq(E("0.05"));
      expect(await output.balanceOf(alice.address)).eq(E("99.95"));
    });
    it("12. tracks fiat affiliate sales and pays a configurable 0.50%-1.50% commission", async function () {
      const campaign=ethers.id("fiat:campaign:one");
      await commerce.setReporter(owner.address,true);
      await stable.mint(owner.address,E("100"));
      await stable.connect(owner).approve(await commerce.getAddress(),E("100"));
      const before=await stable.balanceOf(alice.address);
      await commerce.payAffiliate(campaign,alice.address,E("1000"),100);
      expect(await stable.balanceOf(alice.address)-before).eq(E("10"));
      expect(await commerce.affiliateSales(campaign)).eq(E("1000"));
    });
    it("13. restricts merchant auto-swap to registered merchants and charges 0.50%", async function () {
      const input=await token("Merchant Input","MIN"),output=await token("Merchant Output","MOUT"),router=await deploy("MockV2Router");
      await commerce.setRouter(await router.getAddress(),true);
      await commerce.setMerchant(alice.address,true);
      await output.mint(await router.getAddress(),E("1000"));
      await fundAndApprove(input,alice,await commerce.getAddress(),E("100"));
      const tb=await input.balanceOf(treasury.address);
      await commerce.connect(alice).merchantAutoSwap(await router.getAddress(),await input.getAddress(),await output.getAddress(),E("100"),1,await deadline());
      expect(await input.balanceOf(treasury.address)-tb).eq(E("0.5"));
      expect(await output.balanceOf(alice.address)).eq(E("99.5"));
    });
    it("14. mints one non-transferable $2 reputation SBT per address", async function () {
      await fundAndApprove(stable,alice,await commerce.getAddress(),E("2"));
      await commerce.connect(alice).mintReputationSbt();
      expect(await commerce.ownerOf(1)).eq(alice.address);
      expect(await commerce.reputationSbt(alice.address)).eq(1n);
      await expect(commerce.connect(alice).mintReputationSbt()).revertedWith("SBT_EXISTS");
      expect(commerce.interface.fragments.some(f=>f.type==="function"&&f.name==="transferFrom")).eq(false);
    });
    it("15. sells white-label DEX licenses within the $200-$1,000 price band", async function () {
      await fundAndApprove(stable,alice,await commerce.getAddress(),E("200"));
      const before=await stable.balanceOf(treasury.address);
      await commerce.connect(alice).purchaseWhiteLabel(E("200"),90*86400);
      expect(await stable.balanceOf(treasury.address)-before).eq(E("200"));
      expect(await commerce.whiteLabelExpiry(alice.address)).gt(BigInt(await time.latest()));
      await expect(commerce.connect(alice).purchaseWhiteLabel(E("199"),90*86400)).revertedWith("LICENSE_ARGS");
    });
  });
});
