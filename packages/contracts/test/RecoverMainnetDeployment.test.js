const { expect } = require("chai");
const { ethers, artifacts } = require("hardhat");
const { matchCreationInput, encodeConstructorArguments, scanCreationTransactions, DEPLOYER_ADDRESS } = require("../scripts/recoverMainnetDeployment");

describe("recoverMainnetDeployment bytecode decoding", function () {
  it("matches a compiled artifact and decodes exact constructor arguments", async function () {
    const artifact = await artifacts.readArtifact("NanoDexRouter");
    const factory = "0x1111111111111111111111111111111111111111";
    const wrappedNative = "0x2222222222222222222222222222222222222222";
    const encoded = encodeConstructorArguments(artifact, [factory, wrappedNative]);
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

describe("recoverMainnetDeployment free RPC transaction scan", function () {
  it("finds deployer CREATE transactions and preserves their nonce and block metadata", async function () {
    const created = "0x3333333333333333333333333333333333333333";
    const tx = { hash: "0x" + "ab".repeat(32), from: DEPLOYER_ADDRESS, nonce: 418, to: null, data: "0x60006000" };
    const callTx = { hash: "0x" + "cd".repeat(32), from: DEPLOYER_ADDRESS, nonce: 419, to: created, data: "0x1234" };
    const provider = {
      getBlockNumber: async () => 101,
      getBlock: async (n, prefetch) => ({
        timestamp: 1798802000,
        prefetchedTransactions: n === 100 ? [tx] : n === 101 ? [callTx] : [],
        transactions: []
      }),
      getTransactionReceipt: async hash => hash === tx.hash ? { contractAddress: created } : null
    };
    const result = await scanCreationTransactions(provider, { startBlock: 100, endBlock: 101 });
    expect(result.creations.get(created.toLowerCase())).to.include({
      txHash: tx.hash, nonce: 418, blockNumber: 100, type: "direct"
    });
    expect(result.transactions.map(x => x.nonce)).to.deep.equal([418, 419]);
  });
});
