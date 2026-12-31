// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";


interface INanoMarketReserveVault {
    function initializeBuckets(uint256 liquidity, uint256 stabilization, uint256 rewards) external;
    function liquidityRemaining() external view returns (uint256);
    function stabilizationRemaining() external view returns (uint256);
    function rewardsRemaining() external view returns (uint256);
    function releaseLiquidity(address recipient, uint256 amount) external;
    function creditLiquidity(uint256 amount) external;
    function releaseStabilization(address recipient, uint256 amount) external;
    function releaseRewards(address recipient) external returns (uint256);
}

/// @dev Separates the 3B market allocation from the controller's non-spendable 92B burn inventory.
contract NanoMarketReserveVault {
    using SafeERC20 for IERC20;
    IERC20 public immutable nano;
    address public immutable controller;
    uint256 public liquidityRemaining;
    uint256 public stabilizationRemaining;
    uint256 public rewardsRemaining;
    bool public initialized;
    event BucketsInitialized(uint256 liquidity, uint256 stabilization, uint256 rewards);
    event ReserveReleased(uint8 indexed bucket, address indexed recipient, uint256 amount);
    modifier onlyController() { require(msg.sender == controller, "CONTROLLER_ONLY"); _; }
    constructor(address token, address controller_) {
        require(token != address(0) && controller_ != address(0), "ARGS");
        nano = IERC20(token); controller = controller_;
    }
    function initializeBuckets(uint256 liquidity, uint256 stabilization, uint256 rewards) external onlyController {
        require(!initialized && liquidity + stabilization + rewards == 3_000_000_000 ether, "BUCKETS");
        require(nano.balanceOf(address(this)) >= liquidity + stabilization + rewards, "INVENTORY");
        initialized = true; liquidityRemaining = liquidity; stabilizationRemaining = stabilization; rewardsRemaining = rewards;
        emit BucketsInitialized(liquidity, stabilization, rewards);
    }
    function releaseLiquidity(address recipient, uint256 amount) external onlyController {
        require(initialized && recipient != address(0) && amount > 0 && amount <= liquidityRemaining, "LIQUIDITY_RESERVE");
        liquidityRemaining -= amount; nano.safeTransfer(recipient, amount); emit ReserveReleased(0, recipient, amount);
    }
    function creditLiquidity(uint256 amount) external onlyController {
        require(initialized && amount > 0 && nano.balanceOf(address(this)) >= liquidityRemaining + stabilizationRemaining + rewardsRemaining + amount, "LIQUIDITY_CREDIT");
        liquidityRemaining += amount;
    }
    function releaseStabilization(address recipient, uint256 amount) external onlyController {
        require(initialized && recipient != address(0) && amount > 0 && amount <= stabilizationRemaining, "STABILIZATION_RESERVE");
        stabilizationRemaining -= amount; nano.safeTransfer(recipient, amount); emit ReserveReleased(1, recipient, amount);
    }
    function releaseRewards(address recipient) external onlyController returns (uint256 amount) {
        require(initialized && recipient != address(0) && rewardsRemaining > 0, "REWARDS_RESERVE");
        amount = rewardsRemaining; rewardsRemaining = 0; nano.safeTransfer(recipient, amount); emit ReserveReleased(2, recipient, amount);
    }
}

interface INanoMigrationFeed {
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
    function decimals() external view returns (uint8);
}
interface INanoMigrationToken is IERC20 {
    function enablePostMigration() external;
    function setBurnPhaseActive(bool active) external;
    function burnCompleted() external view returns (bool);
}
interface INanoRewardsHub { function notifyRewardsFunded(uint256 amount) external; }
interface INanoWrappedNative is IERC20 {
    function withdraw(uint256 amount) external;
}
interface INanoMigrationRouter {
    function factory() external view returns (address);
    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory amounts);
    function swapExactTokensForTokens(uint256 amountIn, uint256 minOut, address[] calldata path, address to, uint256 deadline) external returns (uint256 amountOut);
}
interface INanoMigrationFactory { function getPair(address a, address b) external view returns (address); }
interface INanoMigrationPair {
    function token0() external view returns (address);
    function getReserves() external view returns (uint112, uint112, uint32);
}
interface INanoMigrationAdapter {
    function addLiquidityNative(address token, uint256 tokenAmount, address recipient) external payable returns (uint256 usedToken, uint256 usedWbnb, uint256 liquidity);
}

contract NanoMigrationController is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 public constant TARGET_USD = 136_000 ether;
    uint256 public constant PROJECT_MANAGEMENT_USD = 35_000 ether;
    uint256 public constant LIQUIDITY_GRADUATION_USD = 101_000 ether;
    uint256 public constant VENUE_COUNT = 3;
    uint256 public constant BURN_RESERVE = 92_000_000_000 ether;
    uint256 public constant LIQUIDITY_RESERVE = 1_500_000_000 ether;
    uint256 public constant STABILIZATION_RESERVE = 1_000_000_000 ether;
    uint256 public constant REWARD_RESERVE = 500_000_000 ether;
    uint256 public constant MARKET_RESERVE = 3_000_000_000 ether;
    uint256 public constant FEE_BPS = 100;
    uint256 public constant FEE_PAYOUT_USD = 10 ether;
    uint256 public constant TWAP_WINDOW = 1 hours;
    uint256 public constant MAX_OBSERVATION_GAP = 6 minutes;
    uint256 public constant STABILIZE_BPS = 1_500;
    uint256 public constant MAX_POOL_SELL_BPS = 100;
    uint256 public constant SLIPPAGE_BPS = 100;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    address public immutable nano;
    address public immutable developerWallet;
    address public projectManagementWallet;
    address public immutable nanoRouter;
    address public immutable wbnb;
    address public immutable priceFeed;
    address[3] public adapters;

    uint256 public virtualBnbReserve = 1 ether;
    // The curve and three graduation pools share only the dedicated 1.5B liquidity bucket.
    uint256 public virtualNanoReserve = LIQUIDITY_RESERVE;
    address public immutable marketReserveVault;
    bool public reservesInitialized;
    uint256 public reserveWei;
    uint256 public pendingCurveFees;
    address public mmVault;
    address public treasurySeedCaller;
    uint256 public totalCurveFeesToMMVault;
    uint256 public marketReserve;
    bool public graduated;
    address public rewardsHub;
    bool public rewardsVaultFunded;
    uint256 public referencePrice;
    uint256 public lastStabilizationAt;

    uint256 public twapStartAt;
    uint256 public lastObservationAt;
    uint256 public lastObservedPrice;
    uint256 public twapCumulative;
    uint256 public twapSamples;

    event Bought(address indexed buyer, uint256 bnbIn, uint256 nanoOut, uint256 fee);
    event Sold(address indexed seller, uint256 nanoIn, uint256 bnbOut, uint256 fee);
    event CurveFeePaid(uint256 bnbAmount, uint256 usdValue);
    event CurveFeeSplit(uint256 totalFee, uint256 mmVaultAmount, uint256 developerAccrued);
    event Graduated(uint256 bnbPerVenue, uint256 nanoPerVenue, uint256 nanoPriceUsdE18);
    event TwapObserved(uint256 spotPrice, uint256 twapPrice, uint256 elapsed, uint256 samples);
    event Stabilized(uint256 nanoSold, uint256 bnbReceived, uint256 twapPrice, uint256 marketReserve);
    event ProjectManagementWalletSet(address indexed wallet);
    event ProjectManagementFunded(address indexed wallet, uint256 bnbAmount, uint256 usdValue);
    event TreasurySeedCallerSet(address indexed caller);
    event RewardsHubSet(address indexed hub);
    event RewardsVaultFunded(address indexed hub, uint256 amount);

    constructor(address token, address developer, address router, address wrappedNative, address feed, address[3] memory venueAdapters) Ownable(msg.sender) {
        require(token != address(0) && developer != address(0) && router != address(0) && wrappedNative != address(0) && feed != address(0), "ARGS");
        nano = token;
        marketReserveVault = address(new NanoMarketReserveVault(token, address(this)));
        developerWallet = developer;
        projectManagementWallet = developer;
        mmVault = developer; // Safe bootstrap destination until deployAll wires the standalone vault.
        nanoRouter = router;
        wbnb = wrappedNative;
        priceFeed = feed;
        for (uint256 i; i < 3; ++i) require(venueAdapters[i] != address(0), "ADAPTER");
        adapters = venueAdapters;
    }

    /// @notice Called atomically by NanoToken after the 95B controller allocation arrives.
    function initializeReserves() external {
        require(msg.sender == nano && !reservesInitialized, "TOKEN_ONLY_OR_INITIALIZED");
        require(IERC20(nano).balanceOf(address(this)) == BURN_RESERVE + MARKET_RESERVE, "SUPPLY_ALLOCATION");
        IERC20(nano).safeTransfer(marketReserveVault, MARKET_RESERVE);
        INanoMarketReserveVault(marketReserveVault).initializeBuckets(LIQUIDITY_RESERVE, STABILIZATION_RESERVE, REWARD_RESERVE);
        reservesInitialized = true;
        marketReserve = STABILIZATION_RESERVE;
        if (rewardsHub != address(0)) _fundRewardsHub();
    }

    function setMMVault(address vault) external onlyOwner { require(vault != address(0), "MM_VAULT"); mmVault = vault; }

    function setTreasurySeedCaller(address caller) external onlyOwner { require(caller != address(0) && caller.code.length > 0, "SEED_CALLER"); treasurySeedCaller = caller; emit TreasurySeedCallerSet(caller); }

    function setProjectManagementWallet(address wallet) external onlyOwner {
        require(wallet != address(0), "PROJECT_WALLET");
        projectManagementWallet = wallet;
        emit ProjectManagementWalletSet(wallet);
    }

    function setRewardsHub(address hub) external onlyOwner {
        require(hub != address(0) && hub.code.length > 0, "REWARDS_HUB");
        require(!rewardsVaultFunded || hub == rewardsHub, "REWARDS_ALREADY_FUNDED");
        rewardsHub = hub;
        emit RewardsHubSet(hub);
        if (reservesInitialized) _fundRewardsHub();
    }

    function onBurnCompleted() external {
        require(msg.sender == nano && INanoMigrationToken(nano).burnCompleted(), "TOKEN_ONLY");
        _fundRewardsHub();
    }

    function _fundRewardsHub() private {
        if (rewardsHub == address(0) || !reservesInitialized) return;
        if (rewardsVaultFunded) return;
        uint256 amount = INanoMarketReserveVault(marketReserveVault).releaseRewards(rewardsHub);
        require(amount == REWARD_RESERVE, "REWARD_RESERVE_SHORT");
        INanoRewardsHub(rewardsHub).notifyRewardsFunded(amount);
        rewardsVaultFunded = true;
        emit RewardsVaultFunded(rewardsHub, amount);
    }

    function targetBnbWei() public view returns (uint256) {
        return Math.mulDiv(TARGET_USD, 1 ether, _bnbUsdE18());
    }

    function quoteBuy(uint256 bnbAmount) public view returns (uint256) {
        return Math.mulDiv(virtualNanoReserve, bnbAmount, virtualBnbReserve + bnbAmount);
    }

    function quoteSell(uint256 nanoAmount) public view returns (uint256) {
        return Math.mulDiv(virtualBnbReserve, nanoAmount, virtualNanoReserve + nanoAmount);
    }

    function buy(uint256 minNanoOut) external payable nonReentrant returns (uint256 nanoOut) {
        return _buy(msg.sender, minNanoOut);
    }

    function buyFor(address recipient, uint256 minNanoOut) external payable nonReentrant returns (uint256 nanoOut) {
        require(msg.sender == treasurySeedCaller && recipient == developerWallet, "SEED_CALLER_ONLY");
        return _buy(recipient, minNanoOut);
    }

    function _buy(address recipient, uint256 minNanoOut) private returns (uint256 nanoOut) {
        require(!graduated && msg.value > 0 && recipient != address(0), "CURVE_CLOSED");
        uint256 fee = Math.mulDiv(msg.value, FEE_BPS, BPS);
        uint256 netBnb = msg.value - fee;
        uint256 target = targetBnbWei();
        require(reserveWei + netBnb <= target, "BUY_EXCEEDS_GRADUATION");
        nanoOut = quoteBuy(netBnb);
        require(nanoOut > 0 && nanoOut >= minNanoOut && nanoOut <= INanoMarketReserveVault(marketReserveVault).liquidityRemaining(), "MIN_OUT_OR_INVENTORY");
        virtualBnbReserve += netBnb;
        virtualNanoReserve -= nanoOut;
        reserveWei += netBnb;
        _routeCurveFee(fee);
        INanoMarketReserveVault(marketReserveVault).releaseLiquidity(recipient, nanoOut);
        _payCurveFeesIfReady();
        emit Bought(recipient, msg.value, nanoOut, fee);
        if (reserveWei >= targetBnbWei()) _graduate();
    }

    function sell(uint256 nanoAmount, uint256 minBnbOut) external nonReentrant returns (uint256 bnbOut) {
        require(!graduated && nanoAmount > 0, "CURVE_CLOSED");
        uint256 beforeBalance = IERC20(nano).balanceOf(address(this));
        IERC20(nano).safeTransferFrom(msg.sender, address(this), nanoAmount);
        uint256 received = IERC20(nano).balanceOf(address(this)) - beforeBalance;
        require(received > 0, "ZERO_INPUT");
        IERC20(nano).safeTransfer(marketReserveVault, received);
        INanoMarketReserveVault(marketReserveVault).creditLiquidity(received);
        uint256 grossBnb = quoteSell(received);
        uint256 fee = Math.mulDiv(grossBnb, FEE_BPS, BPS);
        bnbOut = grossBnb - fee;
        require(grossBnb <= reserveWei && bnbOut >= minBnbOut && grossBnb <= address(this).balance, "INSUFFICIENT_RESERVE");
        virtualNanoReserve += received;
        virtualBnbReserve -= grossBnb;
        reserveWei -= grossBnb;
        _routeCurveFee(fee);
        _payCurveFeesIfReady();
        (bool ok,) = payable(msg.sender).call{value: bnbOut}("");
        require(ok, "SELL_PAYOUT");
        emit Sold(msg.sender, received, bnbOut, fee);
    }

    /// @dev Canonical $NANO graduation: $35k BNB to the immutable admin wallet and
    ///      $101k BNB paired at the final virtual-reserve curve price across all three DEXs.
    function _graduate() private {
        require(!graduated, "GRADUATED");
        uint256 bnbUsdE18 = _bnbUsdE18();
        uint256 graduationTarget = Math.mulDiv(TARGET_USD, 1 ether, bnbUsdE18);
        uint256 developerBnb = Math.mulDiv(PROJECT_MANAGEMENT_USD, 1 ether, bnbUsdE18);
        uint256 liquidityBnb = graduationTarget - developerBnb;
        uint256 finalCurveBnb = virtualBnbReserve;
        uint256 remainingCurveTokens = virtualNanoReserve;
        require(finalCurveBnb > 0 && remainingCurveTokens > 0, "CURVE_RESERVE_EMPTY");
        uint256 tokensForLp = Math.mulDiv(liquidityBnb, remainingCurveTokens, finalCurveBnb);
        uint256 nanoPriceUsdE18 = Math.mulDiv(finalCurveBnb, bnbUsdE18, remainingCurveTokens);
        uint256 liquidityRemaining = INanoMarketReserveVault(marketReserveVault).liquidityRemaining();
        require(nanoPriceUsdE18 > 0 && tokensForLp > 0, "NANO_PRICE_ZERO");
        require(reserveWei >= graduationTarget && address(this).balance >= graduationTarget, "BNB_RESERVE_SHORT");
        require(tokensForLp <= remainingCurveTokens && tokensForLp <= liquidityRemaining, "NANO_RESERVE_SHORT");

        graduated = true;
        INanoMarketReserveVault(marketReserveVault).releaseLiquidity(address(this), tokensForLp);
        uint256 tokenPerVenue = tokensForLp / VENUE_COUNT;
        uint256 bnbPerVenue = liquidityBnb / VENUE_COUNT;
        for (uint256 i; i < VENUE_COUNT; ++i) {
            uint256 tokenAmount = i + 1 == VENUE_COUNT ? tokensForLp - tokenPerVenue * 2 : tokenPerVenue;
            uint256 bnbAmount = i + 1 == VENUE_COUNT ? liquidityBnb - bnbPerVenue * 2 : bnbPerVenue;
            IERC20(nano).forceApprove(adapters[i], tokenAmount);
            INanoMigrationAdapter(adapters[i]).addLiquidityNative{value: bnbAmount}(nano, tokenAmount, DEAD);
            IERC20(nano).forceApprove(adapters[i], 0);
        }

        // Any liquidity-bucket NANO not required to preserve the exact curve price is permanently burned.
        uint256 excessReserveTokens = liquidityRemaining - tokensForLp;
        if (excessReserveTokens > 0) {
            INanoMarketReserveVault(marketReserveVault).releaseLiquidity(DEAD, excessReserveTokens);
        }

        reserveWei -= graduationTarget;
        (bool projectFundPaid,) = payable(developerWallet).call{value: developerBnb}("");
        require(projectFundPaid, "PROJECT_FUND_PAYOUT");
        emit ProjectManagementFunded(developerWallet, developerBnb, PROJECT_MANAGEMENT_USD);
        marketReserve = INanoMarketReserveVault(marketReserveVault).stabilizationRemaining();
        INanoMigrationToken(nano).enablePostMigration();
        referencePrice = _spotPriceBnbPerNano();
        require(referencePrice > 0, "PAIR_PRICE_MISSING");
        lastStabilizationAt = block.timestamp;
        twapStartAt = block.timestamp;
        lastObservationAt = block.timestamp;
        lastObservedPrice = referencePrice;
        emit Graduated(bnbPerVenue, tokenPerVenue, nanoPriceUsdE18);
    }

    function recordTwapObservation() external {
        require(graduated, "NOT_GRADUATED");
        uint256 spot = _spotPriceBnbPerNano();
        uint256 elapsed = block.timestamp - lastObservationAt;
        if (elapsed > MAX_OBSERVATION_GAP) {
            // A missing sample invalidates the prior window; stale or one-off samples cannot qualify.
            twapStartAt = block.timestamp;
            twapCumulative = 0;
            twapSamples = 0;
        } else if (elapsed > 0) {
            twapCumulative += lastObservedPrice * elapsed;
            ++twapSamples;
        }
        lastObservedPrice = spot;
        lastObservationAt = block.timestamp;
        emit TwapObserved(spot, twapPrice(), block.timestamp - twapStartAt, twapSamples);
    }

    function twapPrice() public view returns (uint256) {
        if (twapStartAt == 0 || block.timestamp - twapStartAt < TWAP_WINDOW || twapSamples < 12) return 0;
        uint256 elapsed = block.timestamp - twapStartAt;
        uint256 cumulative = twapCumulative + lastObservedPrice * (block.timestamp - lastObservationAt);
        return cumulative / elapsed;
    }

    function stabilizeMarket() external nonReentrant returns (uint256 nanoSold, uint256 bnbReceived) {
        require(graduated && marketReserve > 0, "NO_MARKET_RESERVE");
        require(block.timestamp >= lastStabilizationAt + TWAP_WINDOW, "COOLDOWN");
        uint256 twap = twapPrice();
        require(twap > 0 && twap >= Math.mulDiv(referencePrice, BPS + STABILIZE_BPS, BPS), "TWAP_TRIGGER_NOT_MET");
        address pair = INanoMigrationFactory(INanoMigrationRouter(nanoRouter).factory()).getPair(nano, wbnb);
        require(pair != address(0), "PAIR_MISSING");
        INanoMigrationPair p = INanoMigrationPair(pair);
        (uint112 r0, uint112 r1,) = p.getReserves();
        uint256 nanoReserve = p.token0() == nano ? uint256(r0) : uint256(r1);
        uint256 cap = Math.mulDiv(nanoReserve, MAX_POOL_SELL_BPS, BPS);
        nanoSold = marketReserve < cap ? marketReserve : cap;
        require(nanoSold > 0 && nanoSold <= INanoMarketReserveVault(marketReserveVault).stabilizationRemaining(), "ZERO_STABILIZE_AMOUNT");
        INanoMarketReserveVault(marketReserveVault).releaseStabilization(address(this), nanoSold);
        address[] memory path = new address[](2);
        path[0] = nano;
        path[1] = wbnb;
        uint256[] memory quote = INanoMigrationRouter(nanoRouter).getAmountsOut(nanoSold, path);
        uint256 minOut = Math.mulDiv(quote[1], BPS - SLIPPAGE_BPS, BPS);
        IERC20(nano).forceApprove(nanoRouter, nanoSold);
        bnbReceived = INanoMigrationRouter(nanoRouter).swapExactTokensForTokens(nanoSold, minOut, path, address(this), block.timestamp);
        IERC20(nano).forceApprove(nanoRouter, 0);
        INanoWrappedNative(wbnb).withdraw(bnbReceived);
        (bool ok,) = payable(developerWallet).call{value: bnbReceived}("");
        require(ok, "STABILIZE_PAYOUT");
        marketReserve = INanoMarketReserveVault(marketReserveVault).stabilizationRemaining();
        referencePrice = twap;
        lastStabilizationAt = block.timestamp;
        twapStartAt = block.timestamp;
        lastObservationAt = block.timestamp;
        lastObservedPrice = _spotPriceBnbPerNano();
        twapCumulative = 0;
        twapSamples = 0;
        if (marketReserve == 0) INanoMigrationToken(nano).setBurnPhaseActive(true);
        emit Stabilized(nanoSold, bnbReceived, twap, marketReserve);
    }

    function _routeCurveFee(uint256 fee) private {
        if (fee == 0) return;
        require(mmVault != address(0), "MM_VAULT_UNSET");
        uint256 mmAmount = Math.mulDiv(fee, 30, 100);
        uint256 developerAmount = fee - mmAmount;
        if (mmAmount > 0) {
            (bool ok,) = payable(mmVault).call{value: mmAmount}("");
            require(ok, "MM_FEE_TRANSFER");
            totalCurveFeesToMMVault += mmAmount;
        }
        pendingCurveFees += developerAmount;
        emit CurveFeeSplit(fee, mmAmount, developerAmount);
        _payCurveFeesIfReady();
    }

    function _payCurveFeesIfReady() private {
        if (pendingCurveFees == 0) return;
        uint256 usdValue = Math.mulDiv(pendingCurveFees, _bnbUsdE18(), 1 ether);
        if (usdValue >= FEE_PAYOUT_USD) {
            uint256 amount = pendingCurveFees;
            pendingCurveFees = 0;
            (bool ok,) = payable(developerWallet).call{value: amount}("");
            require(ok, "CURVE_FEE_PAYOUT");
            emit CurveFeePaid(amount, usdValue);
        }
    }

    function _bnbUsdE18() private view returns (uint256) {
        (uint80 roundId, int256 answer,, uint256 updatedAt, uint80 answeredInRound) = INanoMigrationFeed(priceFeed).latestRoundData();
        require(answer > 0 && updatedAt > 0 && updatedAt <= block.timestamp && block.timestamp - updatedAt <= 1 days && answeredInRound >= roundId, "BAD_BNB_ORACLE");
        uint8 d = INanoMigrationFeed(priceFeed).decimals();
        require(d <= 18, "FEED_DECIMALS");
        return uint256(answer) * (10 ** (18 - d));
    }

    function _spotPriceBnbPerNano() private view returns (uint256) {
        address pair = INanoMigrationFactory(INanoMigrationRouter(nanoRouter).factory()).getPair(nano, wbnb);
        require(pair != address(0), "PAIR_MISSING");
        INanoMigrationPair p = INanoMigrationPair(pair);
        (uint112 r0, uint112 r1,) = p.getReserves();
        uint256 nanoReserve = p.token0() == nano ? uint256(r0) : uint256(r1);
        uint256 bnbReserve = p.token0() == wbnb ? uint256(r0) : uint256(r1);
        require(nanoReserve > 0 && bnbReserve > 0, "EMPTY_PAIR");
        return Math.mulDiv(bnbReserve, 1 ether, nanoReserve);
    }

    receive() external payable {}
}

// Deterministic feed fixture used by the lifecycle tests; production deployments use Chainlink.
contract NanoMigrationMockPriceFeed {
    int256 public answer;
    uint8 public immutable decimals;
    constructor(uint8 d, int256 initialAnswer) { decimals = d; answer = initialAnswer; }
    function setAnswer(int256 nextAnswer) external { answer = nextAnswer; }
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, block.timestamp, block.timestamp, 1);
    }
}

interface INanoAutoLiquidityRouter {
    function addLiquidity(address tokenA, address tokenB, uint256 amountA, uint256 amountB, address to) external returns (uint256 liquidity);
}

contract NanoTokenLiquidityExecutor is ReentrancyGuard {
    using SafeERC20 for IERC20;
    address public immutable router;
    address public immutable wbnb;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    constructor(address router_, address wbnb_) {
        require(router_ != address(0) && wbnb_ != address(0), "EXECUTOR_ARGS");
        router = router_;
        wbnb = wbnb_;
    }

    function swapBackAndBurnLP(address token, address pair, uint256 amount, address lpRecipient, uint16 maxImpactBps) external nonReentrant returns (uint256 lpBurned) {
        require(msg.sender == token && lpRecipient == DEAD && amount > 1 && maxImpactBps > 0 && maxImpactBps <= 25, "EXECUTOR_AUTH");
        address expectedPair = INanoMigrationFactory(INanoMigrationRouter(router).factory()).getPair(token, wbnb);
        require(pair == expectedPair && pair != address(0), "EXECUTOR_PAIR");
        INanoMigrationPair p = INanoMigrationPair(pair);
        (uint112 r0, uint112 r1,) = p.getReserves();
        uint256 tokenReserve = p.token0() == token ? uint256(r0) : uint256(r1);
        require(amount <= Math.mulDiv(tokenReserve, maxImpactBps, 10_000), "EXECUTOR_IMPACT");

        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 swapAmount = amount / 2;
        uint256 liquidityTokenAmount = amount - swapAmount;
        address[] memory path = new address[](2);
        path[0] = token;
        path[1] = wbnb;
        uint256[] memory quote = INanoMigrationRouter(router).getAmountsOut(swapAmount, path);
        uint256 minWbnb = Math.mulDiv(quote[1], 9_900, 10_000);
        IERC20(token).forceApprove(router, swapAmount);
        uint256 wbnbOut = INanoMigrationRouter(router).swapExactTokensForTokens(swapAmount, minWbnb, path, address(this), block.timestamp);
        IERC20(token).forceApprove(router, 0);

        IERC20(token).forceApprove(router, liquidityTokenAmount);
        IERC20(wbnb).forceApprove(router, wbnbOut);
        uint256 lpBefore = IERC20(pair).balanceOf(DEAD);
        INanoAutoLiquidityRouter(router).addLiquidity(token, wbnb, liquidityTokenAmount, wbnbOut, DEAD);
        uint256 lpAfter = IERC20(pair).balanceOf(DEAD);
        require(lpAfter > lpBefore, "LP_NOT_BURNED");
        lpBurned = lpAfter - lpBefore;
        IERC20(token).forceApprove(router, 0);
        IERC20(wbnb).forceApprove(router, 0);

        uint256 tokenDust = IERC20(token).balanceOf(address(this));
        uint256 wbnbDust = IERC20(wbnb).balanceOf(address(this));
        if (tokenDust > 0) IERC20(token).safeTransfer(msg.sender, tokenDust);
        if (wbnbDust > 0) IERC20(wbnb).safeTransfer(msg.sender, wbnbDust);
    }
}
