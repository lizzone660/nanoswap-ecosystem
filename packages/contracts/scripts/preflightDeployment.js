"use strict";
const { getAddress, Wallet, HDNodeWallet, keccak256, toUtf8Bytes } = require("ethers");

function deriveKeeperAddresses(seed, admin, count = 150) {
  const isMnemonic = seed.trim().split(/\s+/).length >= 12;
  const root = isMnemonic ? null : HDNodeWallet.fromSeed(keccak256(toUtf8Bytes("NanoSwap:keeper-pool:v1:" + seed.toLowerCase())));
  const excluded = new Set([admin.toLowerCase()]);
  const addresses = [];
  for (let index = 0; addresses.length < count; index++) {
    const derivationPath = "m/44'/60'/0'/0/" + index;
    const wallet = isMnemonic
      ? HDNodeWallet.fromPhrase(seed, undefined, derivationPath)
      : root.derivePath(derivationPath);
    const address = getAddress(wallet.address);
    if (!excluded.has(address.toLowerCase())) {
      excluded.add(address.toLowerCase());
      addresses.push(address);
    }
  }
  return addresses;
}

async function main() {
  const env = process.env;
  const target = env.DEPLOY_TARGET;
  const expectedChainId = target === "bscMainnet" ? 56 : target === "bscTestnet" ? 97 : 0;
  if (!expectedChainId) throw new Error("DEPLOY_TARGET must be bscMainnet or bscTestnet");
  if (!/^0x[0-9a-fA-F]{64}$/.test(env.DEPLOYER_PRIVATE_KEY || "")) throw new Error("DEPLOYER_PRIVATE_KEY is missing or malformed");
  if (!env.ADMIN_PROFIT_WALLET) throw new Error("ADMIN_PROFIT_WALLET is required");
  const admin = getAddress(env.ADMIN_PROFIT_WALLET);
  const deployer = new Wallet(env.DEPLOYER_PRIVATE_KEY).address;
  if (admin.toLowerCase() === deployer.toLowerCase()) throw new Error("ADMIN_PROFIT_WALLET must be separate from the deployer/keeper operations wallet");
  const configuredKeepers = (env.NANO_KEEPER_ADDRESSES || "").split(",").map(x => x.trim()).filter(Boolean).map(getAddress);
  const keeperSeed = env.MASTER_KEEPER_MNEMONIC || env.DEPLOYER_PRIVATE_KEY;
  const keepers = configuredKeepers.length ? configuredKeepers : deriveKeeperAddresses(keeperSeed, admin, 150);
  if (target === "bscMainnet" && keepers.length !== 150) throw new Error("BSC Mainnet requires exactly 150 keeper addresses");
  if (new Set(keepers.map(x => x.toLowerCase())).size !== keepers.length) throw new Error("Keeper address list contains duplicates");
  const primaryKeeper = env.NANO_KEEPER_ADDRESS ? getAddress(env.NANO_KEEPER_ADDRESS) : keepers[0] || deployer;
  if (keepers.length && !keepers.some(x => x.toLowerCase() === primaryKeeper.toLowerCase())) throw new Error("NANO_KEEPER_ADDRESS must be included in NANO_KEEPER_ADDRESSES");
  if (keepers.some(x => x.toLowerCase() === admin.toLowerCase())) throw new Error("ADMIN_PROFIT_WALLET must not be included in NANO_KEEPER_ADDRESSES");
  const keeperSigner = env.NANO_KEEPER_SIGNER_ADDRESS
    ? getAddress(env.NANO_KEEPER_SIGNER_ADDRESS)
    : env.MASTER_KEEPER_MNEMONIC
      ? HDNodeWallet.fromPhrase(env.MASTER_KEEPER_MNEMONIC, undefined, "m/44'/60'/0'/0/0").address
      : deployer;
  const keeperGasReserve = env.NANO_KEEPER_GAS_RESERVE_ADDRESS ? getAddress(env.NANO_KEEPER_GAS_RESERVE_ADDRESS) : deployer;
  if (keeperSigner.toLowerCase() === admin.toLowerCase()) throw new Error("NANO_KEEPER_SIGNER_ADDRESS must be separate from ADMIN_PROFIT_WALLET");
  if (keeperGasReserve.toLowerCase() === admin.toLowerCase()) throw new Error("NANO_KEEPER_GAS_RESERVE_ADDRESS must be separate from ADMIN_PROFIT_WALLET");
  if (target === "bscTestnet") {
    for (const key of ["NANO_WBNB_ADDRESS", "NANO_USDT_ADDRESS", "NANO_USDC_ADDRESS", "NANO_PANCAKE_ROUTER", "NANO_BISWAP_ROUTER", "NANO_BNB_USD_FEED"]) {
      if (!env[key]) throw new Error("BSC Testnet requires " + key);
      getAddress(env[key]);
    }
  }
  const rpc = target === "bscMainnet"
    ? env.BSC_MAINNET_RPC_URL || "https://bsc-dataseed.binance.org"
    : env.BSC_TESTNET_RPC_URL || "https://data-seed-prebsc-1.binance.org:8545";
  const response = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method: "eth_chainId", params: [], id: 1 }) });
  if (!response.ok) throw new Error("RPC preflight returned HTTP " + response.status);
  const payload = await response.json();
  if (!payload.result || Number(BigInt(payload.result)) !== expectedChainId) throw new Error("RPC chain ID mismatch; expected " + expectedChainId + ", received " + payload.result);
  console.log("DEPLOYMENT_PREFLIGHT_OK", JSON.stringify({ target, chainId: expectedChainId, admin, deployer, keeperCount: keepers.length, keeperSource: configuredKeepers.length ? "secret" : env.MASTER_KEEPER_MNEMONIC ? "keeper-mnemonic" : "deterministic-deployer-derived", primaryKeeper, keeperSigner, keeperGasReserve, transactionBroadcast: false }));
}
main().catch(error => { console.error("DEPLOYMENT_PREFLIGHT_FAILED", error.message); process.exitCode = 1; });
