// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface INanoTreasuryWBNB { function deposit() external payable; function withdraw(uint256) external; }
interface INanoTreasurySeedCurve { function graduated() external view returns (bool); function targetBnbWei() external view returns (uint256); function reserveWei() external view returns (uint256); function FEE_BPS() external view returns (uint256); function quoteBuy(uint256 bnbAmount) external view returns (uint256); function buyFor(address recipient,uint256 minNanoOut) external payable returns (uint256); }
interface INanoTreasuryOracle {
    function latestRoundData() external view returns (uint80,int256,uint256,uint256,uint80);
    function decimals() external view returns (uint8);
}
interface INanoTreasuryRouter {
    function getAmountsOut(uint256 amountIn,address[] calldata path) external view returns (uint256[] memory);
    function swapExactTokensForTokens(uint256 amountIn,uint256 amountOutMin,address[] calldata path,address to,uint256 deadline) external returns (uint256);
}
interface INanoTreasuryFeePair { function factory() external view returns(address); function token0() external view returns(address); function token1() external view returns(address); }
interface INanoTreasuryFeeFactory { function getPair(address,address) external view returns(address); }

contract NanoTreasurySplitter is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 public constant DEV_THRESHOLD_USD_E8 = 10_000 * 1e8;
    uint256 public constant ECOSYSTEM_THRESHOLD_USD_E8 = 250 * 1e8;
    uint256 public constant MAX_ORACLE_AGE = 1 days;
    uint256 public constant AUTO_SEED_BATCH_USD_E8 = 2 * 1e8;
    uint256 public constant AUTO_SEED_CAP_USD_E8 = 10 * 1e8;
    uint256 public constant AUTO_SEED_BPS = 8_000;

    address public adminProfitWallet;
    address public immutable nanoToken;
    address public immutable usdt;
    address public wbnb;
    address public router;
    address public bnbUsdFeed;
    uint16 public slippageBps = 100;
    uint256 public maxOracleAge = MAX_ORACLE_AGE;

    address public nanoMMVault;
    address public liquidityBuybackReserve;
    address public asiaRebateHub;
    address public keeperGasReserve;
    address public migrationController;
    uint256 public autoSeedAccumulatorWbnb;
    uint256 public autoSeedUsdE8;
    bool private unwrappingSeedBnb;
    bool private processingNativeFee;

    uint256 public devAccruedWbnb;
    uint256 public ecosystemAccruedWbnb;
    uint256 public devAccruedUsdE8;
    uint256 public ecosystemAccruedUsdE8;
    mapping(address => uint256) public pendingFeeAmounts;
    mapping(address => bool) public feeSources;
    mapping(address => bool) public feeSourceFactories;
    address[] public feeRouters;

    event LedgerCredited(address indexed source,address indexed asset,uint256 amount,uint256 wbnbReceived,uint256 devShare,uint256 ecosystemShare);
    event DevPaid(address indexed recipient,uint256 wbnbAmount,uint256 usdE8,bool automatic);
    event EcosystemSwept(uint256 totalWbnb,uint256[4] allocations);
    event SettlementConfig(address indexed wbnb,address indexed router,address indexed feed,uint16 slippageBps);
    event BucketsConfigured(address mmVault,address liquidityReserve,address asiaHub,address keeperReserve);
    event FeeAssetQueued(address indexed asset,uint256 amount,uint256 pendingTotal);
    event FeeAssetProcessed(address indexed asset,uint256 amount,uint256 wbnbReceived,address indexed caller);
    event FeeRoutersConfigured(address[] routers);
    event FeeSourceSet(address indexed source,bool allowed);
    event FeeSourceFactorySet(address indexed factory,bool allowed);
    event MigrationControllerConfigured(address indexed controller);
    event AutoSeedFeeAllocated(uint256 feeWbnb,uint256 seedWbnb,uint256 keeperWbnb,uint256 standardWbnb,uint256 accumulatedWbnb);
    event AutoSeedExecuted(address indexed recipient,uint256 bnbAmount,uint256 cumulativeUsdE8,uint256 nanoOut);
    event AutoSeedRemainderStandardized(uint256 wbnbAmount);

    constructor(address admin,address nano,address stable) Ownable(msg.sender) {
        require(admin != address(0) && nano != address(0) && stable != address(0),"ARGS");
        adminProfitWallet = admin;
        nanoToken = nano;
        usdt = stable;
    }

    function configureSettlement(address wrapped,address dexRouter,address priceFeed,uint16 slippage,uint256 oracleAge) external onlyOwner {
        require(wrapped.code.length > 0 && dexRouter.code.length > 0 && priceFeed.code.length > 0,"CONFIG");
        require(slippage <= 1_000 && oracleAge > 0 && oracleAge <= 7 days,"PARAMS");
        wbnb = wrapped; router = dexRouter; bnbUsdFeed = priceFeed;
        slippageBps = slippage; maxOracleAge = oracleAge;
        emit SettlementConfig(wrapped,dexRouter,priceFeed,slippage);
    }

    function configureFeeRouters(address[] calldata routers_) external onlyOwner {
        require(routers_.length > 0 && routers_.length <= 3,"ROUTERS");
        require(routers_[0] == router,"PRIMARY_ROUTER");
        delete feeRouters;
        for (uint256 i; i < routers_.length; ++i) {
            require(routers_[i] != address(0) && routers_[i].code.length > 0,"ROUTER");
            for (uint256 j; j < i; ++j) require(routers_[i] != routers_[j],"DUPLICATE_ROUTER");
            feeRouters.push(routers_[i]);
        }
        emit FeeRoutersConfigured(routers_);
    }

    function setFeeSource(address source,bool allowed) external onlyOwner {
        require(source != address(0) && (!allowed || source.code.length > 0),"FEE_SOURCE");
        feeSources[source] = allowed;
        emit FeeSourceSet(source,allowed);
    }

    function setFeeSourceFactory(address factory,bool allowed) external onlyOwner {
        require(factory != address(0) && (!allowed || factory.code.length > 0),"FEE_FACTORY");
        feeSourceFactories[factory] = allowed;
        emit FeeSourceFactorySet(factory,allowed);
    }

    function _isTrustedFeeSource(address source) private view returns(bool) {
        if (feeSources[source]) return true;
        try INanoTreasuryFeePair(source).factory() returns(address factory) {
            if (!feeSourceFactories[factory]) return false;
            try INanoTreasuryFeePair(source).token0() returns(address token0) {
                try INanoTreasuryFeePair(source).token1() returns(address token1) {
                    try INanoTreasuryFeeFactory(factory).getPair(token0,token1) returns(address registeredPair) {
                        return registeredPair == source;
                    } catch { return false; }
                } catch { return false; }
            } catch { return false; }
        } catch { return false; }
    }

    function configureBuckets(address mm,address liquidity,address asia,address keeper) external onlyOwner {
        require(mm != address(0) && liquidity != address(0) && asia != address(0) && keeper != address(0),"BUCKET");
        require(mm != liquidity && mm != asia && mm != keeper && liquidity != asia && liquidity != keeper && asia != keeper,"DUPLICATE");
        nanoMMVault=mm; liquidityBuybackReserve=liquidity; asiaRebateHub=asia; keeperGasReserve=keeper;
        emit BucketsConfigured(mm,liquidity,asia,keeper);
    }

    function setMigrationController(address controller) external onlyOwner {
        require(controller.code.length > 0,"MIGRATION_CONTROLLER");
        migrationController = controller;
        emit MigrationControllerConfigured(controller);
    }

    function setAdminProfitWallet(address wallet) external onlyOwner {
        require(wallet != address(0),"WALLET"); adminProfitWallet=wallet;
    }

    function creditERC20Fee(address asset,uint256 amount) external nonReentrant {
        require(!processingNativeFee,"NATIVE_FEE_REENTRANCY");
        require(msg.sender == asset && asset.code.length > 0 && amount > 0,"TOKEN_ONLY");
        require(asset != wbnb,"USE_WBNB_CREDIT");
        uint256 beforeWbnb = IERC20(wbnb).balanceOf(address(this));
        _swapIntoWbnb(asset,amount);
        uint256 received = IERC20(wbnb).balanceOf(address(this))-beforeWbnb;
        _creditWbnb(msg.sender,asset,amount,received);
    }

    // Token contracts queue tax inventory during transfer hooks; no router call occurs in that context.
    function notifyERC20Fee(address asset,uint256 amount) external {
        require(msg.sender == asset && asset.code.length > 0 && asset != wbnb && amount > 0,"TOKEN_ONLY");
        uint256 nextPending = pendingFeeAmounts[asset] + amount;
        require(IERC20(asset).balanceOf(address(this)) >= nextPending,"FEE_INVENTORY");
        pendingFeeAmounts[asset] = nextPending;
        emit FeeAssetQueued(asset,amount,nextPending);
    }

    // Permissionless and callable after the originating DEX swap has completed.
    function processPendingERC20Fees(address asset,uint256 amount) external nonReentrant returns (uint256 received) {
        require(!processingNativeFee,"NATIVE_FEE_REENTRANCY");
        require(asset != address(0) && asset != wbnb && asset.code.length > 0 && amount > 0,"ASSET");
        require(amount <= pendingFeeAmounts[asset],"PENDING_AMOUNT");
        pendingFeeAmounts[asset] -= amount;
        uint256 beforeWbnb = IERC20(wbnb).balanceOf(address(this));
        _swapIntoWbnb(asset,amount);
        received = IERC20(wbnb).balanceOf(address(this))-beforeWbnb;
        _creditWbnb(asset,asset,amount,received);
        emit FeeAssetProcessed(asset,amount,received,msg.sender);
    }

    // Collect a user-approved external BEP-20 fee, swap it to WBNB, and credit the same ledgers.
    function collectExternalERC20Fee(address asset,address payer,uint256 amount,uint256 minWbnb) external nonReentrant returns (uint256 received) {
        require(!processingNativeFee,"NATIVE_FEE_REENTRANCY");
        require(asset != address(0) && asset != wbnb && asset.code.length > 0 && payer != address(0) && amount > 0 && minWbnb > 0,"EXTERNAL_FEE");
        IERC20(asset).safeTransferFrom(payer,address(this),amount);
        uint256 beforeWbnb = IERC20(wbnb).balanceOf(address(this));
        _swapIntoWbnb(asset,amount);
        received = IERC20(wbnb).balanceOf(address(this))-beforeWbnb;
        require(received >= minWbnb,"FEE_VALUE");
        _creditWbnb(msg.sender,asset,amount,received);
        emit FeeAssetProcessed(asset,amount,received,msg.sender);
    }

    function notifyFee(address asset,uint256 amount) external nonReentrant {
        require(!processingNativeFee,"NATIVE_FEE_REENTRANCY");
        require(_isTrustedFeeSource(msg.sender) && asset != address(0) && asset.code.length > 0 && amount > 0,"FEE_SOURCE");
        if (asset == wbnb) {
            require(IERC20(wbnb).balanceOf(address(this)) >= amount,"WBNB_ONLY");
            _creditWbnb(msg.sender,asset,amount,amount);
        } else {
            uint256 nextPending = pendingFeeAmounts[asset] + amount;
            require(IERC20(asset).balanceOf(address(this)) >= nextPending,"FEE_INVENTORY");
            pendingFeeAmounts[asset] = nextPending;
            emit FeeAssetQueued(asset,amount,nextPending);
        }
    }

    receive() external payable {
        if (unwrappingSeedBnb) {
            require(msg.sender == wbnb,"UNWRAP_SENDER");
            return;
        }
        require(!processingNativeFee && wbnb != address(0),"NATIVE_FEE_REENTRANCY");
        processingNativeFee = true;
        INanoTreasuryWBNB(wbnb).deposit{value:msg.value}();
        _creditWbnb(msg.sender,address(0),msg.value,msg.value);
        processingNativeFee = false;
    }

    function _swapIntoWbnb(address asset,uint256 amount) private {
        require(wbnb != address(0) && router != address(0),"NOT_CONFIGURED");
        address[] memory path = new address[](2);
        path[0] = asset;
        path[1] = wbnb;
        uint256 beforeWbnb = IERC20(wbnb).balanceOf(address(this));
        uint256 count = feeRouters.length == 0 ? 1 : feeRouters.length;
        bool swapped;
        for (uint256 i; i < count; ++i) {
            address candidate = feeRouters.length == 0 ? router : feeRouters[i];
            if (candidate == address(0) || candidate.code.length == 0) continue;
            try INanoTreasuryRouter(candidate).getAmountsOut(amount,path) returns (uint256[] memory quote) {
                if (quote.length != 2 || quote[1] == 0) continue;
                uint256 minOut = Math.mulDiv(quote[1],BPS-slippageBps,BPS);
                IERC20(asset).forceApprove(candidate,amount);
                (bool ok,) = candidate.call(abi.encodeWithSelector(
                    INanoTreasuryRouter.swapExactTokensForTokens.selector,
                    amount,minOut,path,address(this),block.timestamp
                ));
                IERC20(asset).forceApprove(candidate,0);
                if (ok) {
                    require(IERC20(wbnb).balanceOf(address(this)) > beforeWbnb,"NO_WBNB_RECEIVED");
                    swapped = true;
                    break;
                }
            } catch {}
        }
        require(swapped,"NO_FEE_ROUTE");
    }

    function _creditWbnb(address source,address asset,uint256 amount,uint256 received) private {
        require(received > 0,"ZERO_WBNB");
        (uint256 price,) = _bnbUsdE8();
        if (!_autoSeedActive()) {
            _flushAutoSeedRemainder();
            _creditStandardWbnb(source,asset,amount,received);
            return;
        }

        uint256 remainingUsd = AUTO_SEED_CAP_USD_E8 - autoSeedUsdE8;
        uint256 targetSeedWbnb = Math.mulDiv(remainingUsd,1 ether,price);
        if (targetSeedWbnb > autoSeedAccumulatorWbnb) {
            uint256 seedNeeded = targetSeedWbnb - autoSeedAccumulatorWbnb;
            uint256 startupGross = Math.mulDiv(seedNeeded,BPS,AUTO_SEED_BPS);
            if (Math.mulDiv(startupGross,AUTO_SEED_BPS,BPS) < seedNeeded) startupGross += 1;
            if (startupGross > received) startupGross = received;
            uint256 seedShare = Math.mulDiv(startupGross,AUTO_SEED_BPS,BPS);
            uint256 keeperShare = startupGross - seedShare;
            uint256 standardShare = received - startupGross;
            require(keeperGasReserve != address(0),"KEEPER_TANK_UNSET");
            if (keeperShare > 0) IERC20(wbnb).safeTransfer(keeperGasReserve,keeperShare);
            autoSeedAccumulatorWbnb += seedShare;
            _executeAutoSeedBatches(price);
            if (standardShare > 0) _creditStandardWbnb(source,asset,amount,standardShare);
            if (!_autoSeedActive()) _flushAutoSeedRemainder();
            emit AutoSeedFeeAllocated(received,seedShare,keeperShare,standardShare,autoSeedAccumulatorWbnb);
            emit LedgerCredited(source,asset,amount,received,0,0);
        } else {
            uint256 excessAccumulator = autoSeedAccumulatorWbnb - targetSeedWbnb;
            autoSeedAccumulatorWbnb = targetSeedWbnb;
            _executeAutoSeedBatches(price);
            if (!_autoSeedActive()) _flushAutoSeedRemainder();
            if (excessAccumulator > 0) _creditStandardWbnb(address(this),wbnb,excessAccumulator,excessAccumulator);
            _creditStandardWbnb(source,asset,amount,received);
            emit AutoSeedFeeAllocated(received,0,0,received,autoSeedAccumulatorWbnb);
        }
    }

    function _autoSeedActive() private view returns (bool) {
        if (migrationController == address(0) || autoSeedUsdE8 >= AUTO_SEED_CAP_USD_E8) return false;
        try INanoTreasurySeedCurve(migrationController).graduated() returns (bool done) { return !done; }
        catch { return false; }
    }

    function _executeAutoSeedBatches(uint256 priceE8) private {
        uint256 batchWbnb = Math.mulDiv(AUTO_SEED_BATCH_USD_E8,1 ether,priceE8);
        require(batchWbnb > 0,"SEED_BATCH_ZERO");
        while (autoSeedUsdE8 < AUTO_SEED_CAP_USD_E8) {
            uint256 spendWbnb = batchWbnb;
            INanoTreasurySeedCurve curve = INanoTreasurySeedCurve(migrationController);
            uint256 target = curve.targetBnbWei();
            uint256 reserve = curve.reserveWei();
            if (reserve >= target) break;
            uint256 maxGrossForGraduation = Math.mulDiv(target - reserve,BPS,BPS - curve.FEE_BPS());
            if (maxGrossForGraduation < spendWbnb) spendWbnb = maxGrossForGraduation;
            if (spendWbnb == 0 || autoSeedAccumulatorWbnb < spendWbnb) break;
            autoSeedAccumulatorWbnb -= spendWbnb;
            if (spendWbnb == batchWbnb) autoSeedUsdE8 += AUTO_SEED_BATCH_USD_E8;
            else autoSeedUsdE8 += Math.mulDiv(spendWbnb,priceE8,1 ether);
            if (autoSeedUsdE8 > AUTO_SEED_CAP_USD_E8) autoSeedUsdE8 = AUTO_SEED_CAP_USD_E8;
            unwrappingSeedBnb = true;
            INanoTreasuryWBNB(wbnb).withdraw(spendWbnb);
            unwrappingSeedBnb = false;
            uint256 fee = Math.mulDiv(spendWbnb,curve.FEE_BPS(),BPS);
            uint256 expectedNanoOut = curve.quoteBuy(spendWbnb-fee);
            uint256 minNanoOut = Math.mulDiv(expectedNanoOut,BPS-slippageBps,BPS);
            uint256 nanoOut = curve.buyFor{value:spendWbnb}(adminProfitWallet,minNanoOut);
            emit AutoSeedExecuted(adminProfitWallet,spendWbnb,autoSeedUsdE8,nanoOut);
            if (!_autoSeedActive()) break;
        }
    }

    function _flushAutoSeedRemainder() private {
        uint256 remainder = autoSeedAccumulatorWbnb;
        if (remainder == 0) return;
        autoSeedAccumulatorWbnb = 0;
        _creditStandardWbnb(address(this),wbnb,remainder,remainder);
        emit AutoSeedRemainderStandardized(remainder);
    }

    function _creditStandardWbnb(address source,address asset,uint256 amount,uint256 received) private {
        uint256 dev = received/2;
        uint256 eco = received-dev;
        devAccruedWbnb += dev;
        ecosystemAccruedWbnb += eco;
        (uint256 price,) = _bnbUsdE8();
        devAccruedUsdE8 = _valueUsdE8(devAccruedWbnb,price);
        ecosystemAccruedUsdE8 = _valueUsdE8(ecosystemAccruedWbnb,price);
        emit LedgerCredited(source,asset,amount,received,dev,eco);
        _settleThresholds();
    }

    function _bnbUsdE8() private view returns (uint256 priceE8,bool oracleUsed) {
        if (bnbUsdFeed != address(0)) {
            try INanoTreasuryOracle(bnbUsdFeed).latestRoundData() returns (uint80 roundId,int256 answer,uint256 startedAt,uint256 updatedAt,uint80 answeredInRound) {
                if (answer > 0 && updatedAt > 0 && updatedAt <= block.timestamp &&
                    block.timestamp-updatedAt <= maxOracleAge && answeredInRound >= roundId) {
                    uint8 d = INanoTreasuryOracle(bnbUsdFeed).decimals();
                    if (d <= 18) {
                        priceE8 = d == 8 ? uint256(answer) : (d < 8 ? uint256(answer)*(10**(8-d)) : uint256(answer)/(10**(d-8)));
                        if (priceE8 > 0) return (priceE8,true);
                    }
                }
            } catch {}
        }
        require(router != address(0) && wbnb != address(0),"NO_PRICE_SOURCE");
        address[] memory path = new address[](2); path[0]=wbnb; path[1]=usdt;
        uint256[] memory q = INanoTreasuryRouter(router).getAmountsOut(1 ether,path);
        require(q.length == 2 && q[1] > 0,"NO_FALLBACK_QUOTE");
        uint8 stableDecimals = IERC20Metadata(usdt).decimals();
        require(stableDecimals <= 18,"STABLE_DECIMALS");
        priceE8 = stableDecimals == 8 ? q[1] : (stableDecimals < 8 ? q[1]*(10**(8-stableDecimals)) : q[1]/(10**(stableDecimals-8)));
        require(priceE8 > 0,"ZERO_PRICE");
        return (priceE8,false);
    }

    function _valueUsdE8(uint256 amountWbnb,uint256 priceE8) private pure returns(uint256) {
        return Math.mulDiv(amountWbnb,priceE8,1 ether);
    }

    function _settleThresholds() private {
        if (devAccruedUsdE8 >= DEV_THRESHOLD_USD_E8 && devAccruedWbnb > 0) _payDev(true);
        if (ecosystemAccruedUsdE8 >= ECOSYSTEM_THRESHOLD_USD_E8 && ecosystemAccruedWbnb > 0) _sweepEcosystem();
    }

    function checkAndSweep() external nonReentrant {
        require(!processingNativeFee,"NATIVE_FEE_REENTRANCY");
        (uint256 price,) = _bnbUsdE8();
        devAccruedUsdE8 = _valueUsdE8(devAccruedWbnb,price);
        ecosystemAccruedUsdE8 = _valueUsdE8(ecosystemAccruedWbnb,price);
        if (!_autoSeedActive()) _flushAutoSeedRemainder();
        _settleThresholds();
    }

    function claimDevRevenue() external nonReentrant {
        require(!processingNativeFee,"NATIVE_FEE_REENTRANCY");
        require(msg.sender == adminProfitWallet,"ADMIN_ONLY");
        _payDev(false);
    }

    function _payDev(bool automatic) private {
        uint256 amount = devAccruedWbnb;
        uint256 usdValue = devAccruedUsdE8;
        require(amount > 0,"NO_DEV_REVENUE");
        devAccruedWbnb=0; devAccruedUsdE8=0;
        IERC20(wbnb).safeTransfer(adminProfitWallet,amount);
        emit DevPaid(adminProfitWallet,amount,usdValue,automatic);
    }

    function _sweepEcosystem() private {
        uint256 amount=ecosystemAccruedWbnb;
        require(amount > 0,"NO_ECOSYSTEM_REVENUE");
        require(nanoMMVault != address(0) && liquidityBuybackReserve != address(0) &&
            asiaRebateHub != address(0) && keeperGasReserve != address(0),"BUCKETS_NOT_CONFIGURED");
        ecosystemAccruedWbnb=0; ecosystemAccruedUsdE8=0;
        uint256 share=amount/4;
        uint256[4] memory allocations=[share,share,share,amount-share*3];
        IERC20(wbnb).safeTransfer(nanoMMVault,allocations[0]);
        IERC20(wbnb).safeTransfer(liquidityBuybackReserve,allocations[1]);
        IERC20(wbnb).safeTransfer(asiaRebateHub,allocations[2]);
        IERC20(wbnb).safeTransfer(keeperGasReserve,allocations[3]);
        emit EcosystemSwept(amount,allocations);
    }
}