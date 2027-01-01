const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("ethers");

const RPC_URL = "https://bsc-rpc.publicnode.com";
const EXPECTED_CHAIN_ID = 56n;
const FROM = "0xC6F6eD4b7B489E1755551F628E02eE90d92C8a2C";
const CONTROLLER = "0xD4A54b0077b7e77e8B485d1b33D6bA272eb8Fc1B";
const VAULT = "0x0dB286BcD31bbf39F63D3A5acF9770A61d352A2F";
const LAUNCHPAD = "0xCC541b50B5525e0f2399679CAEAA41B44aAaf4EB";
const BUY_VALUE = 500_000_000_000_000n;
const BUY_NET_FOR_QUOTE = 495_000_000_000_000n;
const SLIPPAGE_BPS = 100n;
const PROMO_NAME = "Nano New Year 2027";
const PROMO_SYMBOL = "NY27";
const PROMO_SUPPLY = ethers.parseEther("1000000000");
const PROMO_BUY_TAX_BPS = 0;
const PROMO_SELL_TAX_BPS = 0;
const PROMO_MAX_WALLET_BPS = 200;

function findArtifact(root, contractName) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name === contractName + ".json" && !entry.name.endsWith(".dbg.json")) {
        const artifact = JSON.parse(fs.readFileSync(full, "utf8"));
        if (artifact.contractName === contractName && Array.isArray(artifact.abi)) return artifact;
      }
    }
  }
  throw new Error("Compiled artifact not found for " + contractName + "; run hardhat compile first.");
}
function stringify(value) {
  return JSON.stringify(value, (_, v) => typeof v === "bigint" ? v.toString() : v, 2);
}
function extractRevertData(error) {
  const seen = new Set();
  const queue = [error];
  while (queue.length) {
    const current = queue.shift();
    if (!current || (typeof current !== "object" && typeof current !== "string")) continue;
    if (typeof current === "string") {
      const match = current.match(/0x[0-9a-fA-F]{8,}/);
      if (match) return match[0];
      continue;
    }
    if (seen.has(current)) continue;
    seen.add(current);
    for (const key of ["data", "error", "info", "cause", "value", "result", "message", "shortMessage"]) {
      if (current[key] !== undefined) queue.push(current[key]);
    }
  }
  return null;
}
function decodeRevert(error, iface) {
  const data = extractRevertData(error);
  if (data) {
    try {
      const parsed = iface.parseError(data);
      if (parsed) return { kind: "custom", name: parsed.name, signature: parsed.signature, args: parsed.args.map(String), data };
    } catch {}
    if (data.startsWith("0x08c379a0")) {
      try {
        const [reason] = ethers.AbiCoder.defaultAbiCoder().decode(["string"], "0x" + data.slice(10));
        return { kind: "Error(string)", reason, data };
      } catch {}
    }
    if (data.startsWith("0x4e487b71")) {
      try {
        const [code] = ethers.AbiCoder.defaultAbiCoder().decode(["uint256"], "0x" + data.slice(10));
        return { kind: "Panic(uint256)", code: code.toString(), data };
      } catch {}
    }
    return { kind: "unknown", data, message: error.shortMessage || error.message };
  }
  return { kind: "no-revert-data", message: error.shortMessage || error.message || String(error) };
}
async function estimate(provider, tx, iface) {
  try {
    const gas = await provider.estimateGas(tx);
    return { ok: true, gas: gas.toString() };
  } catch (error) {
    return { ok: false, revert: decodeRevert(error, iface) };
  }
}
async function main() {
  const root = path.resolve(__dirname, "..");
  const controllerArtifact = findArtifact(path.join(root, "artifacts"), "NanoMigrationController");
  const vaultArtifact = findArtifact(path.join(root, "artifacts"), "NanoMarketReserveVault");
  const launchpadArtifact = findArtifact(path.join(root, "artifacts"), "NanoLaunchpad");
  const controllerInterface = new ethers.Interface(controllerArtifact.abi);
  const vaultInterface = new ethers.Interface(vaultArtifact.abi);
  const launchpadInterface = new ethers.Interface(launchpadArtifact.abi);
  const provider = new ethers.JsonRpcProvider(RPC_URL, undefined, { staticNetwork: true });
  const network = await provider.getNetwork();
  if (network.chainId !== EXPECTED_CHAIN_ID) throw new Error("Wrong RPC chain: expected 56, received " + network.chainId);

  const controller = new ethers.Contract(CONTROLLER, controllerArtifact.abi, provider);
  const vault = new ethers.Contract(VAULT, vaultArtifact.abi, provider);
  const state = {};
  for (const [label, read] of [
    ["reservesInitialized", () => controller.reservesInitialized()],
    ["graduated", () => controller.graduated()],
    ["reserveWei", () => controller.reserveWei()],
    ["targetBnbWei", () => controller.targetBnbWei()],
    ["quoteBuy_495000000000000", () => controller.quoteBuy(BUY_NET_FOR_QUOTE)],
    ["liquidityRemaining", () => vault.liquidityRemaining()]
  ]) {
    try {
      state[label] = await read();
    } catch (error) {
      state[label] = { error: decodeRevert(error, label === "liquidityRemaining" ? vaultInterface : controllerInterface) };
    }
  }

  const quote = state.quoteBuy_495000000000000;
  let buyMinOut = 0n;
  if (typeof quote === "bigint" && quote > 0n) buyMinOut = quote * (10_000n - SLIPPAGE_BPS) / 10_000n;
  const buyData = controllerInterface.encodeFunctionData("buy", [buyMinOut]);
  const buyEstimate = await estimate(provider, {
    from: FROM, to: CONTROLLER, value: ethers.toBeHex(BUY_VALUE), data: buyData
  }, controllerInterface);

  const launchArgs = [PROMO_NAME, PROMO_SYMBOL, PROMO_SUPPLY, PROMO_BUY_TAX_BPS, PROMO_SELL_TAX_BPS, PROMO_MAX_WALLET_BPS];
  const launchData = launchpadInterface.encodeFunctionData("createToken", launchArgs);
  const launchEstimate = await estimate(provider, {
    from: FROM, to: LAUNCHPAD, value: "0x0", data: launchData
  }, launchpadInterface);

  console.log("NANOSWAP_LIVE_TX_DIAGNOSTIC");
  console.log(stringify({
    chainId: network.chainId,
    rpc: RPC_URL,
    readOnly: true,
    sender: FROM,
    migrationController: { address: CONTROLLER, state },
    marketReserveVault: { address: VAULT },
    buySimulation: {
      target: CONTROLLER, valueWei: BUY_VALUE, quoteInputWei: BUY_NET_FOR_QUOTE,
      slippageBps: SLIPPAGE_BPS, minNanoOut: buyMinOut, calldata: buyData,
      estimateGas: buyEstimate, passed: buyEstimate.ok
    },
    promotionalLaunchSimulation: {
      target: LAUNCHPAD, valueWei: 0n,
      args: { name: PROMO_NAME, symbol: PROMO_SYMBOL, supply: PROMO_SUPPLY,
        buyTaxBps: PROMO_BUY_TAX_BPS, sellTaxBps: PROMO_SELL_TAX_BPS, maxWalletBps: PROMO_MAX_WALLET_BPS },
      calldata: launchData, estimateGas: launchEstimate, passed: launchEstimate.ok
    },
    warning: "eth_estimateGas is simulation only. No transaction was signed or broadcast. A passing estimate is state- and block-dependent."
  }));
  await provider.destroy();
  if (!buyEstimate.ok || !launchEstimate.ok) process.exitCode = 1;
}
main().catch(error => {
  console.error("LIVE_DIAGNOSTIC_FATAL", error.stack || error.message || String(error));
  process.exitCode = 1;
});
