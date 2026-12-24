// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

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
    uint256 public constant TARGET_USD = 51_000 ether;
    uint256 public constant VENUE_BNB_USD = 17_000 ether;
    uint256 public constant VENUE_NANO_USD = 17_000 ether;
    uint256 public constant BURN_RESERVE = 95_000_000_000 ether;
    uint256 public constant REWARD_RESERVE = 1_000_000_000 ether;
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
    address public immutable nanoRouter;
    address public immutable wbnb;
    address public immutable priceFeed;
    address[3] public adapters;

    uint256 public virtualBnbReserve = 1 ether;
    // Only 3B NANO is exposed to curve sales; the remaining 95B is reserved for the fixed burn path.
    uint256 public virtualNanoReserve = 3_000_000_000 ether;
    uint256 public reserveWei;
    uint256 public pendingCurveFees;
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
    event Graduated(uint256 bnbPerVenue, uint256 nanoPerVenue, uint256 nanoPriceUsdE18);
    event TwapObserved(uint256 spotPrice, uint256 twapPrice, uint256 elapsed, uint256 samples);
    event Stabilized(uint256 nanoSold, uint256 bnbReceived, uint256 twapPrice, uint256 marketReserve);
    event RewardsHubSet(address indexed hub);
    event RewardsVaultFunded(address indexed hub, uint256 amount);

    constructor(address token, address developer, address router, address wrappedNative, address feed, address[3] memory venueAdapters) Ownable(msg.sender) {
        require(token != address(0) && developer != address(0) && router != address(0) && wrappedNative != address(0) && feed != address(0), "ARGS");
        nano = token;
        developerWallet = developer;
        nanoRouter = router;
        wbnb = wrappedNative;
        priceFeed = feed;
        for (uint256 i; i < 3; ++i) require(venueAdapters[i] != address(0), "ADAPTER");
        adapters = venueAdapters;
    }

    function setRewardsHub(address hub) external onlyOwner {
        require(hub != address(0) && hub.code.length > 0, "REWARDS_HUB");
        require(!rewardsVaultFunded || hub == rewardsHub, "REWARDS_ALREADY_FUNDED");
        rewardsHub = hub;
        emit RewardsHubSet(hub);
        if (INanoMigrationToken(nano).burnCompleted()) _fundRewardsHub();
    }

    function onBurnCompleted() external {
        require(msg.sender == nano && INanoMigrationToken(nano).burnCompleted(), "TOKEN_ONLY");
        _fundRewardsHub();
    }

    function _fundRewardsHub() private {
        if (rewardsHub == address(0)) return;
        if (rewardsVaultFunded) return;
        uint256 balance = IERC20(nano).balanceOf(address(this));
        require(balance >= REWARD_RESERVE, "REWARD_RESERVE_SHORT");
        uint256 amount = REWARD_RESERVE;
        IERC20(nano).safeTransfer(rewardsHub, amount);
        INanoRewardsHub(rewardsHub).notifyRewardsFunded(amount);
        rewardsVaultFunded = true;
        marketReserve = IERC20(nano).balanceOf(address(this));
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
        require(!graduated && msg.value > 0, "CURVE_CLOSED");
        uint256 fee = Math.mulDiv(msg.value, FEE_BPS, BPS);
        uint256 netBnb = msg.value - fee;
        uint256 target = targetBnbWei();
        require(reserveWei + netBnb <= target, "BUY_EXCEEDS_GRADUATION");
        nanoOut = quoteBuy(netBnb);
        require(nanoOut > 0 && nanoOut >= minNanoOut && IERC20(nano).balanceOf(address(this)) >= nanoOut, "MIN_OUT_OR_INVENTORY");
        virtualBnbReserve += netBnb;
        virtualNanoReserve -= nanoOut;
        reserveWei += netBnb;
        pendingCurveFees += fee;
        IERC20(nano).safeTransfer(msg.sender, nanoOut);
        _payCurveFeesIfReady();
        emit Bought(msg.sender, msg.value, nanoOut, fee);
        if (reserveWei >= targetBnbWei()) _graduate();
    }

    function sell(uint256 nanoAmount, uint256 minBnbOut) external nonReentrant returns (uint256 bnbOut) {
        require(!graduated && nanoAmount > 0, "CURVE_CLOSED");
        uint256 beforeBalance = IERC20(nano).balanceOf(address(this));
        IERC20(nano).safeTransferFrom(msg.sender, address(this), nanoAmount);
        uint256 received = IERC20(nano).balanceOf(address(this)) - beforeBalance;
        require(received > 0, "ZERO_INPUT");
        uint256 grossBnb = quoteSell(received);
        uint256 fee = Math.mulDiv(grossBnb, FEE_BPS, BPS);
        bnbOut = grossBnb - fee;
        require(grossBnb <= reserveWei && bnbOut >= minBnbOut && grossBnb <= address(this).balance, "INSUFFICIENT_RESERVE");
        virtualNanoReserve += received;
        virtualBnbReserve -= grossBnb;
        reserveWei -= grossBnb;
        pendingCurveFees += fee;
        _payCurveFeesIfReady();
        (bool ok,) = payable(msg.sender).call{value: bnbOut}("");
        require(ok, "SELL_PAYOUT");
        emit Sold(msg.sender, received, bnbOut, fee);
    }

    function _graduate() private {
        require(!graduated, "GRADUATED");
        // One validated Chainlink snapshot is used for all six liquidity quantities.
        uint256 bnbUsdE18 = _bnbUsdE18();
        uint256 bnbPerVenue = Math.mulDiv(VENUE_BNB_USD, 1 ether, bnbUsdE18);
        uint256 nanoPriceUsdE18 = Math.mulDiv(virtualBnbReserve, bnbUsdE18, virtualNanoReserve);
        require(nanoPriceUsdE18 > 0, "NANO_PRICE_ZERO");
        uint256 nanoPerVenue = Math.mulDiv(VENUE_NANO_USD, 1 ether, nanoPriceUsdE18);
        require(reserveWei >= bnbPerVenue * 3, "BNB_RESERVE_SHORT");
        require(IERC20(nano).balanceOf(address(this)) >= nanoPerVenue * 3, "NANO_RESERVE_SHORT");

        graduated = true;
        for (uint256 i; i < 3; ++i) {
            IERC20(nano).forceApprove(adapters[i], nanoPerVenue);
            INanoMigrationAdapter(adapters[i]).addLiquidityNative{value: bnbPerVenue}(nano, nanoPerVenue, DEAD);
            IERC20(nano).forceApprove(adapters[i], 0);
        }
        reserveWei -= bnbPerVenue * 3;
        marketReserve = IERC20(nano).balanceOf(address(this));
        INanoMigrationToken(nano).enablePostMigration();
        referencePrice = _spotPriceBnbPerNano();
        require(referencePrice > 0, "PAIR_PRICE_MISSING");
        lastStabilizationAt = block.timestamp;
        twapStartAt = block.timestamp;
        lastObservationAt = block.timestamp;
        lastObservedPrice = referencePrice;
        emit Graduated(bnbPerVenue, nanoPerVenue, nanoPriceUsdE18);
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
        uint256 vaultBalance = IERC20(nano).balanceOf(address(this));
        uint256 protectedVault = BURN_RESERVE + REWARD_RESERVE;
        uint256 spendableAboveBurnReserve = vaultBalance > protectedVault ? vaultBalance - protectedVault : 0;
        nanoSold = marketReserve < cap ? marketReserve : cap;
        if (nanoSold > spendableAboveBurnReserve) nanoSold = spendableAboveBurnReserve;
        require(nanoSold > 0, "ZERO_STABILIZE_AMOUNT");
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
        marketReserve = IERC20(nano).balanceOf(address(this));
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
