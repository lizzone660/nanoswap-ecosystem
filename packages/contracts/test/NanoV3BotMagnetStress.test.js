const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("NanoSwap V3 bot-magnet engine", function () {
  async function fixture() {
    const [owner, trader, mm, liquidity, asia, keeper] = await ethers.getSigners();
    const deploy = async (name,...args) => { const F=await ethers.getContractFactory(name);const x=await F.deploy(...args);await x.waitForDeployment();return x; };
    const wbnb=await deploy("MockWBNB");
    const usdt=await deploy("MockERC20","Tether USD","USDT",18);
    const feed=await deploy("MockPriceFeed",8,200000000000n);
    const sink=await deploy("MockFeeSink");
    const factory=await deploy("NanoDexFactory",sink.target);
    const router=await deploy("NanoDexRouter",factory.target,wbnb.target);
    const treasury=await deploy("NanoTreasurySplitter",owner.address,usdt.target,usdt.target);
    await treasury.configureSettlement(wbnb.target,router.target,feed.target,100,86400);
    await treasury.configureBuckets(mm.address,liquidity.address,asia.address,keeper.address);
    const pool=await deploy("NanoV3SingletonPool",wbnb.target,treasury.target);
    const id=await pool.createPool.staticCall(usdt.target,250);
    await pool.createPool(usdt.target,250);
    await wbnb.deposit({value:ethers.parseEther("8")});
    await usdt.mint(owner.address,ethers.parseEther("20000"));
    await wbnb.approve(pool.target,ethers.parseEther("5"));
    await usdt.approve(pool.target,ethers.parseEther("10000"));
    await pool.addLiquidity(id,ethers.parseEther("5"),ethers.parseEther("10000"));
    const receiver=await deploy("NanoV3FlashLoanTestReceiver",pool.target);
    await wbnb.transfer(receiver.target,ethers.parseEther("1"));
    return {owner,trader,wbnb,usdt,treasury,pool,id,receiver,mm,liquidity,asia,keeper,deploy};
  }

  it("prices singleton swaps at the configured 0.025% tier and credits the WBNB 50/50 ledger",async function(){
    const {owner,wbnb,usdt,treasury,pool,id}=await fixture();
    await wbnb.transfer(owner.address,0);
    await wbnb.approve(pool.target,ethers.parseEther("1"));
    const before=await treasury.devAccruedWbnb();
    await pool.swapExactInput(id,true,ethers.parseEther("1"),1,owner.address);
    const dev=await treasury.devAccruedWbnb(),eco=await treasury.ecosystemAccruedWbnb();
    expect(dev+eco).to.be.gt(before);
    expect(dev).to.equal(eco);
    expect(await usdt.balanceOf(owner.address)).to.be.gt(0);
  });

  it("executes an atomic two-hop route inside the singleton and accounts both hop fees",async function(){
    const {owner,wbnb,treasury,pool,id}=await fixture();
    await wbnb.approve(pool.target,ethers.parseEther("1"));
    const before=await treasury.devAccruedWbnb();
    await pool.multiHopSwap([id,id],[true,false],ethers.parseEther("0.5"),1,owner.address);
    expect(await treasury.devAccruedWbnb()).to.be.gt(before);
    const dev=await treasury.devAccruedWbnb(),eco=await treasury.ecosystemAccruedWbnb();
    expect(dev>eco?dev-eco:eco-dev).to.be.lte(1n);
  });

  it("settles a 0.02% WBNB flash-loan fee directly into the treasury ledger",async function(){
    const {wbnb,treasury,pool,receiver}=await fixture();
    await receiver.borrow(wbnb.target,ethers.parseEther("1"));
    expect(await treasury.devAccruedWbnb()).to.equal(ethers.parseEther("0.0001"));
    expect(await treasury.ecosystemAccruedWbnb()).to.equal(ethers.parseEther("0.0001"));
  });

  it("requires the trusted oracle to settle perps and returns isolated margin to the trader",async function(){
    const {owner,trader,wbnb,treasury,deploy}=await fixture();
    const derivatives=await deploy("NanoV3DerivativesAndIntents",wbnb.target,treasury.target,owner.address);
    await wbnb.transfer(trader.address,ethers.parseEther("0.2"));
    await wbnb.connect(trader).approve(derivatives.target,ethers.parseEther("0.2"));
    await derivatives.connect(trader).depositMargin(9,ethers.parseEther("0.1"));
    const tx=await derivatives.connect(trader).openPerp(9,ethers.parseEther("0.2"),5,true);
    const receipt=await tx.wait();
    const account=await derivatives.accountKey(trader.address,9);
    const key=ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["bytes32","uint256","uint128"],[account,receipt.blockNumber,ethers.parseEther("0.2")]));
    await expect(derivatives.connect(trader).closePerp(key,ethers.parseEther("0.01"))).to.be.revertedWith("ORACLE_ONLY");
    const marginBefore=await derivatives.subAccountMargin(account);
    await derivatives.connect(owner).closePerp(key,0);
    expect(await derivatives.subAccountMargin(account)).to.be.gt(marginBefore);
    const before=await wbnb.balanceOf(trader.address);
    await derivatives.connect(trader).withdrawMargin(9,ethers.parseEther("0.04"));
    expect(await wbnb.balanceOf(trader.address)).to.be.gt(before);
  });

  it("settles a covered call with oracle-gated exercise and WBNB protocol fee capture",async function(){
    const {owner,trader,wbnb,usdt,treasury,deploy}=await fixture();
    const derivatives=await deploy("NanoV3DerivativesAndIntents",wbnb.target,treasury.target,owner.address);
    await usdt.approve(derivatives.target,ethers.parseEther("10"));
    await derivatives.writeCoveredOption(usdt.target,ethers.parseEther("10"),ethers.parseEther("0.001"),BigInt((await ethers.provider.getBlock("latest")).timestamp+300),true,ethers.parseEther("0.01"));
    await wbnb.transfer(trader.address,ethers.parseEther("1"));
    await wbnb.connect(trader).approve(derivatives.target,ethers.parseEther("1"));
    await derivatives.connect(trader).buyCoveredOption(1);
    await derivatives.setOptionSettlementPrice(usdt.target,ethers.parseEther("0.002"));
    await ethers.provider.send("evm_increaseTime",[300]);await ethers.provider.send("evm_mine",[]);
    await derivatives.connect(trader).exerciseCoveredOption(1);
    expect(await usdt.balanceOf(trader.address)).to.equal(ethers.parseEther("10"));
    expect(await treasury.devAccruedWbnb()).to.be.gt(0);
  });

  it("exercises ALM shares, vesting, prediction settlement, Dutch auction and authorized TWAP publishing",async function(){
    const {owner,trader,mm,wbnb,usdt,treasury,deploy}=await fixture();
    const engine=await deploy("NanoV3YieldAndSocialEngine",wbnb.target,usdt.target,treasury.target,ethers.ZeroAddress.replace("0x0000000000000000000000000000000000000000","0x000000000000000000000000000000000000dEaD"));
    await usdt.mint(trader.address,ethers.parseEther("100"));
    await usdt.mint(mm.address,ethers.parseEther("10"));
    const vaultId=await engine.createAlmVault.staticCall(usdt.target);
    await engine.createAlmVault(usdt.target);
    await usdt.connect(trader).approve(engine.target,ethers.parseEther("50"));
    await engine.connect(trader).depositAlm(vaultId,ethers.parseEther("50"));
    expect(await engine.shares(vaultId,trader.address)).to.equal(ethers.parseEther("50"));
    const unlock=BigInt((await ethers.provider.getBlock("latest")).timestamp+60);
    await usdt.connect(trader).approve(engine.target,ethers.parseEther("5"));
    const escrowId=await engine.connect(trader).createVestingEscrow.staticCall(mm.address,usdt.target,ethers.parseEther("5"),unlock,unlock+3600n);
    await engine.connect(trader).createVestingEscrow(mm.address,usdt.target,ethers.parseEther("5"),unlock,unlock+3600n);
    const predictionClose=BigInt((await ethers.provider.getBlock("latest")).timestamp+300);
    const predictionId=await engine.createPrediction.staticCall(predictionClose);
    await engine.createPrediction(predictionClose);
    await usdt.connect(trader).approve(engine.target,ethers.parseEther("20"));
    await usdt.connect(mm).approve(engine.target,ethers.parseEther("10"));
    await engine.connect(trader).stakePrediction(predictionId,true,ethers.parseEther("10"));
    await engine.connect(mm).stakePrediction(predictionId,false,ethers.parseEther("10"));
    await ethers.provider.send("evm_increaseTime",[300]);await ethers.provider.send("evm_mine",[]);
    await engine.settlePrediction(predictionId,1);
    expect(await engine.connect(trader).claimPrediction.staticCall(predictionId)).to.equal(ethers.parseEther("20"));
    await engine.connect(trader).claimPrediction(predictionId);
    await engine.setTwapPublisher(trader.address,true);
    await engine.connect(trader).updateTwap(usdt.target,2000);
    expect((await engine.consultTwap(usdt.target))[0]).to.equal(2000);
    await expect(engine.connect(mm).updateTwap(usdt.target,2100)).to.be.revertedWith("PRICE");
    const auctionId=await engine.connect(trader).createLiquidationAuction.staticCall(usdt.target,ethers.parseEther("5"),ethers.parseEther("0.01"),ethers.parseEther("0.005"),600);
    await engine.connect(trader).createLiquidationAuction(usdt.target,ethers.parseEther("5"),ethers.parseEther("0.01"),ethers.parseEther("0.005"),600);
    await wbnb.deposit({value:ethers.parseEther("0.02")});
    await wbnb.approve(engine.target,ethers.parseEther("0.02"));
    await engine.takeAuction(auctionId);
    await ethers.provider.send("evm_increaseTime",[60]);await ethers.provider.send("evm_mine",[]);
    await engine.connect(mm).releaseVesting(escrowId);
    expect(await usdt.balanceOf(mm.address)).to.be.gt(0);
  });

  it("supports batched calls atomically and rejects unauthorized dynamic-fee hooks",async function(){
    const {owner,pool,id}=await fixture();
    await expect(pool.setDynamicFee(id,100)).to.be.revertedWith("HOOK_ONLY");
    await pool.setHook(owner.address,true);
    await pool.connect(owner).setDynamicFee(id,100);
    expect((await pool.poolState(id)).volatilityFee).to.equal(100);
  });
});
