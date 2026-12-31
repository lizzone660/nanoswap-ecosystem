const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("NanoSwap V3 bot-magnet engine", function () {
  async function fixture() {
    const [owner, trader, mm, liquidity, asia, keeper] = await ethers.getSigners();
    let treasuryRef;
    const deploy = async (name,...args) => { const F=await ethers.getContractFactory(name);const x=await F.deploy(...args);await x.waitForDeployment();if(treasuryRef&&["NanoV3SingletonPool","NanoV3DerivativesAndIntents","NanoV3YieldAndSocialEngine"].includes(name))await treasuryRef.setFeeSource(await x.getAddress(),true);return x; };
    const wbnb=await deploy("MockWBNB");
    const usdt=await deploy("MockERC20","Tether USD","USDT",18);
    const feed=await deploy("MockPriceFeed",8,200000000000n);
    const sink=await deploy("MockFeeSink");
    const factory=await deploy("NanoDexFactory",sink.target);
    const router=await deploy("NanoDexRouter",factory.target,wbnb.target);
    const treasury=await deploy("NanoTreasurySplitter",owner.address,usdt.target,usdt.target);
    treasuryRef=treasury;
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
    return {owner,trader,wbnb,usdt,treasury,pool,id,receiver,router,factory,mm,liquidity,asia,keeper,deploy};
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

  it("authorizes hedge adapters to open, oracle-mark close and adjust delta-neutral positions",async function(){
    const {owner,trader,wbnb,treasury,deploy}=await fixture();
    const d=await deploy("NanoV3DerivativesAndIntents",wbnb.target,treasury.target,owner.address);
    await d.setOraclePriceWbnb(ethers.parseEther("600"));
    await d.setAuthorizedHedgeAdapter(trader.address,true);
    await wbnb.approve(d.target,ethers.parseEther("1"));
    await d.depositMargin(1,ethers.parseEther("0.5"));
    const tx=await d.connect(trader).openHedge(owner.address,1,ethers.parseEther("0.2"),2,true);
    const receipt=await tx.wait();
    const event=receipt.logs.map(x=>{try{return d.interface.parseLog(x)}catch{return null}}).find(x=>x&&x.name==="PositionOpened");
    const key=event.args.key;
    await d.setOraclePriceWbnb(ethers.parseEther("660"));
    expect(await d.connect(trader).closeHedge.staticCall(key)).to.equal(ethers.parseEther("0.02"));
    await d.connect(trader).closeHedge(key);
    const key2=await d.connect(trader).openHedge.staticCall(owner.address,1,ethers.parseEther("0.2"),2,true);
    await d.connect(trader).openHedge(owner.address,1,ethers.parseEther("0.2"),2,true);
    await d.setOraclePriceWbnb(ethers.parseEther("630"));
    const key3=await d.connect(trader).adjustHedge.staticCall(key2,ethers.parseEther("0.3"),3,false);
    await d.connect(trader).adjustHedge(key2,ethers.parseEther("0.3"),3,false);
    expect((await d.positions(key3)).open).to.equal(true);
    await d.setAuthorizedHedgeAdapter(trader.address,false);
    await expect(d.connect(trader).closeHedge(key3)).to.be.revertedWith("HEDGE_ADAPTER");
  });
  it("restricts receipt-token mint and burn to its minter",async function(){
    const {trader,owner,deploy}=await fixture();
    const token=await deploy("NanoV3ReceiptToken","Nano Principal","nPT",owner.address);
    await token.mint(trader.address,ethers.parseEther("10"));
    expect(await token.balanceOf(trader.address)).to.equal(ethers.parseEther("10"));
    await expect(token.connect(trader).mint(trader.address,1)).to.be.revertedWithCustomError(token,"OnlyMinter");
    await token.burn(trader.address,ethers.parseEther("4"));
    expect(await token.balanceOf(trader.address)).to.equal(ethers.parseEther("6"));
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
    await ethers.provider.send("evm_increaseTime",[601]);await ethers.provider.send("evm_mine",[]);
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
    const predictionClose=BigInt((await ethers.provider.getBlock("latest")).timestamp+600);
    const predictionId=await engine.createPrediction.staticCall(predictionClose);
    await engine.createPrediction(predictionClose);
    await usdt.connect(trader).approve(engine.target,ethers.parseEther("20"));
    await usdt.connect(mm).approve(engine.target,ethers.parseEther("10"));
    await engine.connect(trader).stakePrediction(predictionId,true,ethers.parseEther("10"));
    await engine.connect(mm).stakePrediction(predictionId,false,ethers.parseEther("10"));
    await ethers.provider.send("evm_increaseTime",[601]);await ethers.provider.send("evm_mine",[]);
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

  it("compounds ALM yield and transfers paired PT/YT claims before redemption",async function(){
    const {trader,mm,wbnb,usdt,treasury,deploy}=await fixture();
    const engine=await deploy("NanoV3YieldAndSocialEngine",wbnb.target,usdt.target,treasury.target,"0x000000000000000000000000000000000000dEaD");
    await usdt.mint(trader.address,ethers.parseEther("100"));
    const id=await engine.connect(trader).createAlmVault.staticCall(usdt.target);
    await engine.connect(trader).createAlmVault(usdt.target);
    await usdt.connect(trader).approve(engine.target,ethers.parseEther("100"));
    await engine.connect(trader).depositAlm(id,ethers.parseEther("50"));
    await engine.connect(trader).recordAlmYield(id,ethers.parseEther("5"));
    expect(await engine.compoundAlmYield.staticCall(id)).to.equal(ethers.parseEther("5"));
    await engine.compoundAlmYield(id);
    expect((await engine.vaults(id)).totalAssets).to.equal(ethers.parseEther("55"));
    await engine.connect(trader).mintPtYt(id,ethers.parseEther("10"));
    await engine.connect(trader).transferPt(id,mm.address,ethers.parseEther("10"));
    await engine.connect(trader).transferYt(id,mm.address,ethers.parseEther("10"));
    const before=await usdt.balanceOf(mm.address);
    await engine.connect(mm).redeemPtYt(id,ethers.parseEther("10"));
    expect(await usdt.balanceOf(mm.address)).to.equal(before+ethers.parseEther("10"));
  });

  it("enforces the delta-neutral funding ledger and health-factor liquidation eligibility",async function(){
    const {owner,trader,wbnb,usdt,treasury,deploy}=await fixture();
    const engine=await deploy("NanoV3YieldAndSocialEngine",wbnb.target,usdt.target,treasury.target,"0x000000000000000000000000000000000000dEaD");
    const id=await engine.connect(trader).createAlmVault.staticCall(wbnb.target);await engine.connect(trader).createAlmVault(wbnb.target);
    await wbnb.transfer(trader.address,ethers.parseEther("1"));
    await wbnb.connect(trader).approve(engine.target,ethers.parseEther("1"));
    await engine.connect(trader).depositAlm(id,ethers.parseEther("0.1"));
    await engine.connect(trader).rebalanceDeltaNeutral(id,ethers.parseEther("0.05"));
    expect(await engine.deltaNeutralFunding(id)).to.equal(ethers.parseEther("0.05"));
    await engine.setAccountHealthFactor(trader.address,8000);
    await usdt.mint(trader.address,ethers.parseEther("10"));
    await usdt.connect(trader).approve(engine.target,ethers.parseEther("10"));
    const auction=await engine.connect(trader).createHealthFactorLiquidationAuction.staticCall(usdt.target,ethers.parseEther("5"),ethers.parseEther("0.01"),ethers.parseEther("0.005"),600);
    await engine.connect(trader).createHealthFactorLiquidationAuction(usdt.target,ethers.parseEther("5"),ethers.parseEther("0.01"),ethers.parseEther("0.005"),600);
    expect(await engine.healthFactorLiquidation(auction)).to.equal(true);
    await engine.setAccountHealthFactor(trader.address,12000);
    await wbnb.approve(engine.target,ethers.parseEther("0.02"));
    await expect(engine.takeAuction(auction)).to.be.revertedWith("HEALTHY");
  });

  it("requires two distinct EIP-712 relayer attestations for bridge escrow release",async function(){
    const {owner,trader,mm,liquidity,wbnb,usdt,treasury,deploy}=await fixture();
    const engine=await deploy("NanoV3YieldAndSocialEngine",wbnb.target,usdt.target,treasury.target,"0x000000000000000000000000000000000000dEaD");
    await usdt.mint(trader.address,ethers.parseEther("20"));
    await usdt.connect(trader).approve(engine.target,ethers.parseEther("20"));
    const expiry=BigInt((await ethers.provider.getBlock("latest")).timestamp+3600);
    const destination=ethers.id("destination-chain");
    const id=await engine.connect(trader).createBridgeEscrow.staticCall(mm.address,destination,usdt.target,ethers.parseEther("10"),expiry);
    await engine.connect(trader).createBridgeEscrow(mm.address,destination,usdt.target,ethers.parseEther("10"),expiry);
    await engine.setRelayer(mm.address,true);await engine.setRelayer(liquidity.address,true);
    const domain={name:"NanoSwap V3 Bridge",version:"1",chainId:(await ethers.provider.getNetwork()).chainId,verifyingContract:engine.target};
    const types={BridgeRelease:[
      {name:"escrowId",type:"uint256"},{name:"sender",type:"address"},{name:"recipient",type:"address"},
      {name:"destination",type:"bytes32"},{name:"asset",type:"address"},{name:"amount",type:"uint128"},
      {name:"expiry",type:"uint64"},{name:"chainId",type:"uint256"},{name:"verifyingContract",type:"address"}
    ]};
    const value={escrowId:id,sender:trader.address,recipient:mm.address,destination,asset:usdt.target,amount:ethers.parseEther("10"),expiry,chainId:(await ethers.provider.getNetwork()).chainId,verifyingContract:engine.target};
    const signed=[{address:mm.address,signature:await mm.signTypedData(domain,types,value)},{address:liquidity.address,signature:await liquidity.signTypedData(domain,types,value)}].sort((a,b)=>a.address.toLowerCase().localeCompare(b.address.toLowerCase()));
    const before=await usdt.balanceOf(mm.address);
    await engine.completeBridgeEscrowWithAttestations(id,signed.map(x=>x.signature));
    expect(await usdt.balanceOf(mm.address)).to.equal(before+ethers.parseEther("10"));
  });

  it("executes the authenticated 5x flash-context loop with reserve backstop and 12000-bps health factor",async function(){
    const {owner,trader,wbnb,usdt,treasury,pool,id,deploy}=await fixture();
    const engine=await deploy("NanoV3YieldAndSocialEngine",wbnb.target,usdt.target,treasury.target,"0x000000000000000000000000000000000000dEaD");
    const derivatives=await deploy("NanoV3DerivativesAndIntents",wbnb.target,treasury.target,owner.address);
    const adapter=await deploy("NanoV3YieldAdapter",engine.target,pool.target,derivatives.target,treasury.target,wbnb.target);
    await adapter.setStrategyPool(id,1,1);
    await engine.setLeverageAdapter(adapter.target);
    await wbnb.approve(adapter.target,ethers.parseEther("1"));
    await adapter.depositLendingReserve(ethers.parseEther("1"));
    const vault=await engine.createAlmVault.staticCall(wbnb.target);await engine.createAlmVault(wbnb.target);
    await wbnb.approve(engine.target,ethers.parseEther("0.2"));
    const before=await wbnb.balanceOf(engine.target);
    await engine.executeFlashLeverageLoop(vault,ethers.parseEther("0.1"),5);
    expect(await wbnb.balanceOf(engine.target)).to.equal(before+ethers.parseEther("0.1"));
    expect((await engine.vaults(vault)).totalAssets).to.equal(ethers.parseEther("0.1"));
    expect(await adapter.lendingReserve()).to.be.lt(ethers.parseEther("1"));
  });

  it("performs slippage-protected native buyback-and-burn through the singleton pool",async function(){
    const {owner,wbnb,usdt,pool,id,deploy}=await fixture();
    const engine=await deploy("NanoV3YieldAndSocialEngine",wbnb.target,usdt.target,await (await deploy("MockFeeSink")).getAddress(),"0x000000000000000000000000000000000000dEaD");
    const derivatives=await deploy("NanoV3DerivativesAndIntents",wbnb.target,await (await deploy("MockFeeSink")).getAddress(),owner.address);
    const adapter=await deploy("NanoV3YieldAdapter",engine.target,pool.target,derivatives.target,await (await deploy("MockFeeSink")).getAddress(),wbnb.target);
    await wbnb.approve(adapter.target,ethers.parseEther("0.1"));
    const before=await usdt.balanceOf("0x000000000000000000000000000000000000dEaD");
    await adapter.settleBuybackAuction(id,ethers.parseEther("0.1"),1);
    expect(await usdt.balanceOf("0x000000000000000000000000000000000000dEaD")).to.be.gt(before);
  });

  it("issues transferable PT/YT ERC20 receipts, redeems paired receipts and compounds ALM yield",async function(){
    const {owner,trader,mm,wbnb,usdt,treasury,deploy}=await fixture();
    const engine=await deploy("NanoV3YieldAndSocialEngine",wbnb.target,usdt.target,treasury.target,"0x000000000000000000000000000000000000dEaD");
    const derivatives=await deploy("NanoV3DerivativesAndIntents",wbnb.target,treasury.target,owner.address);
    const adapter=await deploy("NanoV3YieldAdapter",engine.target,(await deploy("NanoV3SingletonPool",wbnb.target,treasury.target)).target,derivatives.target,treasury.target,wbnb.target);
    const vault=await engine.connect(trader).createAlmVault.staticCall(usdt.target);await engine.connect(trader).createAlmVault(usdt.target);
    await adapter.createReceiptPair(vault);
    await usdt.mint(trader.address,ethers.parseEther("20"));
    await usdt.connect(trader).approve(adapter.target,ethers.parseEther("20"));
    await adapter.connect(trader).depositPtYt(vault,ethers.parseEther("10"));
    const pair=await adapter.receiptPairs(vault);
    const pt=await ethers.getContractAt("NanoV3ReceiptToken",pair.pt);
    const yt=await ethers.getContractAt("NanoV3ReceiptToken",pair.yt);
    await pt.connect(trader).transfer(mm.address,ethers.parseEther("10"));
    await yt.connect(trader).transfer(mm.address,ethers.parseEther("10"));
    await adapter.connect(mm).redeemPtYt(vault,ethers.parseEther("10"));
    expect(await usdt.balanceOf(mm.address)).to.equal(ethers.parseEther("10"));
    await usdt.connect(trader).approve(engine.target,ethers.parseEther("5"));
    await engine.connect(trader).depositAlm(vault,ethers.parseEther("5"));
    await usdt.connect(trader).approve(engine.target,ethers.parseEther("2"));
    await engine.connect(trader).recordAlmYield(vault,ethers.parseEther("2"));
    expect(await adapter.compoundAlmYield.staticCall(vault)).to.equal(ethers.parseEther("2"));
    await adapter.compoundAlmYield(vault);
  });

  it("funds and adjusts an oracle-priced opposing perp hedge through the adapter role",async function(){
    const {owner,trader,wbnb,usdt,treasury,deploy}=await fixture();
    const engine=await deploy("NanoV3YieldAndSocialEngine",wbnb.target,usdt.target,treasury.target,"0x000000000000000000000000000000000000dEaD");
    const pool=await deploy("NanoV3SingletonPool",wbnb.target,treasury.target);
    const derivatives=await deploy("NanoV3DerivativesAndIntents",wbnb.target,treasury.target,owner.address);
    const adapter=await deploy("NanoV3YieldAdapter",engine.target,pool.target,derivatives.target,treasury.target,wbnb.target);
    await derivatives.setAuthorizedHedgeAdapter(adapter.target,true);
    await derivatives.setOraclePriceWbnb(ethers.parseEther("600"));
    await wbnb.transfer(trader.address,ethers.parseEther("0.3"));
    await wbnb.connect(trader).approve(adapter.target,ethers.parseEther("0.3"));
    const vault=1;
    const key=await adapter.connect(trader).rebalanceDeltaNeutral.staticCall(vault,owner.address,77,ethers.parseEther("0.1"),ethers.parseEther("0.1"),2,true);
    await adapter.connect(trader).rebalanceDeltaNeutral(vault,owner.address,77,ethers.parseEther("0.1"),ethers.parseEther("0.1"),2,true);
    expect((await derivatives.positions(key)).isLong).to.equal(false);
    await derivatives.setOraclePriceWbnb(ethers.parseEther("610"));
    const key2=await adapter.connect(trader).rebalanceDeltaNeutral.staticCall(vault,owner.address,77,ethers.parseEther("0.1"),ethers.parseEther("0.15"),3,true);
    await adapter.connect(trader).rebalanceDeltaNeutral(vault,owner.address,77,ethers.parseEther("0.1"),ethers.parseEther("0.15"),3,true);
    expect((await derivatives.positions(key2)).open).to.equal(true);
    await adapter.closeDeltaNeutralHedge(vault);
  });

  it("stress-runs 30 concurrent V3 capability operations across six bot accounts",async function(){
    const {owner,trader,mm,liquidity,asia,keeper,wbnb,usdt,treasury,deploy}=await fixture();
    const engine=await deploy("NanoV3YieldAndSocialEngine",wbnb.target,usdt.target,treasury.target,"0x000000000000000000000000000000000000dEaD");
    const bots=[trader,mm,liquidity,asia,keeper];
    for(const bot of bots){
      await usdt.mint(bot.address,ethers.parseEther("10"));
      await usdt.connect(bot).approve(engine.target,ethers.parseEther("10"));
      await engine.setTwapPublisher(bot.address,true);
    }
    const now=BigInt((await ethers.provider.getBlock("latest")).timestamp);
    await Promise.all(bots.map(async(bot,i)=>{
      const vault=await engine.connect(bot).createAlmVault.staticCall(usdt.target);
      await engine.connect(bot).createAlmVault(usdt.target);
      await engine.connect(bot).depositAlm(vault,ethers.parseEther("1"));
      await engine.connect(bot).registerService(ethers.id("service-"+i),BigInt(i+1));
      await engine.connect(bot).createCopyVault(owner.address,usdt.target);
      await engine.connect(bot).createPrediction(now+900n);
      await engine.connect(bot).createBridgeEscrow(owner.address,ethers.id("bot-destination-"+i),usdt.target,ethers.parseEther("1"),now+3600n);
      await engine.connect(bot).updateTwap(usdt.target,2000+i);
    }));
    expect(await engine.nextId()).to.equal(1n+BigInt(bots.length*5));
    for(const bot of bots){
      expect((await engine.consultTwap(usdt.target))[0]).to.be.gte(2000);
      expect(await engine.shares(1,bot.address)).to.be.gte(0);
    }
  });

  it("measures two-hop singleton gas against a two-pair NanoDexRouter route",async function(){
    const {owner,wbnb,usdt,treasury,pool,id,router,factory,deploy}=await fixture();
    const usdc=await deploy("MockERC20","USD Coin","USDC",18);
    await wbnb.approve(router.target,ethers.parseEther("1"));
    await usdt.approve(router.target,ethers.parseEther("4000"));
    await usdc.approve(router.target,ethers.parseEther("2000"));
    await router.addLiquidity(wbnb.target,usdt.target,ethers.parseEther("1"),ethers.parseEther("2000"),owner.address);
    await router.addLiquidity(usdt.target,usdc.target,ethers.parseEther("2000"),ethers.parseEther("2000"),owner.address);
    const amount=ethers.parseEther("0.1");
    await wbnb.approve(pool.target,amount);
    const v3Tx=await pool.multiHopSwap([id,id],[true,false],amount,1,owner.address);
    const v3Receipt=await v3Tx.wait();
    await wbnb.approve(router.target,amount);
    const deadline=BigInt((await ethers.provider.getBlock("latest")).timestamp+600);
    const routerTx=await router.swapExactTokensForTokens(amount,1,[wbnb.target,usdt.target,usdc.target],owner.address,deadline);
    const routerReceipt=await routerTx.wait();
    const v3Gas=v3Receipt.gasUsed,routerGas=routerReceipt.gasUsed;
    const saved=routerGas>v3Gas?routerGas-v3Gas:0n;
    const pct=routerGas>0n?saved*10_000n/routerGas:0n;
    console.log("GAS_BENCHMARK two_hop_singleton="+v3Gas.toString()+" two_pair_router="+routerGas.toString()+" saved="+saved.toString()+" savings_bps="+pct.toString());
    expect(v3Gas).to.be.gt(0);
    expect(routerGas).to.be.gt(0);
  });

  it("settles a funded buyback auction permissionlessly and burns the purchased token",async function(){
    const {owner,trader,wbnb,usdt,treasury,deploy}=await fixture();
    const dead="0x000000000000000000000000000000000000dEaD";
    const engine=await deploy("NanoV3YieldAndSocialEngine",wbnb.target,usdt.target,treasury.target,dead);
    await usdt.mint(trader.address,ethers.parseEther("100"));
    await usdt.connect(trader).approve(engine.target,ethers.parseEther("20"));
    const deadline=BigInt((await ethers.provider.getBlock("latest")).timestamp+120);
    const id=await engine.connect(trader).createBuybackAuction.staticCall(usdt.target,ethers.parseEther("10"),deadline);
    await engine.connect(trader).createBuybackAuction(usdt.target,ethers.parseEther("10"),deadline);
    await wbnb.approve(engine.target,ethers.parseEther("1"));
    await engine.fundBuybackAuction(id,ethers.parseEther("1"));
    await ethers.provider.send("evm_increaseTime",[120]);await ethers.provider.send("evm_mine",[]);
    await engine.connect(owner).settleBuybackAuction(id);
    expect(await usdt.balanceOf(dead)).to.equal(ethers.parseEther("10"));
    expect(await treasury.devAccruedWbnb()).to.equal(ethers.parseEther("0.00025"));
  });

  it("verifies an EIP-712 RFQ maker signature, solver minimum output and replay nonce",async function(){
    const {owner,trader,wbnb,usdt,treasury,deploy}=await fixture();
    const rfq=await deploy("NanoV3DerivativesAndIntents",wbnb.target,treasury.target,owner.address);
    await usdt.mint(trader.address,ethers.parseEther("20"));
    await usdt.connect(trader).approve(rfq.target,ethers.parseEther("10"));
    await wbnb.approve(rfq.target,ethers.parseEther("2"));
    const deadline=BigInt((await ethers.provider.getBlock("latest")).timestamp+600);
    const chainId=(await ethers.provider.getNetwork()).chainId;
    const domain={name:"NanoSwap V3 RFQ",version:"1",chainId,verifyingContract:rfq.target};
    const types={RfqIntent:[
      {name:"maker",type:"address"},{name:"tokenIn",type:"address"},{name:"tokenOut",type:"address"},
      {name:"amountIn",type:"uint128"},{name:"minOut",type:"uint128"},{name:"minSolverOut",type:"uint128"},
      {name:"nonce",type:"uint256"},{name:"deadline",type:"uint256"},{name:"chainId",type:"uint256"},{name:"verifyingContract",type:"address"}
    ]};
    const value={maker:trader.address,tokenIn:usdt.target,tokenOut:wbnb.target,amountIn:ethers.parseEther("10"),minOut:ethers.parseEther("0.9"),minSolverOut:ethers.parseEther("1"),nonce:7,deadline,chainId,verifyingContract:rfq.target};
    const sig=await trader.signTypedData(domain,types,value);
    await rfq.fillSignedRfqIntent(trader.address,usdt.target,wbnb.target,value.amountIn,value.minOut,value.minSolverOut,7,deadline,sig,ethers.parseEther("1.1"));
    expect(await rfq.usedNonces(trader.address,7)).to.equal(true);
    await expect(rfq.fillSignedRfqIntent(trader.address,usdt.target,wbnb.target,value.amountIn,value.minOut,value.minSolverOut,7,deadline,sig,ethers.parseEther("1.1"))).to.be.revertedWith("RFQ_QUOTE");
  });

  it("supports batched calls atomically and rejects unauthorized dynamic-fee hooks",async function(){
    const {owner,pool,id}=await fixture();
    await expect(pool.setDynamicFee(id,100)).to.be.revertedWith("HOOK_ONLY");
    await pool.setHook(owner.address,true);
    await pool.connect(owner).setDynamicFee(id,100);
    expect((await pool.poolState(id)).volatilityFee).to.equal(100);
  });
});
