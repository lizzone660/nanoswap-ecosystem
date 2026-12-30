// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
interface INanoV3FlashPool { function flashLoan(address receiver,address token,uint256 amount,bytes calldata data) external; }
interface INanoV3FlashCallback { function onNanoV3FlashLoan(address initiator,address token,uint256 amount,uint256 fee,bytes calldata data) external returns(bytes32); }
contract NanoV3FlashLoanTestReceiver is INanoV3FlashCallback {
 address public immutable pool;
 constructor(address p){pool=p;}
 function borrow(address token,uint256 amount) external {INanoV3FlashPool(pool).flashLoan(address(this),token,amount,"");}
 function onNanoV3FlashLoan(address,address token,uint256 amount,uint256 fee,bytes calldata) external returns(bytes32){
  require(msg.sender==pool,"POOL");require(IERC20(token).transfer(pool,amount+fee),"REPAY");
  return keccak256("NanoV3FlashLoan.success");
 }
}