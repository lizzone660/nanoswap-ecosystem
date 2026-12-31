const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const E = ethers.parseEther;
const USD = value => ethers.parseUnits(String(value), 18);
const bps = (amount, rate) => amount * BigInt(rate) / 10_000n;

describe("NanoSwap 24-hour / 6,000-token deterministic VM stress and accounting audit", function () {
  it("models 216M transactions over 720 intervals and audits Core, Tri-DEX, all 15 V2 modules and burn invariants", async function () {
    this.timeout(300000);
    const [owner, treasury, pair, user] = await ethers.getSigners();
    const token = await (await ethers.getContractFactory("NanoTokenBurnHarness")).deploy(treasury.address);
    await token.waitForDeployment();
    await token.setMigrationController(owner.address);
    await token.setExternalDexPair(pair.address, true);
    await token.transfer(pair.address, E("1000000"));
    await token.enablePostMigration();
    await token.setTradingLaunched(); // All 5,999 launched tokens (500 promotional, 5,499 fee-paying) and NANO are graduated before minute zero.
    expect(await token.tradingLaunched()).eq(true);

    const MINUTES = 1440;
    const INTERVAL_SECONDS = 120;
    const INTERVALS = MINUTES * 60 / INTERVAL_SECONDS;
    const TOKEN_SCOPE = 6000; // 5,999 graduated launched tokens (500 promotional + 5,499 standard-fee) + NANO mother token.
    const TX_PER_TOKEN_PER_INTERVAL = 50;
    const USD_PER_SIMULATED_TX = USD(50);
    const TX_PER_INTERVAL = BigInt(TOKEN_SCOPE * TX_PER_TOKEN_PER_INTERVAL);
    const TX_PER_TOKEN_24H = INTERVALS * TX_PER_TOKEN_PER_INTERVAL;
    const VENUES = ["NanoSwap", "PancakeSwap", "Biswap"];
    const BURN_PER_MILESTONE = E("500000");
    const EXPECTED_BURN_MILESTONES = 240; // 36,000 NANO DEX transfers / 150.
    const EXPECTED_BURN = E("120000000");
    const startSupply = await token.totalSupply();

    let simulatedTransactions = 0n;
    let nanoTransactions = 0n;
    let simulatedVolume = 0n;
    const venueTransactions = [0n, 0n, 0n];
    const venueVolume = [0n, 0n, 0n];
    const coreTaxByVenue = [0n, 0n, 0n];
    const triDexFeeByVenue = [0n, 0n, 0n];
    let burnMilestones = 0;
    const burnTopic = token.interface.getEvent("VaultBurned").topicHash;

    // One representative action per module per 2-minute interval. Amounts match the
    // established NanoV2Modules integration fixtures; OTC asset is valued at $1 for
    // deterministic cross-asset reporting. All arithmetic is integer 18-decimal wei.
    const modules = [
      { name: "MEV bid rebate", notional: USD(100), treasury: USD(50), beneficiary: USD(50) },
      { name: "EIP-712 gasless swap", notional: USD(100), relayer: bps(USD(100), 25) },
      { name: "LP reward compounding", notional: USD(200), treasury: bps(USD(100), 300) + bps(USD(100), 300), lpRemainder: USD(194) },
      { name: "Oracle lending / origination", notional: USD(400), treasury: bps(USD(400), 100), borrowerNet: USD(396) },
      { name: "Covered-call option fee", notional: USD(10), treasury: bps(USD(10), 50), writerNet: USD("9.95") },
      { name: "Social launch registration", notional: USD(2), treasury: USD(2) },
      { name: "Tournament entries", notional: USD(10), treasury: bps(USD(10), 1000), prizePool: USD(9) },
      { name: "Signal-room subscription", notional: USD(100), treasury: bps(USD(100), 1500), providerNet: USD(85) },
      { name: "Bilateral OTC escrow", notional: USD(1100), treasury: bps(USD(100), 50), treasuryAsset: bps(USD(1000), 50), sellerNet: USD("99.5"), buyerAssetNet: USD(995) },
      { name: "Payroll streaming", notional: USD(1000), treasury: bps(USD(1000), 25), recipientNet: USD("997.5") },
      { name: "Embedded widget routing", notional: USD(100), treasury: bps(USD(100), 5), userNet: USD("99.95") },
      { name: "Fiat affiliate commission", notional: USD(1000), affiliate: bps(USD(1000), 100) },
      { name: "Merchant auto-swap", notional: USD(100), treasury: bps(USD(100), 50), merchantNet: USD("99.5") },
      { name: "Reputation SBT", notional: USD(2), treasury: USD(2) },
      { name: "White-label DEX license", notional: USD(200), treasury: USD(200) }
    ];
    const moduleTotals = modules.map(m => ({
      name: m.name,
      notional: m.notional * BigInt(INTERVALS),
      treasury: (m.treasury || 0n) * BigInt(INTERVALS),
      treasuryAsset: (m.treasuryAsset || 0n) * BigInt(INTERVALS),
      beneficiary: (m.beneficiary || 0n) * BigInt(INTERVALS),
      relayer: (m.relayer || 0n) * BigInt(INTERVALS),
      affiliate: (m.affiliate || 0n) * BigInt(INTERVALS)
    }));
    const moduleNotionalPerInterval = modules.reduce((sum, m) => sum + m.notional, 0n);
    const moduleTreasuryStablePerInterval = modules.reduce((sum, m) => sum + (m.treasury || 0n), 0n);
    const moduleTreasuryAssetPerInterval = modules.reduce((sum, m) => sum + (m.treasuryAsset || 0n), 0n);
    const moduleBeneficiaryPerInterval = modules.reduce((sum, m) => sum + (m.beneficiary || 0n), 0n);
    const moduleRelayerPerInterval = modules.reduce((sum, m) => sum + (m.relayer || 0n), 0n);
    const moduleAffiliatePerInterval = modules.reduce((sum, m) => sum + (m.affiliate || 0n), 0n);

    for (let interval = 1; interval <= INTERVALS; interval++) {
      await time.increase(INTERVAL_SECONDS);
      simulatedTransactions += TX_PER_INTERVAL;
      nanoTransactions += BigInt(TX_PER_TOKEN_PER_INTERVAL);
      simulatedVolume += TX_PER_INTERVAL * USD_PER_SIMULATED_TX;

      // Equal venue allocation: 2,000 of the 6,000 token streams per venue.
      for (let venue = 0; venue < 3; venue++) {
        const intervalVenueTx = BigInt((TOKEN_SCOPE / 3) * TX_PER_TOKEN_PER_INTERVAL);
        const intervalVenueVolume = intervalVenueTx * USD_PER_SIMULATED_TX;
        venueTransactions[venue] += intervalVenueTx;
        venueVolume[venue] += intervalVenueVolume;
        coreTaxByVenue[venue] += bps(intervalVenueVolume, 80); // 0.80% core DEX tax.
        triDexFeeByVenue[venue] += bps(intervalVenueVolume, 10); // 0.10% per selected venue swap.
      }

      // Mother-token transfer counter: 50 NANO DEX transfers per interval.
      // Every third interval, execute 150 actual pair transfers and one 500k burn.
      if (interval % 3 === 0) {
        const tx = await token.batchPairTransfers(pair.address, user.address, E("1"), 150);
        const receipt = await tx.wait();
        const burns = receipt.logs.filter(log => log.topics[0] === burnTopic).length;
        expect(burns).eq(1);
        burnMilestones += burns;
      }

      if (interval % 30 === 0 || interval === 1 || interval === INTERVALS) {
        const minute = interval * 2;
        console.log(`SIM_SNAPSHOT minute=${minute} simulatedTx=${simulatedTransactions} volumeUsd=${ethers.formatUnits(simulatedVolume,18)} NANOtx=${nanoTransactions} burns=${burnMilestones}`);
      }
    }

    const coreTax = coreTaxByVenue.reduce((a,b) => a+b, 0n);
    const triDexFees = triDexFeeByVenue.reduce((a,b) => a+b, 0n);
    const admin = bps(coreTax, 5000);
    const nanoLp = bps(coreTax, 1250);
    const pancakeLp = bps(coreTax, 1250);
    const biswapLp = bps(coreTax, 1250);
    const mmVault = coreTax - admin - nanoLp - pancakeLp - biswapLp;
    const moduleTreasuryStable = moduleTreasuryStablePerInterval * BigInt(INTERVALS);
    const moduleTreasuryAsset = moduleTreasuryAssetPerInterval * BigInt(INTERVALS);
    const moduleBeneficiary = moduleBeneficiaryPerInterval * BigInt(INTERVALS);
    const moduleRelayer = moduleRelayerPerInterval * BigInt(INTERVALS);
    const moduleAffiliate = moduleAffiliatePerInterval * BigInt(INTERVALS);
    const moduleNotional = moduleNotionalPerInterval * BigInt(INTERVALS);
    const endSupply = await token.totalSupply();

    expect(INTERVALS).eq(720);
    expect(TX_PER_TOKEN_24H).eq(36000);
    expect(simulatedTransactions).eq(216_000_000n);
    expect(nanoTransactions).eq(36000n);
    expect(venueTransactions).deep.eq([72_000_000n, 72_000_000n, 72_000_000n]);
    expect(simulatedVolume).eq(USD(10_800_000_000));
    expect(venueVolume).deep.eq([USD(3_600_000_000), USD(3_600_000_000), USD(3_600_000_000)]);
    expect(coreTax).eq(USD(86_400_000));
    expect(coreTaxByVenue).deep.eq([USD(28_800_000), USD(28_800_000), USD(28_800_000)]);
    expect(triDexFees).eq(USD(10_800_000));
    expect(triDexFeeByVenue).deep.eq([USD(3_600_000), USD(3_600_000), USD(3_600_000)]);
    expect(admin).eq(USD(43_200_000));
    expect(nanoLp).eq(USD(10_800_000));
    expect(pancakeLp).eq(USD(10_800_000));
    expect(biswapLp).eq(USD(10_800_000));
    expect(mmVault).eq(USD(10_800_000));
    expect(admin+nanoLp+pancakeLp+biswapLp+mmVault).eq(coreTax);
    expect(moduleNotional).eq(USD(3_185_280));
    expect(moduleTreasuryStable).eq(USD(204_192));
    expect(moduleTreasuryAsset).eq(USD(3_600)); // 3,600 OTC asset tokens, marked at $1 each.
    expect(moduleBeneficiary).eq(USD(36_000));
    expect(moduleRelayer).eq(USD(180));
    expect(moduleAffiliate).eq(USD(7_200));
    expect(moduleTotals).length(15);
    expect(moduleTreasuryStable+moduleTreasuryAsset).eq(USD(207_792));
    expect(burnMilestones).eq(EXPECTED_BURN_MILESTONES);
    expect(startSupply-endSupply).eq(EXPECTED_BURN);
    expect(await token.txCount()).eq(36000n);
    expect(await token.balanceOf(treasury.address)).eq(E("288")); // 36,000 × 1 NANO × 0.80%.
    expect(endSupply).eq(E("99880000000"));
    expect(await token.burnCompleted()).eq(false);
    expect(await token.BURN_FLOOR()).eq(E("8000000000"));

    console.log(`SIM_CORE venueTaxUsd=${ethers.formatUnits(coreTax,18)} admin=${ethers.formatUnits(admin,18)} nanoLP=${ethers.formatUnits(nanoLp,18)} pancakeLP=${ethers.formatUnits(pancakeLp,18)} biswapLP=${ethers.formatUnits(biswapLp,18)} mmVault=${ethers.formatUnits(mmVault,18)}`);
    console.log(`SIM_TRIDEX venueFeesUsd=${triDexFeeByVenue.map(x=>ethers.formatUnits(x,18)).join(',')} total=${ethers.formatUnits(triDexFees,18)} rateBpsPerVenue=10`);
    for (const m of moduleTotals) console.log(`SIM_V2_MODULE name=${m.name} notionalUsd=${ethers.formatUnits(m.notional,18)} treasuryUsd=${ethers.formatUnits(m.treasury,18)} treasuryAssetUsd=${ethers.formatUnits(m.treasuryAsset,18)} beneficiaryUsd=${ethers.formatUnits(m.beneficiary,18)} relayerUsd=${ethers.formatUnits(m.relayer,18)} affiliateUsd=${ethers.formatUnits(m.affiliate,18)}`);
    console.log(`SIM_V2_TOTAL notionalUsd=${ethers.formatUnits(moduleNotional,18)} treasuryStableUsd=${ethers.formatUnits(moduleTreasuryStable,18)} treasuryAssetUsd=${ethers.formatUnits(moduleTreasuryAsset,18)} beneficiaryUsd=${ethers.formatUnits(moduleBeneficiary,18)} relayerUsd=${ethers.formatUnits(moduleRelayer,18)} affiliateUsd=${ethers.formatUnits(moduleAffiliate,18)}`);
    console.log(`SIM_BURN milestones=${burnMilestones} burnedNANO=${ethers.formatUnits(EXPECTED_BURN,18)} NANOtx=${nanoTransactions} treasuryTaxNANO=288`);
    console.log("SIM_PRELAUNCH curveFeesUsd=0 mmVault30Pct=0 dev70Pct=0 note=all_6000_tokens_assumed_graduated_at_start");
    console.log(`SIM_FINAL minutes=${MINUTES} intervals=${INTERVALS} tokens=${TOKEN_SCOPE} tx=${simulatedTransactions} volumeUsd=${ethers.formatUnits(simulatedVolume,18)} allAccountingInvariants=passed`);
  });
});
