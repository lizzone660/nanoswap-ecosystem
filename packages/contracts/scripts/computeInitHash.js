const hre = require("hardhat");
const fs = require("fs");
const path = require("path");
async function main() {
  const artifact = await hre.artifacts.readArtifact("NanoDexPair");
  const hash = hre.ethers.keccak256(artifact.bytecode);
  const target = path.join(__dirname, "../contracts/core/NanoDexLibrary.sol");
  let source = fs.readFileSync(target, "utf8");
  source = source.replace(/bytes32 internal constant INIT_CODE_HASH = bytes32\(0\);/, `bytes32 internal constant INIT_CODE_HASH = ${hash};`);
  fs.writeFileSync(target, source);
  console.log("NanoDexPair creation bytecode:", hash);
  console.log("Updated:", target);
}
main().catch(e => { console.error(e); process.exitCode = 1; });
