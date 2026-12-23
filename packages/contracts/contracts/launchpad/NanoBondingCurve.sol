// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

contract NanoCurveToken is ERC20 {
    address public immutable creator;
    uint16 public immutable buyTaxBps;
    uint16 public immutable sellTaxBps;
    uint256 public immutable maxWallet;
    constructor(string memory n,string memory s,uint256 supply,address c,uint16 bt,uint16 st,uint256 mw) ERC20(n,s) {
        require(bt<=1000&&st<=1000,"TAX_LIMIT"); creator=c; buyTaxBps=bt; sellTaxBps=st; maxWallet=mw; _mint(c,supply);
    }
}
contract NanoBondingCurve is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    uint256 public constant BPS=10_000;
    address public treasury;
    address public immutable wrappedNative;
    uint256 public curveFeeBps;
    uint256 public targetWei;
    uint256 public reserveWei;
    address public token;
    bool public graduated;
    event Bought(address indexed buyer,uint256 bnbIn,uint256 tokensOut);
    event Sold(address indexed seller,uint256 tokensIn,uint256 bnbOut);
    constructor(address sink,address wbnb,uint256 target,uint256 feeBps) Ownable(msg.sender) {
        require(sink!=address(0)&&wbnb!=address(0)&&target>0&&feeBps<=50,"ARGS"); treasury=sink; wrappedNative=wbnb; targetWei=target; curveFeeBps=feeBps;
    }
    function bindToken(address t) external onlyOwner { require(token==address(0)&&t!=address(0),"BOUND"); token=t; }
    function quoteBuy(uint256 bnb) public view returns(uint256) {
        uint256 supply=IERC20(token).totalSupply(); uint256 virtualBase=1e18+supply;
        return bnb*1e18/virtualBase;
    }
    function buy(uint256 minOut) external payable nonReentrant returns(uint256 out) { return _buy(msg.sender,minOut); }
    function buyFor(address receiver,uint256 minOut) external payable nonReentrant returns(uint256 out) {
        require(receiver!=address(0),"RECEIVER"); return _buy(receiver,minOut);
    }
    function _buy(address receiver,uint256 minOut) private returns(uint256 out) {
        require(!graduated&&token!=address(0)&&msg.value>0,"STATE");
        uint256 fee=msg.value*curveFeeBps/BPS; if(fee>0) payable(treasury).transfer(fee);
        uint256 net=msg.value-fee; out=quoteBuy(net); require(out>=minOut,"SLIPPAGE");
        require(IERC20(token).balanceOf(address(this))>=out,"CURVE_INVENTORY");
        reserveWei+=net; IERC20(token).safeTransfer(receiver,out); emit Bought(receiver,msg.value,out);
        if(reserveWei>=targetWei) graduated=true;
    }
    function sell(uint256 amount,uint256 minBnb) external nonReentrant returns(uint256 out) {
        require(!graduated&&amount>0,"STATE");
        uint256 gross=amount*(1e18+IERC20(token).totalSupply())/1e18;
        uint256 fee=gross*curveFeeBps/BPS; out=gross-fee; require(out>=minBnb&&out<=address(this).balance,"SLIPPAGE");
        IERC20(token).safeTransferFrom(msg.sender,address(this),amount); reserveWei-=out;
        if(fee>0) payable(treasury).transfer(fee); payable(msg.sender).transfer(out); emit Sold(msg.sender,amount,out);
    }
    receive() external payable {}
}
