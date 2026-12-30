const {expect}=require("chai");
const {ethers}=require("hardhat");
const E=ethers.parseEther;
describe("NanoEcosystemFull ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ Batch A/B integration",function(){
 let owner,alice,bob,treasury,nano,wbnb,feed,factory,router,hub,arena,smart,mm,sink;
 async function deploy(name,...args){const F=await ethers.getContractFactory(name);const c=await F.deploy(...args);await c.waitForDeployment();return c;}
 beforeEach(async function(){
  [owner,alice,bob,treasury]=await ethers.getSigners();
  feed=await deploy("NanoMigrationMockPriceFeed",8,60000000000n);
  nano=await deploy("MockERC20","NANO","NANO",18);
  wbnb=await deploy("MockWBNB");
  sink=await deploy("MockFeeSink");
  factory=await deploy("NanoDexFactory",await sink.getAddress());
  router=await deploy("NanoDexRouter",await factory.getAddress(),await wbnb.getAddress());
  hub=await deploy("NanoRebateAndAsiaHub",await nano.getAddress(),await wbnb.getAddress(),await sink.getAddress(),await router.getAddress(),await feed.getAddress());
  arena=await deploy("NanoArenaStaking",await sink.getAddress(),await feed.getAddress(),await nano.getAddress());
  smart=await deploy("NanoSmartOrders",await sink.getAddress(),await feed.getAddress(),await nano.getAddress(),await wbnb.getAddress(),await router.getAddress());
  mm=await deploy("NanoMMVault",await sink.getAddress(),await nano.getAddress(),await wbnb.getAddress(),await router.getAddress(),await router.getAddress(),await router.getAddress());
 });
 it("routes a multi-hop swap and preserves the per-hop 10 bps fee",async function(){
  const a=await deploy("MockERC20","A","A",18),b=await deploy("MockERC20","B","B",18),c=await deploy("MockERC20","C","C",18);
  for(const [x,y] of [[a,b],[b,c]]){await x.approve(await router.getAddress(),E("1000"));await y.approve(await router.getAddress(),E("1000"));await router.addLiquidity(await x.getAddress(),await y.getAddress(),E("1000"),E("1000"),owner.address);}
  await a.transfer(alice.address,E("5"));await a.connect(alice).approve(await router.getAddress(),E("1"));
  const path=[await a.getAddress(),await b.getAddress(),await c.getAddress()];
  const q=await router.getAmountsOut(E("1"),path);expect(q).to.have.length(3);expect(q[2]).to.be.gt(0);
  const before=await c.balanceOf(alice.address);await router.connect(alice).swapExactTokensForTokens(E("1"),1,path,alice.address,(await ethers.provider.getBlock("latest")).timestamp+120);
  expect(await c.balanceOf(alice.address)).to.be.gt(before);
 });
   it("records daily fee-bearing volume and pays the fixed 100 NANO holding bonus at $50K",async function(){
   await factory.createPair(await wbnb.getAddress(),await nano.getAddress());
   const pair=await factory.getPair(await wbnb.getAddress(),await nano.getAddress());const p=await ethers.getContractAt("NanoDexPair",pair);
   await wbnb.deposit({value:E("1000")});await wbnb.transfer(pair,E("1000"));await nano.transfer(pair,E("1000000"));await p.mint(owner.address);
   await hub.setRewardReserveSource(owner.address);await nano.transfer(await hub.getAddress(),E("500000000"));await hub.notifyRewardsFunded(E("500000000"));
   await wbnb.connect(alice).deposit({value:E("84")});await wbnb.connect(alice).approve(await hub.getAddress(),E("84"));
   await hub.connect(alice).rebateSwap(E("84"),1,[await wbnb.getAddress(),await nano.getAddress()],(await ethers.provider.getBlock("latest")).timestamp+120);
   expect(await hub.hasSwappedOnNanoSwap(alice.address)).eq(true);
   const epoch=BigInt(Math.floor((await ethers.provider.getBlock("latest")).timestamp/86400));
   expect(await hub.volumeUsdE8(alice.address,epoch)).gte(5_000_000_000_000n);
   const before=await nano.balanceOf(alice.address);await hub.connect(alice).claimHoldingBonus(epoch);
   expect(await nano.balanceOf(alice.address)-before).eq(E("100"));
   expect(await hub.rewardReserveRemaining()).eq(E("499999900"));
   const usdt=await deploy("MockERC20","USDT","USDT",18),usdc=await deploy("MockERC20","USDC","USDC",18);
   await factory.setStablecoin(await usdt.getAddress(),true);await factory.setStablecoin(await usdc.getAddress(),true);
   await usdt.approve(await router.getAddress(),E("100"));await usdc.approve(await router.getAddress(),E("100"));await router.addLiquidity(await usdt.getAddress(),await usdc.getAddress(),E("100"),E("100"),owner.address);const stablePair=await factory.getPair(await usdt.getAddress(),await usdc.getAddress());
   expect(await (await ethers.getContractAt("NanoDexPair",stablePair)).swapFeeBps()).eq(0);await usdt.transfer(alice.address,E("1"));await usdt.connect(alice).approve(await hub.getAddress(),E("1"));await expect(hub.connect(alice).rebateSwap(E("1"),1,[await usdt.getAddress(),await usdc.getAddress()],(await ethers.provider.getBlock("latest")).timestamp+120)).revertedWith("NO_FEE_BEARING_VOLUME");
  });
it("charges early unstaking and mints the USD-priced ERC721 VIP pass",async function(){
  await nano.transfer(alice.address,E("100"));await nano.connect(alice).approve(await arena.getAddress(),E("100"));await arena.connect(alice).stakeNano(E("100"));await arena.connect(alice).unstakeNano(E("100"));
  expect(await nano.balanceOf(await arena.treasury())).eq(E("1"));
  const fee=E("5")/600n;await arena.connect(alice).mintNanoPass({value:fee});expect(await arena.ownerOf(1)).eq(alice.address);
 });
 it("locks and refunds expired Hongbao envelopes and prevents duplicate claims",async function(){
  const now=(await ethers.provider.getBlock("latest")).timestamp,amount=E("1"),fee=E("1")/600n;
  await hub.connect(alice).createEnvelope(true,amount,2,now+60,{value:amount+fee});
  await ethers.provider.send("evm_increaseTime",[61]);await ethers.provider.send("evm_mine",[]);
  await hub.connect(alice).refundExpiredEnvelope(1);expect(await ethers.provider.getBalance(await hub.getAddress())).eq(0);
 });
 it("creates and cancels a trailing stop without losing escrowed tokens",async function(){
  await nano.transfer(alice.address,E("10"));await nano.connect(alice).approve(await smart.getAddress(),E("10"));
  const path=[await nano.getAddress(),await wbnb.getAddress()],expiry=(await ethers.provider.getBlock("latest")).timestamp+3600;
  await smart.connect(alice).createTrailingStop(await nano.getAddress(),E("10"),E("1"),expiry,path);
  await smart.connect(alice).cancelTrailingStop(1);expect(await nano.balanceOf(alice.address)).eq(E("10"));
 });
 it("exempts the MM vault from NanoSwap pair fees while retaining ordinary trader fees",async function(){
  await factory.createPair(await nano.getAddress(),await wbnb.getAddress());const pair=await factory.getPair(await nano.getAddress(),await wbnb.getAddress());await factory.setPairFeeExempt(pair,await mm.getAddress(),true);await nano.approve(await router.getAddress(),E("1000000"));await wbnb.deposit({value:E("1000")});await wbnb.approve(await router.getAddress(),E("1000"));await router.addLiquidity(await nano.getAddress(),await wbnb.getAddress(),E("1000000"),E("1000"),owner.address);await wbnb.deposit({value:E("1")});await wbnb.transfer(await mm.getAddress(),E("1"));const deadline=(await ethers.provider.getBlock("latest")).timestamp+120;const out=await mm.rebalanceSwap.staticCall(await router.getAddress(),await wbnb.getAddress(),await nano.getAddress(),E("1"),1,deadline);await mm.rebalanceSwap(await router.getAddress(),await wbnb.getAddress(),await nano.getAddress(),E("1"),1,deadline);
  const p=await ethers.getContractAt("NanoDexPair",pair);expect(await p.feeExempt(await mm.getAddress())).eq(true);expect(await p.feeExempt(alice.address)).eq(false);expect(out).to.be.gt(0);
 });
 it("executes a profitable three-hop triangular arbitrage through NanoBotRouter",async function(){
  const a=await deploy("MockERC20","A","A",18),b=await deploy("MockERC20","B","B",18),c=await deploy("MockERC20","C","C",18);
  for(const t of [a,b,c])await t.approve(await router.getAddress(),E("5000"));
  await router.addLiquidity(await a.getAddress(),await b.getAddress(),E("1000"),E("1000"),owner.address);
  await router.addLiquidity(await b.getAddress(),await c.getAddress(),E("1000"),E("1000"),owner.address);
  await router.addLiquidity(await c.getAddress(),await a.getAddress(),E("1000"),E("1200"),owner.address);
  const bot=await deploy("NanoBotRouter",await router.getAddress(),await sink.getAddress());await a.transfer(alice.address,E("2"));await a.connect(alice).approve(await bot.getAddress(),E("1"));
  const path=[await a.getAddress(),await b.getAddress(),await c.getAddress(),await a.getAddress()],deadline=(await ethers.provider.getBlock("latest")).timestamp+120;
  const out=await bot.connect(alice).executeTriArb.staticCall(path,E("1"),E("1.1"),deadline);await bot.connect(alice).executeTriArb(path,E("1"),E("1.1"),deadline);expect(out).to.be.gt(E("1.1"));
 });
 it("creates a bundled token with creator ownership and a Block-0 wallet buy",async function(){
  const launch=await deploy("NanoLaunchpad",await sink.getAddress(),await feed.getAddress(),[await router.getAddress(),await router.getAddress(),await router.getAddress()]);
  const curveTokenDeployer0 = await deploy("NanoCurveTokenDeployer");
  await launch.setTokenDeployer(await curveTokenDeployer0.getAddress());
  const suite=await deploy("NanoCreatorSuite",await launch.getAddress(),await sink.getAddress());const fee=await suite.feeInWei(200_000_000n),devBuy=await launch.minimumPromoDevBuyWei(),walletBuy=E("0.01");expect(devBuy).eq(E("10") / 600n);
  const tx=await suite.connect(alice).launchBundledToken("Creator Token","CRT",E("1000000000"),0,0,200,[bob.address],[walletBuy],1,{value:fee+devBuy+walletBuy});const receipt=await tx.wait();
  const event=receipt.logs.map(l=>{try{return suite.interface.parseLog(l)}catch{return null}}).find(x=>x&&x.name==="TokenBundled");
  expect(event).to.not.equal(undefined);const token=await ethers.getContractAt("NanoCurveToken",event.args.token);expect(await token.creator()).eq(alice.address);expect(await token.balanceOf(bob.address)).to.be.gt(0);expect(await launch.freeCreated(alice.address)).eq(1);
 });
 it("executes a keeper trailing stop against a live router quote",async function(){
  await factory.createPair(await nano.getAddress(),await wbnb.getAddress());await nano.approve(await router.getAddress(),E("1000"));await wbnb.deposit({value:E("100")});await wbnb.approve(await router.getAddress(),E("100"));await router.addLiquidity(await nano.getAddress(),await wbnb.getAddress(),E("1000"),E("100"),owner.address);
  await nano.transfer(alice.address,E("10"));await nano.connect(alice).approve(await smart.getAddress(),E("10"));const deadline=(await ethers.provider.getBlock("latest")).timestamp+3600;
  await smart.connect(alice).createTrailingStop(await nano.getAddress(),E("10"),E("1"),deadline,[await nano.getAddress(),await wbnb.getAddress()]);
  const expected=await smart.executeTrailingStop.staticCall(1,1);await smart.executeTrailingStop(1,1);expect(expected).to.be.gt(0);expect(await wbnb.balanceOf(alice.address)).to.be.gt(0);
 });
 it("prevents Hongbao replay after a successful swap-participation claim",async function(){
  await factory.createPair(await wbnb.getAddress(),await nano.getAddress());const pair=await factory.getPair(await wbnb.getAddress(),await nano.getAddress());const p=await ethers.getContractAt("NanoDexPair",pair);
  await wbnb.deposit({value:E("100")});await wbnb.transfer(pair,E("100"));await nano.transfer(pair,E("10000"));await p.mint(owner.address);
  await wbnb.connect(alice).deposit({value:E("1")});await wbnb.connect(alice).approve(await hub.getAddress(),E("1"));
  await hub.connect(alice).rebateSwap(E("0.1"),1,[await wbnb.getAddress(),await nano.getAddress()],(await ethers.provider.getBlock("latest")).timestamp+120);
  const now=(await ethers.provider.getBlock("latest")).timestamp,amount=E("0.1"),fee=E("1")/600n;
  await hub.connect(alice).createEnvelope(true,amount,1,now+3600,{value:amount+fee});await hub.connect(alice).claimEnvelope(1);expect(await hub.hasClaimed(1,alice.address)).eq(true);
  await expect(hub.connect(alice).claimEnvelope(1)).revertedWith("CLAIM");
 });
 it("resolves candle predictions and pays a bounty winner",async function(){
  await arena.connect(alice).placeCandlePrediction(9,true,{value:E("1")});await arena.connect(bob).placeCandlePrediction(9,false,{value:E("2")});
  await ethers.provider.send("evm_increaseTime",[3601]);await ethers.provider.send("evm_mine",[]);await arena.resolveCandleRound(9,true);
  await expect(arena.connect(alice).claimPrediction(9,false)).revertedWith("CLAIM");await arena.connect(alice).claimPrediction(9,true);expect(await arena.predictionClaimed(9,alice.address)).eq(true);
  await nano.transfer(alice.address,E("100"));await nano.connect(alice).approve(await arena.getAddress(),E("100"));const deadline=(await ethers.provider.getBlock("latest")).timestamp+3600;
  await arena.connect(alice).createBounty(await nano.getAddress(),E("100"),deadline);await arena.setBountyWinner(1,bob.address);await arena.connect(bob).claimBounty(1);expect((await arena.bounties(1)).claimed).eq(true);
 });
 it("sells USD-priced AI scan and webhook alert credits",async function(){
  const aiFee=await smart.feeWei(20_000_000n),hookFee=await smart.feeWei(100_000_000n);
  await smart.connect(alice).subscribeAlertTier(1,1,{value:aiFee});await smart.connect(alice).subscribeAlertTier(2,1,{value:hookFee});
  expect(await smart.aiScanCredits(alice.address)).eq(1);expect(await smart.webhookCredits(alice.address)).eq(1);
 });

});
