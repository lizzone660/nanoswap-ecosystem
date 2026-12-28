// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
contract MockArbitrageRouter {
 using SafeERC20 for IERC20;
 mapping(bytes32=>uint256) public rateBps;
 function setRate(address a,address b,uint256 rate) external {require(a!=address(0)&&b!=address(0)&&a!=b&&rate>0,"RATE");rateBps[keccak256(abi.encode(a,b))]=rate;}
 function getAmountsOut(uint256 amount,address[] calldata path) external view returns(uint256[] memory q){
  require(path.length==2,"PATH");uint256 rate=rateBps[keccak256(abi.encode(path[0],path[1]))];if(rate==0)rate=10_000;
  q=new uint256[](2);q[0]=amount;q[1]=amount*rate/10_000;
 }
 function swapExactTokensForTokens(uint256 amount,uint256 minOut,address[] calldata path,address to,uint256 deadline) external returns(uint256[] memory q){
  require(path.length==2&&block.timestamp<=deadline,"SWAP_ARGS");uint256 rate=rateBps[keccak256(abi.encode(path[0],path[1]))];if(rate==0)rate=10_000;
  uint256 out=amount*rate/10_000;require(out>=minOut,"SLIPPAGE");IERC20(path[0]).safeTransferFrom(msg.sender,address(this),amount);IERC20(path[1]).safeTransfer(to,out);
  q=new uint256[](2);q[0]=amount;q[1]=out;
 }
}
