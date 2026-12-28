// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./NanoV2Base.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";

interface INanoCommerceRouter {
    function swapExactTokensForTokens(uint256,uint256,address[] calldata,address,uint256) external returns(uint256[] memory);
}
contract NanoCommerceB2BV2 is NanoV2Base {
    using SafeERC20 for IERC20;
    uint256 public constant WIDGET_FEE_BPS=5;
    uint256 public constant MERCHANT_SWAP_FEE_BPS=50;
    uint256 public constant SBT_MINT_USD=2e18;
    uint256 public constant MIN_WHITE_LABEL_USD=200e18;
    uint256 public constant MAX_WHITE_LABEL_USD=1000e18;
    uint256 public nextSbtId=1;
    mapping(uint256=>address) public sbtOwner;
    mapping(address=>uint256) public reputationSbt;
    mapping(address=>uint64) public whiteLabelExpiry;
    mapping(bytes32=>uint256) public affiliateSales;
    mapping(bytes32=>uint256) public affiliatePayouts;
    mapping(address=>bool) public merchants;
    event WidgetRouted(address indexed user,address indexed router,address tokenIn,address tokenOut,uint256 amountIn,uint256 amountOut,uint256 fee);
    event AffiliatePaid(bytes32 indexed campaign,address indexed affiliate,uint256 saleAmount,uint16 rateBps,uint256 payout);
    event MerchantSet(address indexed merchant,bool allowed);
    event MerchantAutoSwap(address indexed merchant,address indexed router,address tokenIn,address tokenOut,uint256 amountIn,uint256 amountOut,uint256 fee);
    event ReputationMinted(uint256 indexed id,address indexed holder);
    event WhiteLabelLicensed(address indexed merchant,uint256 usdPaid,uint64 expiry);

    constructor(address treasury_,address stablecoin_,uint8 stableDecimals_) NanoV2Base(treasury_,stablecoin_,stableDecimals_) {}

    function setMerchant(address merchant,bool allowed) external onlyOwner { require(merchant!=address(0),"MERCHANT"); merchants[merchant]=allowed; emit MerchantSet(merchant,allowed); }

    // Module 1: embeddable widget route, 0.05% fee, router allowlist and bounded deadline.
    function widgetSwap(address router,address tokenIn,address tokenOut,uint256 amountIn,uint256 minOut,uint256 deadline) external nonReentrant returns(uint256 amountOut) {
        require(approvedRouters[router]&&tokenIn!=tokenOut&&amountIn>0&&deadline>=block.timestamp&&deadline<=block.timestamp+300,"WIDGET_ARGS");
        IERC20(tokenIn).safeTransferFrom(msg.sender,address(this),amountIn);
        uint256 fee=Math.mulDiv(amountIn,WIDGET_FEE_BPS,BPS); _sendFee(tokenIn,fee);
        IERC20(tokenIn).forceApprove(router,amountIn-fee);
        address[] memory path=new address[](2);path[0]=tokenIn;path[1]=tokenOut;
        uint256[] memory amounts=INanoCommerceRouter(router).swapExactTokensForTokens(amountIn-fee,minOut,path,msg.sender,deadline);
        IERC20(tokenIn).forceApprove(router,0);amountOut=amounts[amounts.length-1];
        emit WidgetRouted(msg.sender,router,tokenIn,tokenOut,amountIn,amountOut,fee);
    }

    // Module 2: fiat affiliate tracking and payouts at 0.50%-1.50%.
    function payAffiliate(bytes32 campaign,address affiliate,uint256 saleAmount,uint16 rateBps) external nonReentrant {
        require(reporters[msg.sender]&&campaign!=bytes32(0)&&affiliate!=address(0)&&saleAmount>0&&rateBps>=50&&rateBps<=150,"AFFILIATE_ARGS");
        uint256 payout=Math.mulDiv(saleAmount,rateBps,BPS);
        IERC20(address(stablecoin)).safeTransferFrom(msg.sender,affiliate,payout);
        affiliateSales[campaign]+=saleAmount;affiliatePayouts[campaign]+=payout;
        emit AffiliatePaid(campaign,affiliate,saleAmount,rateBps,payout);
    }

    // Module 3: merchant-only auto swap, 0.50% fee, allowlisted router.
    function merchantAutoSwap(address router,address tokenIn,address tokenOut,uint256 amountIn,uint256 minOut,uint256 deadline) external nonReentrant returns(uint256 amountOut) {
        require(merchants[msg.sender]&&approvedRouters[router]&&tokenIn!=tokenOut&&amountIn>0&&deadline>=block.timestamp&&deadline<=block.timestamp+300,"MERCHANT_SWAP_ARGS");
        IERC20(tokenIn).safeTransferFrom(msg.sender,address(this),amountIn);
        uint256 fee=Math.mulDiv(amountIn,MERCHANT_SWAP_FEE_BPS,BPS);_sendFee(tokenIn,fee);
        IERC20(tokenIn).forceApprove(router,amountIn-fee);
        address[] memory path=new address[](2);path[0]=tokenIn;path[1]=tokenOut;
        uint256[] memory amounts=INanoCommerceRouter(router).swapExactTokensForTokens(amountIn-fee,minOut,path,msg.sender,deadline);
        IERC20(tokenIn).forceApprove(router,0);amountOut=amounts[amounts.length-1];
        emit MerchantAutoSwap(msg.sender,router,tokenIn,tokenOut,amountIn,amountOut,fee);
    }

    // Module 4: $2 soulbound reputation credential. No transfer/approval entrypoints exist.
    function mintReputationSbt() external nonReentrant returns(uint256 id) {
        require(reputationSbt[msg.sender]==0,"SBT_EXISTS");
        _collectUsd(msg.sender,SBT_MINT_USD,treasury);
        id=nextSbtId++;sbtOwner[id]=msg.sender;reputationSbt[msg.sender]=id;
        emit ReputationMinted(id,msg.sender);
    }
    function ownerOf(uint256 id) external view returns(address) { address holder=sbtOwner[id];require(holder!=address(0),"SBT_UNKNOWN");return holder; }

    // Module 5: white-label DEX license priced between $200 and $1,000.
    function purchaseWhiteLabel(uint256 priceUsd,uint64 duration) external nonReentrant {
        require(priceUsd>=MIN_WHITE_LABEL_USD&&priceUsd<=MAX_WHITE_LABEL_USD&&duration>=30 days&&duration<=365 days,"LICENSE_ARGS");
        _collectUsd(msg.sender,priceUsd,treasury);
        uint64 start=whiteLabelExpiry[msg.sender]>block.timestamp?whiteLabelExpiry[msg.sender]:uint64(block.timestamp);
        uint64 expiry=start+duration;whiteLabelExpiry[msg.sender]=expiry;
        emit WhiteLabelLicensed(msg.sender,priceUsd,expiry);
    }
}
