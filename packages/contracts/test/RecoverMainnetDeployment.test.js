const { expect } = require("chai");
const { ethers, artifacts } = require("hardhat");
const { matchCreationInput } = require("../scripts/recoverMainnetDeployment");

describe("recoverMainnetDeployment bytecode decoding", function () {
  it("matches a compiled artifact and decodes exact constructor arguments", async function () {
    const artifact = await artifacts.readArtifact("NanoDexRouter");
    const factory = "0x1111111111111111111111111111111111111111";
    const wrappedNative = "0x2222222222222222222222222222222222222222";
    const encoded = new ethers.Interface(artifact.abi).encodeDeploy([factory, wrappedNative]);
    const decoded = matchCreationInput(artifact.bytecode + encoded.slice(2), artifact);
    expect(decoded).to.deep.equal([factory, wrappedNative]);
  });
  it("returns null when the creation bytecode does not match", async function () {
    const artifact = await artifacts.readArtifact("NanoDexRouter");
    expect(matchCreationInput("0x60006000", artifact)).to.equal(null);
  });
  it("rejects malformed or unresolved artifact bytecode", function () {
    expect(() => matchCreationInput("0x6000", {bytecode:"0x__unlinked__",abi:[]})).to.throw(/malformed\/unlinked/);
  });
});
