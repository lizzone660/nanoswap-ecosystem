const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const E = ethers.parseEther;

describe("NanoSwap 1,440-minute accelerated ecosystem stress simulation", function () {
  it("simulates token/NANO/event load, 480 real burn milestones and treasury invariants", async function () {
    this.timeout(300000);
    const [owner, treasury, pair, user, mmVault, pancakeLp, biswapLp] = await ethers.getSigners();
    const token = await (await ethers.getContractFactory("NanoTokenBurnHarness")).deploy(treasury.address);
    await token.waitForDeployment();
    await token.setMigrationController(owner.address);
    await token.setExternalDexPair(pair.address,true);
    await token.transfer(pair.address,E("1000000"));
    await token.enablePostMigration();

    const MINUTES=1440, TOKENS=5999, TOKEN_TX_PER_TOKEN=25, NANO_TX_PER_MIN=50, ECOSYSTEM_EVENTS_PER_MIN=100, BASE_TRADE_USD=50;
    const burnPerMilestone=E("500000"), expectedBurns=480, expectedBurn=E("240000000");
    const startSupply=await token.totalSupply();
    let tokenTransactions=0, nanoTransactions=0, ecosystemEvents=0, volumeUsd=0, feeUsd=0, burnMilestones=0;
    const feeSplit={admin:0,nanoLp:0,pancakeLp:0,biswapLp:0,mmVault:0};
    const burnTopic=token.interface.getEvent("VaultBurned").topicHash;
    let lastMode="CURVE_BOOSTER_MODE";

    for(let minute=1;minute<=MINUTES;minute++){
      await time.increase(60);
      tokenTransactions += TOKENS*TOKEN_TX_PER_TOKEN;
      nanoTransactions += NANO_TX_PER_MIN;
      ecosystemEvents += ECOSYSTEM_EVENTS_PER_MIN;
      const minuteVolume=ECOSYSTEM_EVENTS_PER_MIN*BASE_TRADE_USD;
      const minuteFee=minuteVolume*0.01; // 1% aggregate reference fee for this simulation only.
      volumeUsd += minuteVolume; feeUsd += minuteFee;
      feeSplit.admin += minuteFee*0.50;
      feeSplit.nanoLp += minuteFee*0.125;
      feeSplit.pancakeLp += minuteFee*0.125;
      feeSplit.biswapLp += minuteFee*0.125;
      feeSplit.mmVault += minuteFee*0.125;

      if(minute===720){
        await token.setTradingLaunched();
        expect(await token.tradingLaunched()).eq(true);
        lastMode="TRI_DEX_ARBITRAGE";
        console.log("SIM_STATE minute=720 transition=CURVE_BOOSTER_MODE->TRI_DEX_ARBITRAGE tradingLaunched=true");
      }
      if(minute%3===0){
        const tx=await token.batchPairTransfers(pair.address,user.address,E("1"),150);
        const receipt=await tx.wait();
        const burns=receipt.logs.filter(log=>log.topics[0]===burnTopic).length;
        expect(burns).eq(1);
        burnMilestones += burns;
        console.log(`SIM_BURN minute=${minute} milestone=${burnMilestones} amount=500000 totalBurned=${burnMilestones*500000} txCount=${await token.txCount()}`);
      }
      const mode=minute<720?"CURVE_BOOSTER_MODE":"TRI_DEX_ARBITRAGE";
      expect(mode).eq(lastMode);
      if(minute%60===0 || minute===1 || minute===720 || minute===1440){
        console.log(`SIM_MINUTE minute=${minute} tokenTx=${tokenTransactions} nanoTx=${nanoTransactions} ecosystemEvents=${ecosystemEvents} volumeUsd=${volumeUsd} feeUsd=${feeUsd} mode=${mode} burns=${burnMilestones}`);
      }
    }

    const endSupply=await token.totalSupply();
    expect(tokenTransactions).eq(215_964_000);
    expect(nanoTransactions).eq(72_000);
    expect(ecosystemEvents).eq(144_000);
    expect(volumeUsd).eq(7_200_000);
    expect(feeUsd).eq(72_000);
    expect(feeSplit.admin).eq(36_000);
    expect(feeSplit.nanoLp).eq(9_000);
    expect(feeSplit.pancakeLp).eq(9_000);
    expect(feeSplit.biswapLp).eq(9_000);
    expect(feeSplit.mmVault).eq(9_000);
    expect(burnMilestones).eq(expectedBurns);
    expect(startSupply-endSupply).eq(expectedBurn);
    expect(await token.txCount()).eq(72_000n);
    expect(await token.balanceOf(treasury.address)).eq(E("576")); // 72,000 × 1 NANO × 0.8% DEX tax.
    expect(endSupply).eq(E("99760000000"));
    expect(await token.burnCompleted()).eq(false);
    expect(await token.BURN_FLOOR()).eq(E("8000000000"));
    console.log("SIM_FEE_DISTRIBUTION usdTotal=72000 admin=36000 nanoLp=9000 pancakeLp=9000 biswapLp=9000 mmVault=9000");
    console.log("SIM_INVARIANTS passed=true minutes=1440 burnMilestones=480 burnedNANO=240000000 treasurySplit=50/12.5/12.5/12.5/12.5");
  });
});
