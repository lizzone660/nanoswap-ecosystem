// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "./NanoDexFactory.sol";
import "./NanoDexPair.sol";
interface IRouterWBNB { function deposit() external payable; function withdraw(uint256) external; }
contract NanoDexRouter is ReentrancyGuard {
 using SafeERC20 for IERC20;
 NanoDexFactory public immutable factory;
 address public immutable WBNB;
 constructor(address f,address w){require(f!=address(0)&&w!=address(0),"ARGS");factory=NanoDexFactory(f);WBNB=w;}
 function addLiquidity(address a,address b,uint x,uint y,address to) external nonReentrant returns(uint l){address p=factory.getPair(a,b);if(p==address(0))p=factory.createPair(a,b);IERC20(a).safeTransferFrom(msg.sender,p,x);IERC20(b).safeTransferFrom(msg.sender,p,y);l=NanoDexPair(p).mint(to);}
 function getAmountsOut(uint amountIn,address[] calldata path) external view returns(uint[] memory amounts){return _getAmountsOut(amountIn,path);}
 function swapExactTokensForTokens(uint amountIn,uint minOut,address[] calldata path,address to,uint deadline) external nonReentrant returns(uint out){require(block.timestamp<=deadline&&to!=address(0),"DEADLINE");uint[] memory amounts=_getAmountsOut(amountIn,path);out=amounts[amounts.length-1];require(out>=minOut,"SLIPPAGE");IERC20(path[0]).safeTransferFrom(msg.sender,factory.getPair(path[0],path[1]),amountIn);_swap(amounts,path,to);}
 function swapExactETHForTokens(uint minOut,address[] calldata path,address to,uint deadline) external payable nonReentrant returns(uint[] memory amounts){require(block.timestamp<=deadline&&msg.value>0&&path.length>=2&&path[0]==WBNB&&to!=address(0),"PATH");amounts=_getAmountsOut(msg.value,path);require(amounts[amounts.length-1]>=minOut,"SLIPPAGE");IRouterWBNB(WBNB).deposit{value:msg.value}();IERC20(WBNB).safeTransfer(factory.getPair(path[0],path[1]),msg.value);_swap(amounts,path,to);}
 function swapExactTokensForETH(uint amountIn,uint minOut,address[] calldata path,address to,uint deadline) external nonReentrant returns(uint out){require(block.timestamp<=deadline&&path.length>=2&&path[path.length-1]==WBNB&&to!=address(0),"PATH");uint[] memory amounts=_getAmountsOut(amountIn,path);out=amounts[amounts.length-1];require(out>=minOut,"SLIPPAGE");IERC20(path[0]).safeTransferFrom(msg.sender,factory.getPair(path[0],path[1]),amountIn);_swap(amounts,path,address(this));IRouterWBNB(WBNB).withdraw(out);(bool ok,)=payable(to).call{value:out}("");require(ok,"ETH_TRANSFER");}
 function _getAmountsOut(uint amountIn,address[] calldata path) private view returns(uint[] memory amounts){require(path.length>=2&&path.length<=11&&amountIn>0,"PATH");amounts=new uint[](path.length);amounts[0]=amountIn;for(uint i;i<path.length-1;i++){require(path[i]!=address(0)&&path[i+1]!=address(0)&&path[i]!=path[i+1],"TOKENS");address p=factory.getPair(path[i],path[i+1]);require(p!=address(0),"PAIR");(uint112 r0,uint112 r1,)=NanoDexPair(p).getReserves();bool z=path[i]==NanoDexPair(p).token0();uint ri=z?r0:r1;uint ro=z?r1:r0;uint fee=NanoDexPair(p).swapFeeBps();uint net=amounts[i]*(10000-fee)/10000;require(ri>0&&ro>0&&net>0,"LIQUIDITY");amounts[i+1]=net*ro/(ri+net);require(amounts[i+1]>0,"ZERO_OUT");}}
 function _swap(uint[] memory amounts,address[] calldata path,address to) private {for(uint i;i<path.length-1;i++){address input=path[i];address output=path[i+1];address pair=factory.getPair(input,output);address recipient=i<path.length-2?factory.getPair(output,path[i+2]):to;bool zero=input==NanoDexPair(pair).token0();NanoDexPair(pair).swap(input,amounts[i+1],recipient);zero;}}
 receive() external payable{}
}