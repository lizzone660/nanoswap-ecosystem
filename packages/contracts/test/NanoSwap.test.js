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
 it("keeps first 200 launches promo-fee-free, limits promo wallets to two and pauses launches",async()=>{
  const feed=await deployMock("MockPriceFeed",8,200000000000n),l=await deployMock("NanoLaunchpad",treasurySigner.address,await feed.getAddress(),[owner.address,alice.address,bob.address]);
  const curveTokenDeployer0 = await deployMock("NanoCurveTokenDeployer");
  await l.setTokenDeployer(await curveTokenDeployer0.getAddress());
  expect(await l.PROMO_COUNT()).eq(200n);expect(await l.curveFeeBpsForIndex(200)).eq(0);expect(await l.curveFeeBpsForIndex(201)).eq(25);expect(await l.curveFeeBpsForIndex(5999)).eq(25);
  expect(await l.migrationFeeUsdE8ForIndex(200)).eq(150000000n);expect(await l.migrationFeeUsdE8ForIndex(201)).eq(200000000n);
  const v=await l.minimumDevBuyWei(),promo=await l.minimumPromoDevBuyWei();expect(v).eq(E("0.005"));expect(promo).eq(E("0.0125"));await expect(l.connect(bob).createToken("Underpaid","LOW",E("1000000000"),0,0,0,{value:promo-1n})).revertedWith("PROMO_DEV_BUY");await l.connect(alice).createToken("One","ONE",E("1000000000"),0,0,0,{value:promo});await l.connect(alice).createToken("Two","TWO",E("1000000000"),0,0,0,{value:promo});
  await expect(l.connect(alice).createToken("Three","THR",E("1000000"),0,0,0,{value:v})).revertedWith("FREE_LIMIT");
  await l.pause();await expect(l.connect(bob).createToken("Paused","P","1000000",0,0,0,{value:v})).reverted;
 });
 it("uses virtual-reserve constant-product quotes and converts migration fees from USD",async()=>{
  const feed=await deployMock("MockPriceFeed",8,200000000000n),c=await deployMock("NanoBondingCurve",treasurySigner.address,await feed.getAddress(),0,150000000n,[owner.address,alice.address,bob.address]);
  expect(await c.migrationFeeWei()).eq(E("0.00075"));const q=await c.quoteBuy(E("1"));expect(q).gt(0);expect(q).eq(E("500000000"));
  const c2=await deployMock("NanoBondingCurve",treasurySigner.address,await feed.getAddress(),25,200000000n,[owner.address,alice.address,bob.address]);expect(await c2.curveFeeBps()).eq(25);expect(await c2.migrationFeeWei()).eq(E("0.001"));
 });
 it("splits collected curve tax 50/50 and enforces the fixed two-percent max wallet",async()=>{
  const t=await deployMock("NanoCurveToken","Test","TST",E("1000"),owner.address,alice.address,treasurySigner.address,500,500,1000,[admin.address,treasurySigner.address,owner.address]);
  await t.connect(alice).transfer(bob.address,E("20"));expect(await t.balanceOf(owner.address)).eq(E("0.5"));expect(await t.balanceOf(treasurySigner.address)).eq(E("0.5"));expect(await t.balanceOf(bob.address)).eq(E("19"));
  await expect(t.connect(alice).transfer(bob.address,E("1.1"))).revertedWith("MAX_WALLET");
  await t.connect(bob).transfer(alice.address,E("10"));expect(await t.balanceOf(owner.address)).eq(E("0.75"));expect(await t.balanceOf(treasurySigner.address)).eq(E("0.75"));
 });
 it("graduates atomically with equal one-third native liquidity and burns all LP",async()=>{
  const feed=await deployMock("MockPriceFeed",8,200000000000n),wb=await deployMock("MockWBNB"),sink=treasurySigner.address;
  const f=await deployMock("NanoDexFactory",sink),f1=await deployMock("NanoDexFactory",sink),f2=await deployMock("NanoDexFactory",sink);
  const r=await deployMock("NanoDexRouter",await f.getAddress(),await wb.getAddress()),r1=await deployMock("NanoDexRouter",await f1.getAddress(),await wb.getAddress()),r2=await deployMock("NanoDexRouter",await f2.getAddress(),await wb.getAddress());
  const A=await ethers.getContractFactory("TriDexRouterAdapter");const a0=await A.deploy(await r.getAddress(),owner.address,await wb.getAddress(),sink,true);const a1=await A.deploy(await r1.getAddress(),owner.address,await wb.getAddress(),sink,true);const a2=await A.deploy(await r2.getAddress(),owner.address,await wb.getAddress(),sink,true);
  const l=await deployMock("NanoLaunchpad",sink,await feed.getAddress(),[await a0.getAddress(),await a1.getAddress(),await a2.getAddress()]);
  const curveTokenDeployer1 = await deployMock("NanoCurveTokenDeployer");
  await l.setTokenDeployer(await curveTokenDeployer1.getAddress());
  const before=await ethers.provider.getBalance(sink);const tx=await l.createToken("Graduate","GRD",E("1000000000"),0,0,0,{value:E("24")});const receipt=await tx.wait();
  const event=receipt.logs.map(x=>{try{return l.interface.parseLog(x)}catch{return null}}).find(x=>x&&x.name==="CurveCreated");const curve=await ethers.getContractAt("NanoBondingCurve",event.args.curve);const token=await ethers.getContractAt("NanoCurveToken",event.args.token);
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
  const amount=(await token.balanceOf(alice.address))/50n;await token.connect(alice).approve(await curve.getAddress(),amount);await l.pause();await curve.connect(alice).sell(amount,0);expect(await l.paused()).eq(true);
 });
   it("leaves ordinary and exempt-wallet transfers untaxed and routes the universal 0.8% DEX tax to treasury",async()=>{
   const n=await deployMock("NanoToken",treasurySigner.address,E("10000"));await n.setTaxExempt(bob.address,true);await n.transfer(alice.address,E("1000"));
   await n.connect(alice).transfer(bob.address,E("100"));expect(await n.balanceOf(bob.address)).eq(E("100"));
   await n.setExternalDexPair(admin.address,true);await n.connect(alice).transfer(admin.address,E("100"));expect(await n.balanceOf(admin.address)).eq(E("99.2"));expect(await n.balanceOf(treasurySigner.address)).eq(E("0.8"));
  });

it("values BNB in USDT through the live NanoDexRouter quote",async()=>{
  const w=await deployMock("MockWBNB"),u=await deployMock("MockERC20","USDT","USDT",18),n=await deployMock("MockERC20","NANO","NANO",18),tr=await deployMock("NanoTreasurySplitter",admin.address,await n.getAddress(),await u.getAddress()),f=await deployMock("NanoDexFactory",await tr.getAddress()),r=await deployMock("NanoDexRouter",await f.getAddress(),await w.getAddress());
  await f.createPair(await w.getAddress(),await u.getAddress());const pair=await ethers.getContractAt("NanoDexPair",await f.getPair(await w.getAddress(),await u.getAddress()));await w.deposit({value:E("1")});await w.transfer(await pair.getAddress(),E("1"));await u.transfer(await pair.getAddress(),E("2000"));await pair.mint(owner.address);
  await tr.configureValuation(await r.getAddress(),await w.getAddress(),100);await owner.sendTransaction({to:await tr.getAddress(),value:E("0.1")});const quote=await r.getAmountsOut(E("0.1"),[await w.getAddress(),await u.getAddress()]);expect(await tr.bnbValueUsdt()).eq(quote[1]);
 });
 it("distributes treasury 50/12.5/12.5/12.5/12.5 through concrete adapters and burns LP",async()=>{
  const usdt=await deployMock("MockERC20","USDT","USDT",18),n=await deployMock("NanoToken",treasurySigner.address,E("1000000"));
  const tr=await deployMock("NanoTreasurySplitter",admin.address,await n.getAddress(),await usdt.getAddress());
  const w=await deployMock("MockWBNB"),routers=[],adapters=[];await w.deposit({value:E("1000")});
  for(let i=0;i<3;i++){const r=await deployMock("MockV2Router");await n.transfer(await r.getAddress(),E("100000"));await w.transfer(await r.getAddress(),E("100"));routers.push(r);const a=await deployMock("TriDexRouterAdapter",await r.getAddress(),await n.getAddress(),await w.getAddress(),await tr.getAddress(),false);adapters.push(a);}
  await tr.configureAdapters(await adapters[0].getAddress(),await adapters[1].getAddress(),await adapters[2].getAddress());const vault=await deployMock("MockLiquidityAdapter",await n.getAddress());await tr.setMMVault(await vault.getAddress());await usdt.transfer(await tr.getAddress(),E("100"));
  await tr.distributeTreasury();expect(await usdt.balanceOf(admin.address)).eq(E("50"));expect(await usdt.balanceOf(await vault.getAddress())).eq(E("12.5"));
  for(const r of routers)expect(await r.balanceOf(DEAD)).gt(0);
  expect(await routers[0].balanceOf(DEAD)).eq(E("6.25"));expect(await routers[1].balanceOf(DEAD)).eq(E("6.25"));expect(await routers[2].balanceOf(DEAD)).eq(E("6.25"));
   expect(await usdt.balanceOf(await tr.getAddress())).eq(0);
 });
});
