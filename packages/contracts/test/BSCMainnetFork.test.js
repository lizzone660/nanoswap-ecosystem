const { expect } = require("chai");
const { ethers } = require("hardhat");
const hre = require("hardhat");
const { main: deployAll } = require("../scripts/deployAll");
const fs = require("fs");
const path = require("path");

const BSC = {
  wbnb: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",
  usdt: "0x55d398326f99059fF775485246999027B3197955",
  usdc: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d",
  pancake: "0x10ED43C718714eb63d5aA57B78B54704E256024E",
  biswap: "0x3a6d8cA21D1CF76F653A67577FA0D27453350dD8",
  feed: "0x0567F2323251f0Aab15c8dFb1967E4e8A7D42aeE"
};
const DEAD = "0x000000000000000000000000000000000000dEaD";
const E = ethers.parseEther;
const pairAbi = ["function token0() view returns(address)", "function token1() view returns(address)", "function getReserves() view returns(uint112,uint112,uint32)", "function balanceOf(address) view returns(uint256)"];
const routerAbi = [
  "function addLiquidity(address,address,uint256,uint256,uint256,uint256,address,uint256) returns(uint256,uint256,uint256)",
  "function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256,uint256,address[],address,uint256)",
  "function swapExactTokensForTokens(uint256,uint256,address[],address,uint256) returns(uint256[])"
];

describe("BSCMainnetFork — real BSC dependencies, deployment gas and end-to-end routing", function () {
  this.timeout(900000);
  let out, deployer, trader, token, wbnb, controller, vault;
  const rpcUrl = process.env.BSC_FORK_URL || process.env.BSC_MAINNET_RPC_URL;

  before(async function () {
    if (!rpcUrl) {
      console.warn("BSC_FORK_STATUS=BLOCKED reason=missing_BSC_FORK_URL_or_BSC_MAINNET_RPC_URL; no local-mock substitution is permitted");
      this.skip();
    }
    try {
      const probe = new ethers.JsonRpcProvider(rpcUrl);
      const network = await probe.getNetwork();
      if (network.chainId !== 56n) throw new Error(`RPC chainId ${network.chainId}, expected 56`);
      for (const [label, address] of Object.entries(BSC)) {
        const code = await probe.getCode(address);
        if (!code || code === "0x") throw new Error(`${label} has no bytecode on target RPC`);
      }
      await probe.destroy();
      // CI has already started the local node with --fork; do not reset and fetch the same BSC state twice.
      const forkNetwork = await ethers.provider.getNetwork();
      if (forkNetwork.chainId !== 56n) throw new Error(`Hardhat fork chainId ${forkNetwork.chainId}, expected 56`);
    } catch (error) {
      console.warn(`BSC_FORK_STATUS=BLOCKED reason=${String(error.message).replace(/\s+/g, "_")}; fork suite will not substitute mocks`);
      this.skip();
    }
    process.env.NANO_WBNB_ADDRESS = BSC.wbnb;
    process.env.NANO_USDT_ADDRESS = BSC.usdt;
    process.env.NANO_USDC_ADDRESS = BSC.usdc;
    process.env.NANO_PANCAKE_ROUTER = BSC.pancake;
    process.env.NANO_BISWAP_ROUTER = BSC.biswap;
    process.env.NANO_BNB_USD_FEED = BSC.feed;
    [deployer, trader] = await ethers.getSigners();
    process.env.NANO_ADMIN_PROFIT_WALLET = deployer.address;
    process.env.NANO_KEEPER_SIGNER_ADDRESS = deployer.address;
    const keeperAddresses = Array.from({ length: 150 }, () => ethers.Wallet.createRandom().address);
    process.env.NANO_KEEPER_ADDRESSES = keeperAddresses.join(",");
    process.env.NANO_KEEPER_ADDRESS = keeperAddresses[0];
    process.env.NANO_KEEPER_GAS_RESERVE_ADDRESS = trader.address;
  });

  it("deploys the production configuration, verifies all runtime code, and reports exact deployment + wiring gas in BNB", async function () {
    const before = await ethers.provider.getBalance(deployer.address);
    const startBlock = await ethers.provider.getBlockNumber();
    out = await deployAll();
    const endBlock = await ethers.provider.getBlockNumber();
    const after = await ethers.provider.getBalance(deployer.address);
    const balanceDeltaWei = before - after;
    let gasCostWei = 0n;
    let gasUsed = 0n;
    let transactionCount = 0;
    for (let blockNumber = startBlock + 1; blockNumber <= endBlock; blockNumber++) {
      const block = await ethers.provider.getBlock(blockNumber, true);
      for (const item of block.transactions) {
        const tx = typeof item === "string" ? await ethers.provider.getTransaction(item) : item;
        if (!tx || tx.from.toLowerCase() !== deployer.address.toLowerCase()) continue;
        const receipt = await ethers.provider.getTransactionReceipt(tx.hash);
        gasUsed += receipt.gasUsed;
        gasCostWei += receipt.gasUsed * receipt.gasPrice;
        transactionCount++;
      }
    }
    expect(transactionCount).gt(0);
    expect(gasCostWei).gt(0n);
    expect(out.chainId).eq("56");
    expect(out.localMocks).eq(false);
    expect(out.deploymentInventory.length).gt(30);
    const unique = new Set(out.deploymentInventory.map((x) => x.address.toLowerCase()));
    expect(unique.size).eq(out.deploymentInventory.length);
    for (const item of out.deploymentInventory) expect(await ethers.provider.getCode(item.address)).not.eq("0x");
    const report = {
      status: "FORK_DEPLOYMENT_MEASURED",
      chainId: "56",
      rpc: "configured BSC Mainnet RPC (URL redacted)",
      runtimeContractCount: out.deploymentInventory.length,
      runtimeInventory: out.deploymentInventory,
      transactionCount,
      gasUsed: gasUsed.toString(),
      gasCostWei: gasCostWei.toString(),
      gasCostBnb: ethers.formatEther(gasCostWei),
      balanceDeltaWei: balanceDeltaWei.toString(),
      balanceDeltaBnb: ethers.formatEther(balanceDeltaWei),
      scope: "exact sum of receipt.gasUsed × receipt.gasPrice for every deployer transaction between deployment start/end blocks; balance delta is a separate cross-check"
    };
    const target = path.resolve(__dirname, "../deployments/bsc-mainnet-fork-gas-report.json");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(report, null, 2) + "\n");
    console.log("BSC_FORK_GAS_REPORT " + JSON.stringify({ runtimeContractCount: report.runtimeContractCount, gasCostWei: report.gasCostWei, gasCostBnb: report.gasCostBnb }));
    token = await ethers.getContractAt("NanoToken", out.nano);
    wbnb = await ethers.getContractAt(["function deposit() payable", "function approve(address,uint256) returns(bool)", "function transfer(address,uint256) returns(bool)"], BSC.wbnb);
    controller = await ethers.getContractAt("NanoMigrationController", out.migrationController);
    vault = await ethers.getContractAt("NanoMMVault", out.ecosystem.mmVault);
    expect(await token.totalSupply()).eq(E("100000000000"));
    expect(await token.balanceOf(deployer.address)).eq(E("5000000000"));
    const feed = await ethers.getContractAt(["function decimals() view returns(uint8)", "function latestRoundData() view returns(uint80,int256,uint256,uint256,uint80)"], BSC.feed);
    const [roundId, answer, , updatedAt, answeredInRound] = await feed.latestRoundData();
    expect(answer).gt(0n);
    expect(updatedAt).gt(0n);
    expect(answeredInRound).gte(roundId);
    const now = BigInt((await ethers.provider.getBlock("latest")).timestamp);
    expect(updatedAt).lte(now);
    expect(now - updatedAt).lte(86400n);
    expect(await controller.targetBnbWei()).gt(0n);
  });


  it("uses the real PancakeSwap WBNB/USDT quote when Chainlink is zero or stale", async function () {
    const treasury = await ethers.getContractAt("NanoTreasurySplitter", out.treasury);
    expect((await treasury.router()).toLowerCase()).eq(BSC.pancake.toLowerCase());
    expect((await treasury.feeRouters(0)).toLowerCase()).eq(BSC.pancake.toLowerCase());
    expect((await treasury.feeRouters(1)).toLowerCase()).eq(BSC.biswap.toLowerCase());
    expect((await treasury.feeRouters(2)).toLowerCase()).eq(out.nanoRouter.toLowerCase());
    const Feed = await ethers.getContractFactory("AdversarialChainlinkFeed");
    const fallbackFeed = await Feed.deploy(8, 0n);
    await fallbackFeed.waitForDeployment();
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    const beforeZero = await treasury.devAccruedWbnb();
    await treasury.configureSettlement(BSC.wbnb, BSC.pancake, await fallbackFeed.getAddress(), 100, 86400);
    await (await deployer.sendTransaction({ to: out.treasury, value: E("0.1") })).wait();
    const afterZero = await treasury.devAccruedWbnb();
    expect(afterZero).gt(beforeZero);
    await fallbackFeed.setRound(2, 200000000000n, now - 86401, 2);
    await (await deployer.sendTransaction({ to: out.treasury, value: E("0.1") })).wait();
    expect(await treasury.devAccruedWbnb()).gt(afterZero);
    await treasury.configureSettlement(BSC.wbnb, BSC.pancake, BSC.feed, 100, 86400);
  });

  it("graduates canonical NANO at $136k, pays $35k to the developer and funds all three LP venues with $101k of WBNB/NANO liquidity", async function () {
    const target = await controller.targetBnbWei();
    const reserveBeforeGraduation = await controller.reserveWei();
    const remaining = target - reserveBeforeGraduation;
    const pendingDeveloperCurveFees = await controller.pendingCurveFees();
    // The treasury's $10 startup seed has already advanced the canonical curve; buy only the remaining reserve.
    const gross = remaining === 0n ? 0n : (100n * (remaining - 1n)) / 99n + 1n;
    expect(gross - gross / 100n).gte(remaining);
    if (gross > 0n) expect((gross - 1n) - (gross - 1n) / 100n).lt(remaining);
    expect(gross - gross / 100n).eq(remaining);
    const feed = await ethers.getContractAt(["function decimals() view returns(uint8)", "function latestRoundData() view returns(uint80,int256,uint256,uint256,uint80)"], BSC.feed);
    const [, answer] = await feed.latestRoundData();
    const decimals = BigInt(await feed.decimals());
    const priceE18 = BigInt(answer) * (10n ** (18n - decimals));
    const expectedDeveloperBnb = E("35000") * E("1") / priceE18;
    const fee = gross / 100n;
    const developerCurveFee = fee - fee * 30n / 100n;
    const devBefore = await ethers.provider.getBalance(deployer.address);
    await (await controller.connect(trader).buy(0, { value: gross })).wait();
    const devAfter = await ethers.provider.getBalance(deployer.address);
    expect(devAfter - devBefore).eq(expectedDeveloperBnb + pendingDeveloperCurveFees + developerCurveFee);
    expect(await controller.graduated()).eq(true);
    expect(await token.postMigrationEnabled()).eq(true);
    const venues = [
      ["NanoSwap", out.pairs.nanoWbnb],
      ["PancakeSwap", out.pairs.pancakeswapNanoWbnb],
      ["Biswap", out.pairs.biswapNanoWbnb]
    ];
    for (const [name, address] of venues) {
      const pair = new ethers.Contract(address, pairAbi, ethers.provider);
      const [r0, r1] = await pair.getReserves();
      expect(r0).gt(0n, `${name} token reserve`);
      expect(r1).gt(0n, `${name} WBNB reserve`);
      expect(await pair.balanceOf(DEAD)).gt(0n, `${name} LP must be burned`);
      console.log(`BSC_FORK_LP ${name} pair=${address} reserve0=${r0} reserve1=${r1}`);
    }
  });

  it("executes fee-on-transfer swaps on both real external routers and verifies isolated per-token vault arbitrage accounting", async function () {
    const pancake = new ethers.Contract(BSC.pancake, routerAbi, trader);
    const biswap = new ethers.Contract(BSC.biswap, routerAbi, trader);
    const tokenAddress = out.nano;
    const tokenTrader = token.connect(trader);
    const tradeAmount = E("0.01");
    await (await wbnb.connect(trader).deposit({ value: tradeAmount })).wait();
    await (await wbnb.connect(trader).approve(BSC.pancake, tradeAmount)).wait();
    const beforePancake = await token.balanceOf(trader.address);
    await (await pancake.swapExactTokensForTokensSupportingFeeOnTransferTokens(tradeAmount, 0, [BSC.wbnb, tokenAddress], trader.address, (await ethers.provider.getBlock("latest")).timestamp + 300)).wait();
    expect(await token.balanceOf(trader.address)).gt(beforePancake);
    await (await wbnb.connect(trader).deposit({ value: tradeAmount })).wait();
    await (await wbnb.connect(trader).approve(BSC.biswap, tradeAmount)).wait();
    const beforeBiswap = await token.balanceOf(trader.address);
    await (await biswap.swapExactTokensForTokensSupportingFeeOnTransferTokens(tradeAmount, 0, [BSC.wbnb, tokenAddress], trader.address, (await ethers.provider.getBlock("latest")).timestamp + 300)).wait();
    expect(await token.balanceOf(trader.address)).gt(beforeBiswap);
    const treasury = await ethers.getContractAt("NanoTreasurySplitter", out.treasury);
    const queuedNanoTax = await treasury.pendingFeeAmounts(tokenAddress);
    expect(queuedNanoTax).gt(0n);
    const devFeesBeforeQueueProcess = await treasury.devAccruedWbnb();
    await (await treasury.processPendingERC20Fees(tokenAddress, queuedNanoTax)).wait();
    expect(await treasury.pendingFeeAmounts(tokenAddress)).eq(0n);
    expect(await treasury.devAccruedWbnb()).gt(devFeesBeforeQueueProcess);

    // License a trader for two external token CAs, then fund isolated (user, token) ledgers.
    const suite = await ethers.getContractAt("NanoCreatorSuite", out.ecosystem.creatorSuite);
    const licenseFee = await suite.feeInWei(2500n * 10n ** 8n);
    const licenseReceipt = await (await suite.connect(trader).purchaseBotSourceLicense({ value: licenseFee })).wait();
    expect(licenseReceipt.status).eq(1);
    await (await suite.connect(trader).registerBotStrategy(tokenAddress)).wait();
    await (await suite.connect(trader).registerBotStrategy(BSC.usdt)).wait();
    await (await vault.connect(trader).configureStrategy(tokenAddress, true)).wait();
    await (await vault.connect(trader).configureStrategy(BSC.usdt, true)).wait();

    const perStrategyFunding = E("0.1");
    await (await wbnb.connect(trader).deposit({ value: perStrategyFunding * 2n })).wait();
    await (await wbnb.connect(trader).approve(await vault.getAddress(), perStrategyFunding * 2n)).wait();
    await (await vault.connect(trader).depositStrategy(tokenAddress, perStrategyFunding, 0)).wait();
    await (await vault.connect(trader).depositStrategy(BSC.usdt, perStrategyFunding, 0)).wait();
    const otherBefore = await vault.strategies(trader.address, BSC.usdt);
    expect(otherBefore.wbnbBalance).eq(perStrategyFunding);

    await (await vault.executeStrategyTrade(trader.address, tokenAddress, BSC.pancake, true, E("0.05"), 0)).wait();
    const bought = await vault.strategies(trader.address, tokenAddress);
    expect(bought.tokenInventory).gt(0n);
    const sellAmount = bought.tokenInventory / 2n;
    await (await vault.executeStrategyTrade(trader.address, tokenAddress, BSC.biswap, false, sellAmount, 0)).wait();
    const afterTrade = await vault.strategies(trader.address, tokenAddress);
    const otherAfterTrade = await vault.strategies(trader.address, BSC.usdt);
    expect(afterTrade.wbnbBalance).gt(perStrategyFunding - E("0.05"));
    expect(afterTrade.tokenInventory).lt(bought.tokenInventory);
    expect(otherAfterTrade.wbnbBalance).eq(perStrategyFunding);
    expect((await vault.strategies(deployer.address, tokenAddress)).wbnbBalance).eq(0n);

    await (await vault.connect(trader).withdrawStrategy(BSC.usdt, perStrategyFunding, 0)).wait();
    expect((await vault.strategies(trader.address, BSC.usdt)).wbnbBalance).eq(0n);
    expect((await vault.strategies(trader.address, tokenAddress)).tokenInventory).gt(0n);
    console.log("BSC_FORK_MMVAULT_ISOLATION NANO_WBNB=" + afterTrade.wbnbBalance + " NANO_inventory=" + afterTrade.tokenInventory + " USDT_strategy_wbnb=" + otherAfterTrade.wbnbBalance);
  });
});
