// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
contract MockFeeSink {uint256 public totalNotified;function notifyFee(address,uint256 amount) external {totalNotified+=amount;}receive() external payable{}}
