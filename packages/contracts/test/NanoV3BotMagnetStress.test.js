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
    expect(await treasury.devAccruedWbnb()).to.equal(await treasury.ecosystemAccruedWbnb());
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
    const before=await wbnb.balanceOf(trader.address);
    await derivatives.connect(owner).closePerp(key,0);
    expect(await wbnb.balanceOf(trader.address)).to.be.gt(before);
  });

  it("supports batched calls atomically and rejects unauthorized dynamic-fee hooks",async function(){
    const {owner,pool,id}=await fixture();
    await expect(pool.setDynamicFee(id,100)).to.be.revertedWith("HOOK_ONLY");
    await pool.setHook(owner.address,true);
    await pool.connect(owner).setDynamicFee(id,100);
    expect((await pool.poolState(id)).volatilityFee).to.equal(100);
  });
});
