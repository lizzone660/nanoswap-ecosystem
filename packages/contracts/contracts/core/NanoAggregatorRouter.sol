// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
interface IExternalDexRouter {
 function swapExactTokensForTokens(uint amountIn,uint amountOutMin,address[] calldata path,address to,uint deadline) external returns(uint[] memory amounts);
}
contract NanoAggregatorRouter is Ownable,ReentrancyGuard {
 using SafeERC20 for IERC20;
 uint256 public constant FEE_BPS=50; // 0.05% integrator fee
 address public treasury;
 mapping(address=>bool) public approvedRouter;
 constructor(address sink) Ownable(msg.sender){require(sink!=address(0),"SINK");treasury=sink;}
 function setRouter(address router,bool allowed) external onlyOwner {require(router!=address(0),"ROUTER");approvedRouter[router]=allowed;}
 function swap(address router,address tokenIn,address tokenOut,uint amountIn,uint minOut,address[] calldata path,uint deadline) external nonReentrant returns(uint[] memory amounts) {
  require(approvedRouter[router]&&path.length>=2&&path[0]==tokenIn&&path[path.length-1]==tokenOut&&block.timestamp<=deadline,"ROUTE");
  uint fee=amountIn*FEE_BPS/100_000; uint net=amountIn-fee;
  IERC20(tokenIn).safeTransferFrom(msg.sender,address(this),amountIn);
  if(fee>0) IERC20(tokenIn).safeTransfer(treasury,fee);
  IERC20(tokenIn).forceApprove(router,net);
  amounts=IExternalDexRouter(router).swapExactTokensForTokens(net,minOut,path,msg.sender,deadline);
  IERC20(tokenIn).forceApprove(router,0);
 }
}
