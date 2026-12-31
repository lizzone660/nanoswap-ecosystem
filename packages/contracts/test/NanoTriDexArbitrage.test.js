const { expect } = require("chai");
const { ethers } = require("hardhat");
describe("NanoMMVault legacy Tri-DEX API retirement", function () {
  it("does not expose a signed cross-customer arbitrage path", async function () {
    const [owner, treasury] = await ethers.getSigners();
    const token = await (await ethers.getContractFactory("MockERC20")).deploy("Asset", "AST", 18);
    const wbnb = await (await ethers.getContractFactory("MockWBNB")).deploy();
    const router = await (await ethers.getContractFactory("MockArbitrageRouter")).deploy();
    const vault = await (await ethers.getContractFactory("NanoMMVault")).deploy(treasury.address, await token.getAddress(), await wbnb.getAddress(), await router.getAddress(), await router.getAddress(), await router.getAddress());
    expect(vault.interface.fragments.some(f => f.type === "function" && f.name === "executeSignedTriDexArbitrage")).eq(false);
    expect(vault.interface.fragments.some(f => f.type === "function" && f.name === "strategies")).eq(true);
  });
});
