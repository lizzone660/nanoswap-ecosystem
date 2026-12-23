// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
contract MockLiquidityAdapter {
 using SafeERC20 for IERC20;IERC20 public immutable nano;
 constructor(address nano_){nano=IERC20(nano_);}
 function addLiquidityFromTreasury(address asset,uint256 amount,address recipient) external returns(uint256 usedAsset,uint256 usedNano){IERC20(asset).safeTransferFrom(msg.sender,address(this),amount);usedAsset=amount;usedNano=amount/10;require(nano.balanceOf(address(this))>=usedNano,"MOCK_NANO");nano.safeTransfer(recipient,usedNano);}
}