// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "./NanoDexFactory.sol";
import "./NanoDexPair.sol";
contract NanoDexRouter is ReentrancyGuard {
    using SafeERC20 for IERC20;
    NanoDexFactory public immutable factory;
    address public immutable WBNB;
    constructor(address f,address w) { require(f!=address(0)&&w!=address(0),"ARGS"); factory=NanoDexFactory(f); WBNB=w; }
    function addLiquidity(address a,address b,uint x,uint y,address to) external nonReentrant returns(uint liquidity) {
        address p=factory.getPair(a,b); if(p==address(0)) p=factory.createPair(a,b);
        IERC20(a).safeTransferFrom(msg.sender,p,x); IERC20(b).safeTransferFrom(msg.sender,p,y);
        liquidity=NanoDexPair(p).mint(to);
    }
    function swapExactTokensForTokens(uint amountIn,uint minOut,address[] calldata path,address to,uint deadline) external nonReentrant returns(uint amountOut) {
        require(block.timestamp<=deadline && path.length==2,"PATH");
        address p=factory.getPair(path[0],path[1]); require(p!=address(0),"PAIR");
        (uint112 r0,uint112 r1,)=NanoDexPair(p).getReserves();
        bool zero=path[0]==NanoDexPair(p).token0(); uint rin=zero?r0:r1; uint rout=zero?r1:r0;
        uint net=amountIn-amountIn*125/100000; amountOut=net*rout/(rin+net); require(amountOut>=minOut,"SLIPPAGE");
        IERC20(path[0]).safeTransferFrom(msg.sender,p,amountIn); NanoDexPair(p).swap(path[0],amountOut,to);
    }
}
