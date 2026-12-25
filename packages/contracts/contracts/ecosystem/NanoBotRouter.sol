// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";

interface INanoSwapRouter {
    function swapExactTokensForTokens(uint amountIn,uint minOut,address[] calldata path,address to,uint deadline) external returns(uint);
    function getAmountsOut(uint amountIn,address[] calldata path) external view returns(uint[] memory);
}
interface INanoFeeSink { }

contract NanoBotRouter is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    uint256 private constant BPS = 10_000;
    address public immutable nanoDexRouter;
    address public treasury;
    mapping(address => bool) public keepers;
    struct Swap { address tokenIn; uint256 amountIn; uint256 minOut; address[] path; }
    struct TimedOrder { address user; address tokenIn; uint256 remaining; uint256 minOutPerSlice; uint256 slicesLeft; uint256 interval; uint256 nextAt; address[] path; bool active; }
    uint256 public nextOrderId = 1;
    mapping(uint256 => TimedOrder) private orders;
    event BotBundleExecuted(address indexed account,bytes32 indexed bundleId,uint256 swaps,uint256 feeAmount);
    event NearGraduationAlert(address indexed token,uint256 indexed progressBps,uint256 indexed targetUsd);
    event TwapOrderCreated(uint256 indexed id,address indexed user,uint256 amount,uint256 slices);
    event TwapSliceExecuted(uint256 indexed id,uint256 amountIn,uint256 amountOut,uint256 remaining);
    event RelaySwap(address indexed account,address indexed token,uint256 indexed amount,bytes32 relayId);
    event StealthSwap(address indexed account,address indexed tokenIn,uint256 amountIn,uint256 fee,uint256 amountOut,uint256 blockNumber);
    modifier onlyKeeper(){ require(keepers[msg.sender] || msg.sender==owner(),"KEEPER_ONLY"); _; }
    constructor(address router,address feeTreasury) Ownable(msg.sender) {require(router.code.length>0 && feeTreasury!=address(0),"CONFIG");nanoDexRouter=router;treasury=feeTreasury;keepers[msg.sender]=true;}
    function setKeeper(address who,bool enabled) external onlyOwner {require(who!=address(0),"ZERO");keepers[who]=enabled;}
    function setTreasury(address sink) external onlyOwner {require(sink!=address(0),"ZERO");treasury=sink;}
    function multiSwap(Swap[] calldata swaps,uint256 deadline) external nonReentrant returns(uint256 totalOut) {
        require(swaps.length>0 && swaps.length<=10 && deadline>=block.timestamp,"BATCH");
        for(uint256 i;i<swaps.length;i++){Swap calldata s=swaps[i];require(s.path.length>=2&&s.path[0]==s.tokenIn,"PATH");uint256 fee=s.amountIn*8/10_000;IERC20(s.tokenIn).safeTransferFrom(msg.sender,treasury,fee);IERC20(s.tokenIn).safeTransferFrom(msg.sender,address(this),s.amountIn-fee);IERC20(s.tokenIn).forceApprove(nanoDexRouter,s.amountIn-fee);uint out=INanoSwapRouter(nanoDexRouter).swapExactTokensForTokens(s.amountIn-fee,s.minOut,s.path,msg.sender,deadline);IERC20(s.tokenIn).forceApprove(nanoDexRouter,0);totalOut+=out;}
    }
    function executeTriArb(address[4] calldata path,uint256 amountIn,uint256 minProfitOut,uint256 deadline) external nonReentrant returns(uint256 finalOut) {
        require(path[0]==path[3]&&path[0]!=address(0)&&amountIn>0&&deadline>=block.timestamp,"ARB");uint256 fee=amountIn*5/10_000;IERC20(path[0]).safeTransferFrom(msg.sender,treasury,fee);IERC20(path[0]).safeTransferFrom(msg.sender,address(this),amountIn-fee);IERC20(path[0]).forceApprove(nanoDexRouter,amountIn-fee);address[] memory p=new address[](4);for(uint256 i;i<4;i++)p[i]=path[i];finalOut=INanoSwapRouter(nanoDexRouter).swapExactTokensForTokens(amountIn-fee,minProfitOut,p,msg.sender,deadline);IERC20(path[0]).forceApprove(nanoDexRouter,0);require(finalOut>amountIn,"NO_PROFIT");
    }
    function createTwapOrder(address tokenIn,uint256 amount,uint256 minOutPerSlice,address[] calldata path,uint256 slices,uint256 interval) external nonReentrant returns(uint256 id) {
        require(path.length>=2&&path[0]==tokenIn&&slices>0&&slices<=100&&interval>0&&amount>0,"ORDER");IERC20(tokenIn).safeTransferFrom(msg.sender,address(this),amount);id=nextOrderId++;TimedOrder storage o=orders[id];o.user=msg.sender;o.tokenIn=tokenIn;o.remaining=amount;o.minOutPerSlice=minOutPerSlice;o.slicesLeft=slices;o.interval=interval;o.nextAt=block.timestamp;o.active=true;for(uint256 i;i<path.length;i++)o.path.push(path[i]);emit TwapOrderCreated(id,msg.sender,amount,slices);
    }
    function twapExecute(uint256 id) external onlyKeeper nonReentrant returns(uint256 amountOut) {
        TimedOrder storage o=orders[id];require(o.active&&block.timestamp>=o.nextAt,"NOT_DUE");uint256 amount=o.remaining/o.slicesLeft;if(o.slicesLeft==1)amount=o.remaining;uint256 fee=amount/1000;IERC20(o.tokenIn).safeTransfer(treasury,fee);IERC20(o.tokenIn).forceApprove(nanoDexRouter,amount-fee);amountOut=INanoSwapRouter(nanoDexRouter).swapExactTokensForTokens(amount-fee,o.minOutPerSlice,o.path,o.user,block.timestamp+120);IERC20(o.tokenIn).forceApprove(nanoDexRouter,0);o.remaining-=amount;o.slicesLeft--;o.nextAt=block.timestamp+o.interval;if(o.slicesLeft==0)o.active=false;emit TwapSliceExecuted(id,amount,amountOut,o.remaining);
    }
    function atomicBundleSwap(Swap[] calldata swaps,uint256 deadline,bytes32 bundleId) external nonReentrant {
        require(swaps.length>0&&swaps.length<=10&&deadline>=block.timestamp,"BUNDLE");uint256 fees;for(uint256 i;i<swaps.length;i++){Swap calldata s=swaps[i];require(s.path.length>=2&&s.path[0]==s.tokenIn,"PATH");uint256 fee=s.amountIn*5/10_000;fees+=fee;IERC20(s.tokenIn).safeTransferFrom(msg.sender,treasury,fee);IERC20(s.tokenIn).safeTransferFrom(msg.sender,address(this),s.amountIn-fee);IERC20(s.tokenIn).forceApprove(nanoDexRouter,s.amountIn-fee);INanoSwapRouter(nanoDexRouter).swapExactTokensForTokens(s.amountIn-fee,s.minOut,s.path,msg.sender,deadline);IERC20(s.tokenIn).forceApprove(nanoDexRouter,0);}emit BotBundleExecuted(msg.sender,bundleId,swaps.length,fees);
    }
    function stealthSwap(address tokenIn,uint256 amountIn,uint256 minOut,address[] calldata path,uint256 deadlineBlock) external nonReentrant returns(uint256 amountOut) {
        require(amountIn>0&&path.length>=2&&path.length<=5&&path[0]==tokenIn&&path[path.length-1]!=address(0),"STEALTH_PATH");
        require(deadlineBlock==block.number,"STEALTH_BLOCK");
        uint256 fee=Math.mulDiv(amountIn,5,BPS);require(fee>0&&fee<amountIn,"STEALTH_FEE");
        uint256 net=amountIn-fee;uint256[] memory quote=INanoSwapRouter(nanoDexRouter).getAmountsOut(net,path);uint256 quoted=quote[quote.length-1];
        require(minOut>=quoted,"ZERO_SLIPPAGE_GUARD");
        IERC20(tokenIn).safeTransferFrom(msg.sender,treasury,fee);IERC20(tokenIn).safeTransferFrom(msg.sender,address(this),net);
        IERC20(tokenIn).forceApprove(nanoDexRouter,net);amountOut=INanoSwapRouter(nanoDexRouter).swapExactTokensForTokens(net,minOut,path,msg.sender,block.timestamp);IERC20(tokenIn).forceApprove(nanoDexRouter,0);
        emit StealthSwap(msg.sender,tokenIn,amountIn,fee,amountOut,block.number);
    }
    function relaySwap(address token,uint256 amount,bytes32 relayId) external nonReentrant {require(amount>0,"AMOUNT");uint256 fee=amount*2/10_000;IERC20(token).safeTransferFrom(msg.sender,treasury,fee);IERC20(token).safeTransferFrom(msg.sender,address(this),amount-fee);emit RelaySwap(msg.sender,token,amount,relayId);}
    function emitNearGraduation(address token,uint256 progressBps,uint256 targetUsd) external onlyKeeper {require(progressBps<=10_000&&token!=address(0),"ARGS");emit NearGraduationAlert(token,progressBps,targetUsd);}
    function recoverToken(address token,address to,uint256 amount) external onlyOwner {IERC20(token).safeTransfer(to,amount);}
}