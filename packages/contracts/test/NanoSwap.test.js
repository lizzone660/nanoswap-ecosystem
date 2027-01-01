const {expect}=require("chai");
const {ethers}=require("hardhat");
const DEAD="0x000000000000000000000000000000000000dEaD";
const E=ethers.parseEther;
describe("NanoSwap Milestone 2",function(){
 let owner,alice,bob,admin,treasurySigner;
 async function deployMock(name,...args){const F=await ethers.getContractFactory(name);const c=await F.deploy(...args);await c.waitForDeployment();return c;}
 beforeEach(async()=>{[owner,alice,bob,admin,treasurySigner]=await ethers.getSigners();});
 it("sets 0 bps stablecoin pairs and 10 bps standard swaps",async()=>{
  const u=await deployMock("MockERC20","USDT","USDT",18),c=await deployMock("MockERC20","USDC","USDC",18),sink=await deployMock("MockFeeSink"),f=await deployMock("NanoDexFactory",await sink.getAddress());
  await f.setStablecoin(await u.getAddress(),true);await f.setStablecoin(await c.getAddress(),true);await f.createPair(await u.getAddress(),await c.getAddress());
  let p=await ethers.getContractAt("NanoDexPair",await f.getPair(await u.getAddress(),await c.getAddress()));expect(await p.swapFeeBps()).eq(0);
  await f.createPair(await u.getAddress(),owner.address);p=await ethers.getContractAt("NanoDexPair",await f.getPair(await u.getAddress(),owner.address));expect(await p.swapFeeBps()).eq(10);
 });
 it("charges 0.02% ERC-3156 fee and validates repayment",async()=>{
  const a=await deployMock("MockERC20","A","A",18),b=await deployMock("MockERC20","B","B",18),sink=await deployMock("MockFeeSink"),f=await deployMock("NanoDexFactory",await sink.getAddress());
  await f.createPair(await a.getAddress(),await b.getAddress());const p=await ethers.getContractAt("NanoDexPair",await f.getPair(await a.getAddress(),await b.getAddress()));
  await a.transfer(await p.getAddress(),E("10"));await b.transfer(await p.getAddress(),E("10"));await p.mint(owner.address);
  const borrower=await deployMock("MockFlashBorrower");await a.transfer(await borrower.getAddress(),E("1"));
  expect(await p.maxFlashLoan(await a.getAddress())).eq(E("10"));expect(await p.flashFee(await a.getAddress(),E("1"))).eq(E("0.0002"));
  await p.flashLoan(await borrower.getAddress(),await a.getAddress(),E("1"),"0x");expect(await sink.totalNotified()).eq(E("0.0002"));
 });
 it("keeps first 500 launches promo-fee-free, limits promo wallets to two and pauses launches",async()=>{
  const feed=await deployMock("MockPriceFeed",8,200000000000n),l=await deployMock("NanoLaunchpad",treasurySigner.address,await feed.getAddress(),[owner.address,alice.address,bob.address]);
  const curveTokenDeployer0 = await deployMock("NanoCurveTokenDeployer");
  await l.setTokenDeployer(await curveTokenDeployer0.getAddress());
  expect(await l.PROMO_COUNT()).eq(500n);expect(await l.curveFeeBpsForIndex(500)).eq(0);expect(await l.curveFeeBpsForIndex(501)).eq(25);
  expect(await l.migrationFeeUsdE8ForIndex(50)).eq(5000000000n);expect(await l.migrationFeeUsdE8ForIndex(51)).eq(5000000000n);
  const v=await l.minimumDevBuyWei(),promo=await l.minimumPromoDevBuyWei();expect(v).eq(E("0.005"));expect(promo).eq(0n);await expect(l.connect(bob).createToken("Invalid Deposit","LOW",E("1000000000"),0,0,0,{value:1n})).revertedWith("PROMO_NO_INITIAL_BUY");await l.connect(alice).createToken("One","ONE",E("1000000000"),0,0,0);await l.connect(alice).createToken("Two","TWO",E("1000000000"),0,0,0);
  const third=await l.connect(alice).createToken("Three","THR",E("1000000000"),0,0,0,{value:v});const thirdReceipt=await third.wait();const thirdEvent=thirdReceipt.logs.map(x=>{try{return l.interface.parseLog(x)}catch{return null}}).find(x=>x&&x.name==="CurveCreated");expect(thirdEvent.args.promo).eq(false);const thirdCurve=await ethers.getContractAt("NanoBondingCurve",thirdEvent.args.curve);expect(await thirdCurve.curveFeeBps()).eq(25n);expect(await l.creatorPromoCount(alice.address)).eq(2n);expect(await l.promoLaunchesUsed()).eq(2n);await expect(l.connect(alice).createToken("Underpaid","LOW",E("1000000000"),0,0,0,{value:v-1n})).revertedWith("DEV_BUY");
  await l.pause();await expect(l.connect(bob).createToken("Paused","P","1000000",0,0,0,{value:v})).reverted;
 });
 it("uses virtual-reserve constant-product quotes and converts migration fees from USD",async()=>{
  const feed=await deployMock("MockPriceFeed",8,200000000000n),c=await deployMock("NanoBondingCurve",treasurySigner.address,await feed.getAddress(),0,150000000n,[owner.address,alice.address,bob.address]);
  expect(await c.migrationFeeWei()).eq(E("0.00075"));const q=await c.quoteBuy(E("1"));expect(q).gt(0);expect(q).eq(E("500000000"));
  const c2=await deployMock("NanoBondingCurve",treasurySigner.address,await feed.getAddress(),25,200000000n,[owner.address,alice.address,bob.address]);expect(await c2.curveFeeBps()).eq(25);expect(await c2.migrationFeeWei()).eq(E("0.001"));
 });
 it("keeps ordinary transfers untaxed and enforces the fixed two-percent max wallet",async()=>{
  const t=await deployMock("NanoCurveToken","Test","TST",E("1000"),owner.address,alice.address,treasurySigner.address,500,500,1000,[admin.address,treasurySigner.address,owner.address]);
  await t.connect(alice).transfer(bob.address,E("20"));expect(await t.balanceOf(owner.address)).eq(E("1"));expect(await t.balanceOf(treasurySigner.address)).eq(0n);expect(await t.balanceOf(bob.address)).eq(E("19"));
  await expect(t.connect(alice).transfer(bob.address,E("1.1"))).revertedWith("MAX_WALLET");
  await t.connect(bob).transfer(alice.address,E("10"));expect(await t.balanceOf(owner.address)).eq(E("1.5"));expect(await t.balanceOf(treasurySigner.address)).eq(0n);
 });
 it("graduates atomically with equal one-third native liquidity and burns all LP",async()=>{
  const feed=await deployMock("MockPriceFeed",8,200000000000n),wb=await deployMock("MockWBNB"),sink=treasurySigner.address;
  const f=await deployMock("NanoDexFactory",sink),f1=await deployMock("NanoDexFactory",sink),f2=await deployMock("NanoDexFactory",sink);
  const r=await deployMock("NanoDexRouter",await f.getAddress(),await wb.getAddress()),r1=await deployMock("NanoDexRouter",await f1.getAddress(),await wb.getAddress()),r2=await deployMock("NanoDexRouter",await f2.getAddress(),await wb.getAddress());
  const A=await ethers.getContractFactory("TriDexRouterAdapter");const a0=await A.deploy(await r.getAddress(),owner.address,await wb.getAddress(),sink,true);const a1=await A.deploy(await r1.getAddress(),owner.address,await wb.getAddress(),sink,true);const a2=await A.deploy(await r2.getAddress(),owner.address,await wb.getAddress(),sink,true);
  const l=await deployMock("MockNanoLaunchpad",sink,await feed.getAddress(),[await a0.getAddress(),await a1.getAddress(),await a2.getAddress()]);
  const curveTokenDeployer1 = await deployMock("NanoCurveTokenDeployer");
  await l.setTokenDeployer(await curveTokenDeployer1.getAddress());
  await l.setTotalCreatedForTest(500n);expect(await l.totalCreated()).eq(500n);expect(await l.minimumDevBuyWei()).eq(E("0.005"));const before=await ethers.provider.getBalance(sink);const tx=await l.createToken("Graduate","GRD",E("1000000000"),0,0,0,{value:0n});const receipt=await tx.wait();
  const event=receipt.logs.map(x=>{try{return l.interface.parseLog(x)}catch{return null}}).find(x=>x&&x.name==="CurveCreated");const curve=await ethers.getContractAt("NanoBondingCurve",event.args.curve);const token=await ethers.getContractAt("NanoCurveToken",event.args.token);
  await curve.connect(owner).buy(0,{value:E("24.2")});
  expect(await curve.graduated()).eq(true);expect(await token.balanceOf(await curve.getAddress())).eq(0);
  const p=await ethers.getContractAt("NanoDexPair",await f.getPair(await token.getAddress(),await wb.getAddress()));expect(await p.balanceOf(DEAD)).gt(0);
  const p1=await ethers.getContractAt("NanoDexPair",await f1.getPair(await token.getAddress(),await wb.getAddress())),p2=await ethers.getContractAt("NanoDexPair",await f2.getPair(await token.getAddress(),await wb.getAddress()));const lp1=await p1.balanceOf(DEAD),lp2=await p2.balanceOf(DEAD);expect(lp1).gt(0);expect(lp2).gt(0);expect(lp1).eq(lp2);
  const after=await ethers.provider.getBalance(sink);expect(after).gt(before);
 });

 it("charges 0.25% on post-promo curve buys and sells",async()=>{
  const feed=await deployMock("MockPriceFeed",8,200000000000n),curve=await deployMock("NanoBondingCurve",treasurySigner.address,await feed.getAddress(),25,200000000n,[owner.address,alice.address,bob.address]);
  const token=await deployMock("NanoCurveToken","Fee Test","FEE",E("1000000000"),owner.address,await curve.getAddress(),treasurySigner.address,0,0,10000,[owner.address,alice.address,bob.address]);await curve.bindToken(await token.getAddress(),false,owner.address);
  const before=await ethers.provider.getBalance(treasurySigner.address);await curve.connect(alice).buy(0,{value:E("0.02")});const afterBuy=await ethers.provider.getBalance(treasurySigner.address);expect(afterBuy-before).eq(E("0.00005"));
  const amount=(await token.balanceOf(alice.address))/10n;await token.connect(alice).approve(await curve.getAddress(),amount);await curve.connect(alice).sell(amount,0);const afterSell=await ethers.provider.getBalance(treasurySigner.address);expect(afterSell-afterBuy).gt(0);
 });
 it("keeps existing curve sells available while launchpad is paused",async()=>{
  const feed=await deployMock("MockPriceFeed",8,200000000000n),l=await deployMock("NanoLaunchpad",treasurySigner.address,await feed.getAddress(),[owner.address,alice.address,bob.address]);
  const curveTokenDeployer2 = await deployMock("NanoCurveTokenDeployer");
  await l.setTokenDeployer(await curveTokenDeployer2.getAddress());
  const value=await l.minimumPromoDevBuyWei();const tx=await l.connect(alice).createToken("Pause Safe","PS",E("1000000000"),0,0,10000,{value});const rc=await tx.wait();const ev=rc.logs.map(x=>{try{return l.interface.parseLog(x)}catch{return null}}).find(x=>x&&x.name==="CurveCreated");const curve=await ethers.getContractAt("NanoBondingCurve",ev.args.curve);const token=await ethers.getContractAt("NanoCurveToken",ev.args.token);
  await curve.connect(alice).buy(0,{value:E("0.02")});const amount=(await token.balanceOf(alice.address))/50n;await token.connect(alice).approve(await curve.getAddress(),amount);await l.pause();await curve.connect(alice).sell(amount,0);expect(await l.paused()).eq(true);
 });
   it("leaves ordinary and exempt-wallet transfers untaxed and routes the universal 0.8% DEX tax to treasury",async()=>{
   const n=await deployMock("NanoToken",treasurySigner.address,E("10000"));await n.setTaxExempt(bob.address,true);await n.transfer(alice.address,E("1000"));
   await n.connect(alice).transfer(bob.address,E("100"));expect(await n.balanceOf(bob.address)).eq(E("100"));
   await n.setExternalDexPair(admin.address,true);await n.connect(alice).transfer(admin.address,E("100"));expect(await n.balanceOf(admin.address)).eq(E("99.2"));expect(await n.balanceOf(treasurySigner.address)).eq(E("0.8"));
  });

it("wraps native BNB into WBNB and accrues a normalized 50/50 ledger",async()=>{
  const w=await deployMock("MockWBNB"),u=await deployMock("MockERC20","USDT","USDT",18),n=await deployMock("MockERC20","NANO","NANO",18);
  const feed=await deployMock("MockPriceFeed",8,200000000000n),sink=await deployMock("MockFeeSink"),factory=await deployMock("NanoDexFactory",await sink.getAddress());
  const router=await deployMock("NanoDexRouter",await factory.getAddress(),await w.getAddress());
  const tr=await deployMock("NanoTreasurySplitter",admin.address,await n.getAddress(),await u.getAddress());
  await tr.configureSettlement(await w.getAddress(),await router.getAddress(),await feed.getAddress(),100,86400);
  await tr.configureBuckets(alice.address,bob.address,treasurySigner.address,owner.address);
  await owner.sendTransaction({to:await tr.getAddress(),value:E("1")});
  expect(await w.balanceOf(await tr.getAddress())).eq(E("0.5"));
  expect(await tr.devAccruedWbnb()).eq(E("0.5"));
  expect(await tr.ecosystemAccruedWbnb()).eq(0n);
  expect(await tr.devAccruedUsdE8()).eq(100000000000n);
  expect(await tr.ecosystemAccruedUsdE8()).eq(0n);
  expect(await w.balanceOf(alice.address)).eq(E("0.125"));
});
it("rejects manual dev claims from callers other than NANO_ADMIN_PROFIT_WALLET",async()=>{
  const w=await deployMock("MockWBNB"),u=await deployMock("MockERC20","USDT","USDT",18),n=await deployMock("MockERC20","NANO","NANO",18);
  const tr=await deployMock("NanoTreasurySplitter",admin.address,await n.getAddress(),await u.getAddress());
  await expect(tr.connect(alice).claimDevRevenue()).revertedWith("ADMIN_ONLY");
});

 it("automatically pays the $10,000 dev bucket and sweeps the $250 ecosystem bucket four ways",async()=>{
  const w=await deployMock("MockWBNB"),u=await deployMock("MockERC20","USDT","USDT",18),n=await deployMock("MockERC20","NANO","NANO",18);
  const feed=await deployMock("MockPriceFeed",8,200000000000n),sink=await deployMock("MockFeeSink"),factory=await deployMock("NanoDexFactory",await sink.getAddress());
  const router=await deployMock("NanoDexRouter",await factory.getAddress(),await w.getAddress());
  const tr=await deployMock("NanoTreasurySplitter",admin.address,await n.getAddress(),await u.getAddress());
  await tr.configureSettlement(await w.getAddress(),await router.getAddress(),await feed.getAddress(),100,86400);
  await tr.configureBuckets(alice.address,bob.address,treasurySigner.address,owner.address);
  await owner.sendTransaction({to:await tr.getAddress(),value:E("0.25")});
  expect(await w.balanceOf(alice.address)).eq(E("0.03125"));
  expect(await w.balanceOf(bob.address)).eq(E("0.03125"));
  expect(await w.balanceOf(treasurySigner.address)).eq(E("0.03125"));
  expect(await w.balanceOf(owner.address)).eq(E("0.03125"));
  expect(await tr.ecosystemAccruedWbnb()).eq(0n);
  await owner.sendTransaction({to:await tr.getAddress(),value:E("9.75")});
  expect(await w.balanceOf(admin.address)).eq(E("5"));
  expect(await tr.devAccruedWbnb()).eq(0n);
 });
 it("allows only the configured admin wallet to manually claim accrued WBNB",async()=>{
  const w=await deployMock("MockWBNB"),u=await deployMock("MockERC20","USDT","USDT",18),n=await deployMock("MockERC20","NANO","NANO",18);
  const feed=await deployMock("MockPriceFeed",8,200000000000n),sink=await deployMock("MockFeeSink"),factory=await deployMock("NanoDexFactory",await sink.getAddress());
  const router=await deployMock("NanoDexRouter",await factory.getAddress(),await w.getAddress());
  const tr=await deployMock("NanoTreasurySplitter",admin.address,await n.getAddress(),await u.getAddress());
  await tr.configureSettlement(await w.getAddress(),await router.getAddress(),await feed.getAddress(),100,86400);
  await tr.configureBuckets(alice.address,bob.address,treasurySigner.address,owner.address);
  await owner.sendTransaction({to:await tr.getAddress(),value:E("0.1")});
  await expect(tr.connect(alice).claimDevRevenue()).revertedWith("ADMIN_ONLY");
  await tr.connect(admin).claimDevRevenue();
  expect(await w.balanceOf(admin.address)).eq(E("0.05"));
  expect(await tr.devAccruedWbnb()).eq(0n);
 });

it("swaps ERC-20 protocol tax into WBNB and credits the observed output 50/50",async()=>{
 const w=await deployMock("MockWBNB"),u=await deployMock("MockERC20","USDT","USDT",18),n=await deployMock("MockERC20","NANO","NANO",18),asset=await deployMock("MockERC20","FEE","FEE",18);
 const feed=await deployMock("MockPriceFeed",8,200000000000n),router=await deployMock("MockTreasuryRouter",await w.getAddress());
 const tr=await deployMock("NanoTreasurySplitter",admin.address,await n.getAddress(),await u.getAddress());
 await tr.configureSettlement(await w.getAddress(),await router.getAddress(),await feed.getAddress(),100,86400);
 await tr.configureBuckets(alice.address,bob.address,treasurySigner.address,owner.address);
 await w.deposit({value:E("1")});await w.transfer(await router.getAddress(),E("1"));
 await router.setQuote(E("1"),E("1"));await asset.transfer(await tr.getAddress(),E("100"));
 const assetAddress=await asset.getAddress();await ethers.provider.send("hardhat_setBalance",[assetAddress,"0x1000000000000000000"]);await ethers.provider.send("hardhat_impersonateAccount",[assetAddress]);
 const assetSigner=await ethers.getSigner(assetAddress);await tr.connect(assetSigner).creditERC20Fee(assetAddress,E("100"));
 await ethers.provider.send("hardhat_stopImpersonatingAccount",[assetAddress]);
 expect(await tr.devAccruedWbnb()).eq(E("0.5"));expect(await tr.ecosystemAccruedWbnb()).eq(0n);
 expect(await w.balanceOf(await tr.getAddress())).eq(E("0.5"));
 expect(await w.balanceOf(alice.address)).eq(E("0.125"));
});
it("falls back to the NanoDexRouter quote when the Chainlink round is stale",async()=>{
 const w=await deployMock("MockWBNB"),u=await deployMock("MockERC20","USDT","USDT",18),n=await deployMock("MockERC20","NANO","NANO",18);
 const now=(await ethers.provider.getBlock("latest")).timestamp;
 const feed=await deployMock("MockTreasuryOracle",8,200000000000n,now),router=await deployMock("MockTreasuryRouter",await w.getAddress());
 await router.setQuote(E("2000"),E("0"));
 const tr=await deployMock("NanoTreasurySplitter",admin.address,await n.getAddress(),await u.getAddress());
 await tr.configureSettlement(await w.getAddress(),await router.getAddress(),await feed.getAddress(),100,60);
 await tr.configureBuckets(alice.address,bob.address,treasurySigner.address,owner.address);
 await feed.setUpdatedAt(now-3600);
 await owner.sendTransaction({to:await tr.getAddress(),value:E("1")});
 expect(await tr.devAccruedUsdE8()).eq(100000000000n);
 expect(await tr.ecosystemAccruedUsdE8()).eq(0n);
 expect(await w.balanceOf(alice.address)).eq(E("0.125"));
});
it("reverts ERC-20 conversion when actual WBNB output violates minAmountOut slippage guard",async()=>{
 const w=await deployMock("MockWBNB"),u=await deployMock("MockERC20","USDT","USDT",18),n=await deployMock("MockERC20","NANO","NANO",18),asset=await deployMock("MockERC20","FEE","FEE",18);
 const feed=await deployMock("MockPriceFeed",8,200000000000n),router=await deployMock("MockTreasuryRouter",await w.getAddress());
 const tr=await deployMock("NanoTreasurySplitter",admin.address,await n.getAddress(),await u.getAddress());
 await tr.configureSettlement(await w.getAddress(),await router.getAddress(),await feed.getAddress(),100,86400);
 await w.deposit({value:E("1")});await w.transfer(await router.getAddress(),E("1"));
 await router.setQuote(E("1"),E("0.98"));await asset.transfer(await tr.getAddress(),E("100"));
 const assetAddress=await asset.getAddress();await ethers.provider.send("hardhat_setBalance",[assetAddress,"0x1000000000000000000"]);await ethers.provider.send("hardhat_impersonateAccount",[assetAddress]);
 const assetSigner=await ethers.getSigner(assetAddress);
 await expect(tr.connect(assetSigner).creditERC20Fee(assetAddress,E("100"))).revertedWith("NO_FEE_ROUTE");
 await ethers.provider.send("hardhat_stopImpersonatingAccount",[assetAddress]);
});

});
