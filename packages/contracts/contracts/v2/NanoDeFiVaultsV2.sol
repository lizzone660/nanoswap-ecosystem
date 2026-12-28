// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./NanoV2Base.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";

interface INanoV2Router {
    function swapExactTokensForTokens(uint256,uint256,address[] calldata,address,uint256) external returns (uint256[] memory);
    function addLiquidity(address,address,uint256,uint256,uint256,uint256,address,uint256) external returns(uint256,uint256,uint256);
}
interface INanoV2Feed {
    function latestRoundData() external view returns(uint80,int256,uint256,uint256,uint80);
    function decimals() external view returns(uint8);
}
contract NanoDeFiVaultsV2 is NanoV2Base {
    using SafeERC20 for IERC20;
    bytes32 private constant DOMAIN_TYPEHASH = keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant SWAP_TYPEHASH = keccak256("GaslessSwap(address user,address router,address tokenIn,address tokenOut,uint256 amountIn,uint256 minOut,uint256 deadline,uint256 nonce)");
    bytes32 private constant NAME_HASH = keccak256("NanoDeFiVaultsV2");
    bytes32 private constant VERSION_HASH = keccak256("1");
    uint256 public constant RELAYER_FEE_BPS = 25;
    uint256 public constant LP_COMPOUND_FEE_BPS = 300;
    uint256 public constant ORIGINATION_FEE_BPS = 100;
    uint256 public constant INTEREST_BPS_PER_YEAR = 1000;
    uint256 public constant MAX_LTV_BPS = 4000;
    uint256 public constant LIQUIDATION_LTV_BPS = 6500;
    uint256 public constant LIQUIDATION_BONUS_BPS = 500;
    uint256 public constant OPTIONS_FEE_BPS = 50;

    mapping(address => uint256) public nonces;
    mapping(address => address) public collateralFeeds;
    mapping(address => uint8) public collateralDecimals;
    mapping(address => mapping(address => uint256)) public collateralOf;
    mapping(address => mapping(address => uint256)) public debtOf;
    mapping(address => mapping(address => uint256)) public debtUpdatedAt;
    uint256 public nextOptionId = 1;
    struct CoveredCall { address writer; address underlying; uint256 amount; uint256 strikeUsd; uint256 premiumUsd; uint64 expiry; address buyer; bool exercised; bool closed; }
    mapping(uint256 => CoveredCall) public coveredCalls;

    event MevBidPaid(address indexed bidder,address indexed beneficiary,uint256 amount,uint256 rebate,uint256 treasuryShare);
    event GaslessSwap(address indexed user,address indexed relayer,address router,uint256 amountIn,uint256 amountOut,uint256 fee);
    event LPCompounded(address indexed user,address indexed router,address tokenA,address tokenB,uint256 amountA,uint256 amountB,uint256 liquidity,uint256 feeA,uint256 feeB);
    event CollateralDeposited(address indexed user,address indexed token,uint256 amount);
    event Borrowed(address indexed user,address indexed token,uint256 amount,uint256 fee);
    event Repaid(address indexed user,address indexed token,uint256 amount);
    event Liquidated(address indexed liquidator,address indexed borrower,address indexed token,uint256 debtPaid,uint256 collateralSeized);
    event CoveredCallWritten(uint256 indexed id,address indexed writer,address indexed underlying,uint256 amount,uint256 strikeUsd,uint64 expiry);
    event CoveredCallPurchased(uint256 indexed id,address indexed buyer,uint256 premiumUsd);
    event CoveredCallExercised(uint256 indexed id,address indexed buyer,uint256 amount);

    constructor(address treasury_,address stablecoin_,uint8 stableDecimals_) NanoV2Base(treasury_,stablecoin_,stableDecimals_) {}

    // Module 1: MEV bid rebate, split equally between beneficiary and protocol treasury.
    function submitMevBid(address beneficiary,uint256 amount) external nonReentrant {
        require(beneficiary != address(0) && amount > 1, "MEV_ARGS");
        IERC20(address(stablecoin)).safeTransferFrom(msg.sender,address(this),amount);
        uint256 rebate = amount / 2;
        uint256 treasuryShare = amount - rebate;
        stablecoin.safeTransfer(beneficiary,rebate);
        stablecoin.safeTransfer(treasury,treasuryShare);
        emit MevBidPaid(msg.sender,beneficiary,amount,rebate,treasuryShare);
    }

    function domainSeparator() public view returns(bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH,NAME_HASH,VERSION_HASH,block.chainid,address(this)));
    }

    // Module 2: EIP-712 gasless swap with a 0.25% relayer fee and per-user replay protection.
    function executeGaslessSwap(address user,address router,address tokenIn,address tokenOut,uint256 amountIn,uint256 minOut,uint256 deadline,uint256 nonce,bytes calldata signature) external nonReentrant returns(uint256 amountOut) {
        require(user != address(0) && approvedRouters[router] && tokenIn != tokenOut && amountIn > 0 && deadline >= block.timestamp && deadline <= block.timestamp + 300, "SWAP_ARGS");
        require(nonce == nonces[user], "NONCE");
        bytes32 h = keccak256(abi.encode(SWAP_TYPEHASH,user,router,tokenIn,tokenOut,amountIn,minOut,deadline,nonce));
        address signer = ECDSA.recover(keccak256(abi.encodePacked("\x19\x01",domainSeparator(),h)),signature);
        require(signer == user, "BAD_SIGNATURE");
        nonces[user] = nonce + 1;
        IERC20(tokenIn).safeTransferFrom(user,address(this),amountIn);
        uint256 fee = Math.mulDiv(amountIn,RELAYER_FEE_BPS,BPS);
        if (fee > 0) IERC20(tokenIn).safeTransfer(msg.sender,fee);
        IERC20(tokenIn).forceApprove(router,amountIn-fee);
        address[] memory path = new address[](2); path[0]=tokenIn; path[1]=tokenOut;
        uint256[] memory out = INanoV2Router(router).swapExactTokensForTokens(amountIn-fee,minOut,path,user,deadline);
        IERC20(tokenIn).forceApprove(router,0);
        amountOut=out[out.length-1];
        emit GaslessSwap(user,msg.sender,router,amountIn,amountOut,fee);
    }

    // Module 3: compound LP rewards by charging 3% and adding the remaining two assets to LP.
    function compoundLpRewards(address router,address tokenA,address tokenB,uint256 amountA,uint256 amountB,uint256 minA,uint256 minB,uint256 deadline) external nonReentrant returns(uint256 liquidity) {
        require(approvedRouters[router] && tokenA != tokenB && amountA > 0 && amountB > 0 && deadline >= block.timestamp && deadline <= block.timestamp+300, "COMPOUND_ARGS");
        IERC20(tokenA).safeTransferFrom(msg.sender,address(this),amountA);
        IERC20(tokenB).safeTransferFrom(msg.sender,address(this),amountB);
        uint256 feeA=Math.mulDiv(amountA,LP_COMPOUND_FEE_BPS,BPS);
        uint256 feeB=Math.mulDiv(amountB,LP_COMPOUND_FEE_BPS,BPS);
        _sendFee(tokenA,feeA); _sendFee(tokenB,feeB);
        IERC20(tokenA).forceApprove(router,amountA-feeA);
        IERC20(tokenB).forceApprove(router,amountB-feeB);
        (uint256 usedA,uint256 usedB,uint256 lp)=INanoV2Router(router).addLiquidity(tokenA,tokenB,amountA-feeA,amountB-feeB,minA,minB,msg.sender,deadline);
        require(usedA<=amountA-feeA&&usedB<=amountB-feeB&&lp>0,"LP_AMOUNTS");
        IERC20(tokenA).forceApprove(router,0); IERC20(tokenB).forceApprove(router,0);
        if(amountA-feeA>usedA) IERC20(tokenA).safeTransfer(msg.sender,amountA-feeA-usedA);
        if(amountB-feeB>usedB) IERC20(tokenB).safeTransfer(msg.sender,amountB-feeB-usedB);
        liquidity=lp;
        emit LPCompounded(msg.sender,router,tokenA,tokenB,amountA,amountB,liquidity,feeA,feeB);
    }

    // Module 4: oracle-backed lending, 40% origination LTV, 65% liquidation threshold, 5% liquidation bonus.
    function configureCollateral(address token,address feed,uint8 tokenDecimals) external onlyOwner {
        require(token.code.length>0 && feed.code.length>0 && tokenDecimals<=18, "COLLATERAL_CONFIG");
        collateralFeeds[token]=feed; collateralDecimals[token]=tokenDecimals;
    }
    function _price(address token) internal view returns(uint256 priceE18) {
        address f=collateralFeeds[token]; require(f!=address(0),"FEED_MISSING");
        (uint80 roundId,int256 answer,,uint256 updated,uint80 answeredInRound)=INanoV2Feed(f).latestRoundData();
        uint8 d=INanoV2Feed(f).decimals();
        require(answer>0 && updated>0 && updated<=block.timestamp && block.timestamp-updated<=1 days && answeredInRound>=roundId && d<=18,"STALE_ORACLE");
        priceE18=uint256(answer)*(10**(18-d));
    }
    function _collateralUsd(address token,uint256 amount) internal view returns(uint256) {
        return Math.mulDiv(amount,_price(token),10**collateralDecimals[token]);
    }
    function _accrue(address user,address token) internal {
        uint256 debt=debtOf[user][token]; uint256 last=debtUpdatedAt[user][token];
        if(debt>0 && last>0 && block.timestamp>last) debt += Math.mulDiv(debt,INTEREST_BPS_PER_YEAR*(block.timestamp-last),BPS*365 days);
        debtOf[user][token]=debt; debtUpdatedAt[user][token]=block.timestamp;
    }
    function depositCollateral(address token,uint256 amount) external nonReentrant {
        require(collateralFeeds[token]!=address(0)&&amount>0,"COLLATERAL");
        IERC20(token).safeTransferFrom(msg.sender,address(this),amount); collateralOf[msg.sender][token]+=amount;
        emit CollateralDeposited(msg.sender,token,amount);
    }
    function borrow(address token,uint256 amount) external nonReentrant {
        require(amount>0,"BORROW_AMOUNT"); _accrue(msg.sender,token);
        uint256 newDebt=debtOf[msg.sender][token]+amount;
        require(newDebt<=Math.mulDiv(_collateralUsd(token,collateralOf[msg.sender][token]),MAX_LTV_BPS,BPS),"LTV");
        uint256 fee=Math.mulDiv(amount,ORIGINATION_FEE_BPS,BPS);
        debtOf[msg.sender][token]=newDebt; debtUpdatedAt[msg.sender][token]=block.timestamp;
        stablecoin.safeTransfer(msg.sender,amount-fee); _sendFee(address(stablecoin),fee);
        emit Borrowed(msg.sender,token,amount,fee);
    }
    function repay(address token,uint256 amount) external nonReentrant {
        _accrue(msg.sender,token); uint256 debt=debtOf[msg.sender][token];
        require(amount>0&&debt>0,"REPAY_ARGS"); uint256 paid=amount>debt?debt:amount;
        stablecoin.safeTransferFrom(msg.sender,address(this),paid); debtOf[msg.sender][token]=debt-paid;
        emit Repaid(msg.sender,token,paid);
    }
    function withdrawCollateral(address token,uint256 amount) external nonReentrant {
        _accrue(msg.sender,token); uint256 current=collateralOf[msg.sender][token];
        require(amount>0&&amount<=current,"WITHDRAW_AMOUNT");
        uint256 remaining=current-amount;
        require(debtOf[msg.sender][token]<=Math.mulDiv(_collateralUsd(token,remaining),MAX_LTV_BPS,BPS),"LTV");
        collateralOf[msg.sender][token]=remaining; IERC20(token).safeTransfer(msg.sender,amount);
    }
    function liquidate(address borrower,address token,uint256 repayAmount) external nonReentrant {
        _accrue(borrower,token); uint256 debt=debtOf[borrower][token]; uint256 collateral=collateralOf[borrower][token];
        require(debt>0&&debt>Math.mulDiv(_collateralUsd(token,collateral),LIQUIDATION_LTV_BPS,BPS),"NOT_LIQUIDATABLE");
        uint256 paid=repayAmount>debt?debt:repayAmount; require(paid>0,"LIQUIDATION_AMOUNT");
        uint256 seizeUsd=Math.mulDiv(paid,BPS+LIQUIDATION_BONUS_BPS,BPS);
        uint256 seize=Math.mulDiv(seizeUsd,10**collateralDecimals[token],_price(token));
        if(seize>collateral) seize=collateral;
        stablecoin.safeTransferFrom(msg.sender,address(this),paid);
        debtOf[borrower][token]=debt-paid; collateralOf[borrower][token]=collateral-seize;
        IERC20(token).safeTransfer(msg.sender,seize);
        emit Liquidated(msg.sender,borrower,token,paid,seize);
    }

    // Module 5: covered-call option escrow with a 0.50% protocol fee.
    function writeCoveredCall(address underlying,uint256 amount,uint256 strikeUsd,uint256 premiumUsd,uint64 expiry) external nonReentrant returns(uint256 id) {
        require(underlying.code.length>0&&amount>0&&strikeUsd>0&&premiumUsd>0&&expiry>block.timestamp+1 hours,"OPTION_ARGS");
        IERC20(underlying).safeTransferFrom(msg.sender,address(this),amount);
        id=nextOptionId++; coveredCalls[id]=CoveredCall(msg.sender,underlying,amount,strikeUsd,premiumUsd,expiry,address(0),false,false);
        emit CoveredCallWritten(id,msg.sender,underlying,amount,strikeUsd,expiry);
    }
    function purchaseCoveredCall(uint256 id) external nonReentrant {
        CoveredCall storage o=coveredCalls[id]; require(o.writer!=address(0)&&o.buyer==address(0)&&!o.closed&&block.timestamp<o.expiry,"OPTION_STATE");
        uint256 fee=Math.mulDiv(o.premiumUsd,OPTIONS_FEE_BPS,BPS);
        _collectUsd(msg.sender,o.premiumUsd-fee,o.writer);
        _collectUsd(msg.sender,fee,treasury);
        o.buyer=msg.sender; emit CoveredCallPurchased(id,msg.sender,o.premiumUsd);
    }
    function exerciseCoveredCall(uint256 id) external nonReentrant {
        CoveredCall storage o=coveredCalls[id]; require(o.buyer==msg.sender&&!o.closed&&!o.exercised&&block.timestamp<o.expiry,"OPTION_EXERCISE");
        _collectUsd(msg.sender,o.strikeUsd, o.writer);
        o.exercised=true; o.closed=true; IERC20(o.underlying).safeTransfer(msg.sender,o.amount);
        emit CoveredCallExercised(id,msg.sender,o.amount);
    }
    function reclaimExpiredCall(uint256 id) external nonReentrant {
        CoveredCall storage o=coveredCalls[id]; require(o.writer==msg.sender&&!o.closed&&block.timestamp>=o.expiry,"OPTION_NOT_EXPIRED");
        o.closed=true; IERC20(o.underlying).safeTransfer(o.writer,o.amount);
    }
}
