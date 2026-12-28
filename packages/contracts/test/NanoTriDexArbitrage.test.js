const { expect } = require("chai");
const { ethers } = require("hardhat");
const E=ethers.parseEther;

describe("NanoMMVault signed Tri-DEX arbitrage",function(){
 it("buys on the best venue, sells on the best reverse venue and enforces net profit",async function(){
  const [owner,treasury,keeper]=await ethers.getSigners();
  const tokenA=await (await ethers.getContractFactory("MockERC20")).deploy("Asset A","A",18);
  const tokenB=await (await ethers.getContractFactory("MockERC20")).deploy("Asset B","B",18);
  const r1=await (await ethers.getContractFactory("MockArbitrageRouter")).deploy();
  const r2=await (await ethers.getContractFactory("MockArbitrageRouter")).deploy();
  const r3=await (await ethers.getContractFactory("MockArbitrageRouter")).deploy();
  const vault=await (await ethers.getContractFactory("NanoMMVault")).deploy(treasury.address,await tokenA.getAddress(),await tokenB.getAddress(),await r1.getAddress(),await r2.getAddress(),await r3.getAddress());
  await tokenA.transfer(await vault.getAddress(),E("100"));
  await tokenB.transfer(await r1.getAddress(),E("105"));
  await tokenA.transfer(await r2.getAddress(),E("120"));
  await r1.setRate(await tokenA.getAddress(),await tokenB.getAddress(),10500);
  await r2.setRate(await tokenA.getAddress(),await tokenB.getAddress(),10200);
  await r3.setRate(await tokenA.getAddress(),await tokenB.getAddress(),10000);
  await r1.setRate(await tokenB.getAddress(),await tokenA.getAddress(),10000);
  await r2.setRate(await tokenB.getAddress(),await tokenA.getAddress(),10500);
  await r3.setRate(await tokenB.getAddress(),await tokenA.getAddress(),10000);
  const deadline=BigInt((await ethers.provider.getBlock("latest")).timestamp+240);
  const chainId=(await ethers.provider.getNetwork()).chainId;
  const domain={name:"NanoMMVault",version:"1",chainId,verifyingContract:await vault.getAddress()};
  const types={TriDexArbitrage:[
   {name:"keeper",type:"address"},{name:"tokenA",type:"address"},{name:"tokenB",type:"address"},
   {name:"amountIn",type:"uint256"},{name:"minProfit",type:"uint256"},{name:"deadline",type:"uint256"},{name:"nonce",type:"uint256"}
  ]};
  const value={keeper:keeper.address,tokenA:await tokenA.getAddress(),tokenB:await tokenB.getAddress(),amountIn:E("100"),minProfit:E("5"),deadline,nonce:0};
  const sig=await owner.signTypedData(domain,types,value);
  await vault.connect(keeper).executeSignedTriDexArbitrage(keeper.address,value.tokenA,value.tokenB,value.amountIn,value.minProfit,deadline,0,sig);
  expect(await tokenA.balanceOf(await vault.getAddress())).eq(E("110.25"));
  expect(await vault.keeperNonces(keeper.address)).eq(1n);
  await expect(vault.connect(keeper).executeSignedTriDexArbitrage(keeper.address,value.tokenA,value.tokenB,value.amountIn,value.minProfit,deadline,0,sig)).revertedWith("NONCE");
 });
});
