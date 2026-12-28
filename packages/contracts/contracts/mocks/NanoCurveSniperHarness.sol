// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
interface INanoCurveAttack { function buy(uint256 minTokensOut) external payable returns(uint256); function sell(uint256 amount,uint256 minBnbOut) external returns(uint256); }
interface IERC20Attack { function balanceOf(address) external view returns(uint256); function approve(address,uint256) external returns(bool); }
contract NanoCurveSniperHarness {
 function buyAndDump(address curve,address token) external payable {
  INanoCurveAttack(curve).buy{value:msg.value}(0);
  uint256 amount=IERC20Attack(token).balanceOf(address(this));
  require(amount>0&&IERC20Attack(token).approve(curve,amount),"APPROVE");
  INanoCurveAttack(curve).sell(amount,0);
 }
 function buyRepeated(address curve,uint256 count) external payable {
  require(count>0&&msg.value%count==0,"COUNT");
  uint256 each=msg.value/count;
  for(uint256 i;i<count;i++)INanoCurveAttack(curve).buy{value:each}(0);
 }
 receive() external payable {}
}
