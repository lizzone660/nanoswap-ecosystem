// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
/// @notice Tradable PT/YT receipt token controlled by its configured vault adapter.
contract NanoV3ReceiptToken is ERC20 {
 address public immutable minter;
 error OnlyMinter();
 error InvalidMinter();
 constructor(string memory name_,string memory symbol_,address minter_) ERC20(name_,symbol_) {
  if(minter_==address(0)||minter_.code.length==0) revert InvalidMinter();
  minter=minter_;
 }
 modifier onlyMinter(){if(msg.sender!=minter)revert OnlyMinter();_;}
 function mint(address to,uint256 amount) external onlyMinter {_mint(to,amount);}
 function burn(address from,uint256 amount) external onlyMinter {_burn(from,amount);}
}