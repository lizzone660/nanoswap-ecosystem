// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
interface IMockFeeNotifyERC20 { function transfer(address to,uint256 amount) external returns(bool); }
interface IMockFeeNotifySplitter { function notifyFee(address asset,uint256 amount) external; }
contract MockFeeSink {
 uint256 public totalNotified;
 function notifyFee(address,uint256 amount) external {totalNotified+=amount;}
 function notifySplitter(address splitter,address asset,uint256 amount) external {
  require(IMockFeeNotifyERC20(asset).transfer(splitter,amount),"TRANSFER");
  IMockFeeNotifySplitter(splitter).notifyFee(asset,amount);
 }
 receive() external payable{}
}
