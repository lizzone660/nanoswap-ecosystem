// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

contract MockAsiaPair { function swapFeeBps() external pure returns (uint16) { return 10; } }
contract MockAsiaFactory {
    address public immutable pair;
    constructor(address pair_) { pair = pair_; }
    function getPair(address, address) external view returns (address) { return pair; }
}
contract MockAsiaRouter {
    using SafeERC20 for IERC20;
    address public immutable factory;
    address public immutable wbnb;
    address public immutable nano;
    constructor(address factory_, address wbnb_, address nano_) { factory = factory_; wbnb = wbnb_; nano = nano_; }
    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory amounts) {
        require(path.length >= 2, "PATH");
        amounts = new uint256[](path.length);
        amounts[0] = amountIn;
        for (uint256 i = 1; i < path.length; ++i) {
            amounts[i] = path[i - 1] == wbnb && path[i] == nano ? amounts[i - 1] * 1_000 : amounts[i - 1];
        }
    }
    function swapExactTokensForTokens(uint256 amountIn, uint256 minOut, address[] calldata path, address to, uint256 deadline) external returns (uint256 out) {
        require(block.timestamp <= deadline && path.length >= 2, "SWAP_ARGS");
        IERC20(path[0]).safeTransferFrom(msg.sender, address(this), amountIn);
        out = amountIn * 1_000;
        require(out >= minOut, "SLIPPAGE");
        IERC20(path[path.length - 1]).safeTransfer(to, out);
    }
}

contract MockMigrationReserveToken is ERC20 {
    bool public burnCompleted = false;
    address public immutable deployer;
    bool public controllerInitialized;
    constructor() ERC20("Mock NANO", "NANO") { deployer=msg.sender; _mint(msg.sender, 100_000_000_000 ether); }
    function initializeController(address controller) external {
        require(msg.sender==deployer && !controllerInitialized && controller.code.length>0,"DEPLOYER_ONLY");
        controllerInitialized=true;
        _transfer(deployer, controller, 95_000_000_000 ether);
        (bool ok,) = controller.call(abi.encodeWithSignature("initializeReserves()"));
        require(ok, "RESERVE_INITIALIZATION");
    }
}
