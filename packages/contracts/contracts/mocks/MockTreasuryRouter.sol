// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
interface IMockTreasuryWBNB { function transfer(address,uint256) external returns(bool); }
contract MockTreasuryRouter {
 using SafeERC20 for IERC20;
 uint256 public quotedOut;
 uint256 public actualOut;
 address public wrapped;
 constructor(address w){wrapped=w;}
 function setQuote(uint256 q,uint256 actual) external {quotedOut=q;actualOut=actual;}
 function getAmountsOut(uint256 amountIn,address[] calldata path) external view returns(uint256[] memory amounts){
  require(path.length==2,"PATH");amounts=new uint256[](2);amounts[0]=amountIn;amounts[1]=quotedOut;
 }
 function swapExactTokensForTokens(uint256 amountIn,uint256 amountOutMin,address[] calldata path,address to,uint256 deadline) external returns(uint256){
  require(block.timestamp<=deadline && path.length==2,"ARGS");
  require(actualOut>=amountOutMin,"SLIPPAGE");
  IERC20(path[0]).safeTransferFrom(msg.sender,address(this),amountIn);
  IERC20(wrapped).safeTransfer(to,actualOut);
  return actualOut;
 }
}
contract MockTreasuryOracle {
 uint8 public immutable decimals;
 int256 public answer;
 uint256 public updatedAt;
 constructor(uint8 d,int256 a,uint256 t){decimals=d;answer=a;updatedAt=t;}
 function setUpdatedAt(uint256 t) external {updatedAt=t;}
 function latestRoundData() external view returns(uint80,int256,uint256,uint256,uint80){return(2,answer,updatedAt,updatedAt,2);}
}