// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "./NanoBondingCurve.sol";
contract NanoLaunchpad is Ownable, ReentrancyGuard {
    uint256 public constant PROMO_COUNT=250;
    uint256 public constant FREE_PER_WALLET=2;
    uint256 public creationFeeWei=1e15; // placeholder until a live BNB/USD oracle is integrated
    uint256 public minimumDevBuyWei=1e15; // placeholder, not a USD-pegged amount
    uint256 public migrationPromoFeeWei=5e15;
    uint256 public migrationPaidFeeWei=5e17;
    address public treasury;
    address public immutable wbnb;
    uint256 public totalCreated;
    mapping(address=>uint256) public freeCreated;
    address[] public curves;
    event CurveCreated(address indexed creator,address indexed token,address curve,uint256 index);
    constructor(address sink,address wrapped) Ownable(msg.sender) { require(sink!=address(0)&&wrapped!=address(0),"ARGS"); treasury=sink; wbnb=wrapped; }
    function configureFees(uint256 createFee,uint256 minBuy,uint256 promoMigration,uint256 paidMigration) external onlyOwner {
        creationFeeWei=createFee; minimumDevBuyWei=minBuy; migrationPromoFeeWei=promoMigration; migrationPaidFeeWei=paidMigration;
    }
    function createToken(string calldata name_,string calldata symbol_,uint256 supply,uint256 target,uint16 buyTax,uint16 sellTax,uint256 maxWallet,uint256 curveFeeBps) external payable nonReentrant returns(address token,address curve) {
        bool promo=totalCreated<PROMO_COUNT;
        bool admin=msg.sender==owner();
        if(promo&&!admin) { require(freeCreated[msg.sender]<FREE_PER_WALLET,"FREE_LIMIT"); require(msg.value>=minimumDevBuyWei,"DEV_BUY"); freeCreated[msg.sender]++; }
        else if(!admin) require(msg.value>=creationFeeWei+minimumDevBuyWei,"FEE_AND_BUY");
        uint256 fee=(!promo&&!admin)?creationFeeWei:0; if(fee>0) payable(treasury).transfer(fee);
        NanoCurveToken t=new NanoCurveToken(name_,symbol_,supply,address(this),buyTax,sellTax,maxWallet);
        NanoBondingCurve c=new NanoBondingCurve(treasury,wbnb,target,promo?0:curveFeeBps);
        c.bindToken(address(t));
        require(IERC20(address(t)).transfer(address(c),supply),"SEED");
        token=address(t); curve=address(c); curves.push(curve); totalCreated++;
        uint256 devBuy=msg.value-fee;
        if(devBuy>0) c.buyFor{value:devBuy}(msg.sender,0);
        emit CurveCreated(msg.sender,token,curve,totalCreated);
    }
    function curveCount() external view returns(uint256){return curves.length;}
}
