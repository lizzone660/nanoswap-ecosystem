// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface INanoV3Treasury { function notifyFee(address asset,uint256 amount) external; }
interface INanoV3FlashBorrower { function onNanoV3FlashLoan(address initiator,address token,uint256 amount,uint256 fee,bytes calldata data) external returns(bytes32); }

/// @notice WBNB-quoted singleton pool prototype. Pools share one storage/settlement contract.
contract NanoV3SingletonPool is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    uint256 public constant FEE_DENOMINATOR = 1_000_000;
    uint24 public constant STABLE_FEE = 50;    // 0.005%
    uint24 public constant STANDARD_FEE = 250; // 0.025%
    uint24 public constant VOLATILE_FEE = 1200;// 0.12%
    uint24 public constant FLASH_FEE = 200;    // 0.02%
    bytes32 public constant CALLBACK_SUCCESS = keccak256("NanoV3FlashLoan.success");

    struct Pool { address token; uint112 wbnbReserve; uint112 tokenReserve; uint24 fee; uint24 volatilityFee; bool enabled; }
    address public immutable wbnb;
    address public immutable treasury;
    uint256 public nextPoolId = 1;
    mapping(uint256 => Pool) public pools;
    mapping(address => bool) public hooks;
    mapping(address => bool) public jitProviders;
    address private _activeFlashBorrower;

    event PoolCreated(uint256 indexed poolId,address indexed token,uint24 fee);
    event LiquidityAdded(uint256 indexed poolId,address indexed provider,uint256 wbnbAmount,uint256 tokenAmount);
    event Swap(uint256 indexed poolId,address indexed sender,address indexed recipient,bool wbnbForToken,uint256 amountIn,uint256 amountOut,uint256 fee);
    event FlashLoan(address indexed receiver,address indexed token,uint256 amount,uint256 fee);
    event HookSet(address indexed hook,bool enabled);
    event JitLiquidity(address indexed provider,uint256 indexed poolId,uint256 wbnbAmount,uint256 tokenAmount);

    constructor(address wrapped,address feeTreasury) Ownable(msg.sender) {
        require(wrapped.code.length>0 && feeTreasury.code.length>0,"CONFIG");
        wbnb=wrapped; treasury=feeTreasury;
    }
    function createPool(address token,uint24 fee) external onlyOwner returns(uint256 id) {
        require(token!=address(0) && token!=wbnb && token.code.length>0,"TOKEN");
        require(fee==STABLE_FEE || fee==STANDARD_FEE || fee==VOLATILE_FEE,"FEE");
        id=nextPoolId++; pools[id].token=token; pools[id].fee=fee; pools[id].enabled=true;
        emit PoolCreated(id,token,fee);
    }
    function addLiquidity(uint256 id,uint256 wbnbAmount,uint256 tokenAmount) external nonReentrant {
        Pool storage p=pools[id]; require(p.enabled && wbnbAmount>0 && tokenAmount>0,"POOL");
        require(uint256(p.wbnbReserve)+wbnbAmount<=type(uint112).max && uint256(p.tokenReserve)+tokenAmount<=type(uint112).max,"RESERVE");
        IERC20(wbnb).safeTransferFrom(msg.sender,address(this),wbnbAmount);
        IERC20(p.token).safeTransferFrom(msg.sender,address(this),tokenAmount);
        p.wbnbReserve+=uint112(wbnbAmount); p.tokenReserve+=uint112(tokenAmount);
        emit LiquidityAdded(id,msg.sender,wbnbAmount,tokenAmount);
    }
    function setHook(address hook,bool enabled) external onlyOwner { require(hook!=address(0),"HOOK"); hooks[hook]=enabled; emit HookSet(hook,enabled); }
    function setJitProvider(address provider,bool enabled) external onlyOwner { jitProviders[provider]=enabled; }
    function setDynamicFee(uint256 id,uint24 extra) external {
        require(hooks[msg.sender] && extra<=5000,"HOOK_ONLY"); pools[id].volatilityFee=extra;
    }
    function jitAddLiquidity(uint256 id,uint256 wbnbAmount,uint256 tokenAmount) external nonReentrant {
        require(jitProviders[msg.sender],"JIT_ONLY"); Pool storage p=pools[id]; require(p.enabled,"POOL");
        IERC20(wbnb).safeTransferFrom(msg.sender,address(this),wbnbAmount);
        IERC20(p.token).safeTransferFrom(msg.sender,address(this),tokenAmount);
        p.wbnbReserve+=uint112(wbnbAmount); p.tokenReserve+=uint112(tokenAmount);
        emit JitLiquidity(msg.sender,id,wbnbAmount,tokenAmount);
    }
    function swapExactInput(uint256 id,bool wbnbForToken,uint256 amountIn,uint256 minOut,address recipient) public nonReentrant returns(uint256 amountOut) {
        amountOut=_swap(id,wbnbForToken,amountIn,minOut,recipient);
    }
    function multiHopSwap(uint256[] calldata poolIds,bool[] calldata directions,uint256 amountIn,uint256 minOut,address recipient) external nonReentrant returns(uint256 amountOut) {
        require(poolIds.length>=2 && poolIds.length==directions.length && amountIn>0 && recipient!=address(0),"ROUTE");
        address currentToken=wbnb; uint256 running=amountIn;
        for(uint256 i;i<poolIds.length;i++){
            Pool storage p=pools[poolIds[i]]; require(p.enabled,"POOL");
            bool wbnbForToken=directions[i];
            address expectedIn=wbnbForToken?wbnb:p.token;
            require(currentToken==expectedIn,"PATH");
            uint256 reserveIn=wbnbForToken?p.wbnbReserve:p.tokenReserve;
            uint256 reserveOut=wbnbForToken?p.tokenReserve:p.wbnbReserve;
            require(reserveIn>0&&reserveOut>0,"LIQUIDITY");
            uint256 rate=uint256(p.fee)+p.volatilityFee; uint256 fee;
            if(wbnbForToken){
                fee=running*rate/FEE_DENOMINATOR; uint256 net=running-fee;
                amountOut=net*reserveOut/(reserveIn+net);
                require(amountOut>0&&amountOut<reserveOut,"OUTPUT");
                p.wbnbReserve+=uint112(net);p.tokenReserve-=uint112(amountOut);
            }else{
                uint256 gross=running*reserveOut/(reserveIn+running);
                fee=gross*rate/FEE_DENOMINATOR;amountOut=gross-fee;
                require(amountOut>0&&gross<reserveOut,"OUTPUT");
                p.tokenReserve+=uint112(running);p.wbnbReserve-=uint112(gross);
            }
            if(i==0) IERC20(currentToken).safeTransferFrom(msg.sender,address(this),running);
            if(fee>0){IERC20(wbnb).safeTransfer(treasury,fee);INanoV3Treasury(treasury).notifyFee(wbnb,fee);}
            address outputToken=wbnbForToken?p.token:wbnb;
            if(i+1==poolIds.length) IERC20(outputToken).safeTransfer(recipient,amountOut);
            else IERC20(outputToken).safeTransfer(address(this),amountOut);
            emit Swap(poolIds[i],msg.sender,recipient,wbnbForToken,running,amountOut,fee);
            currentToken=outputToken;running=amountOut;
        }
        require(amountOut>=minOut,"SLIPPAGE");
    }

    function _swap(uint256 id,bool wbnbForToken,uint256 amountIn,uint256 minOut,address recipient) internal returns(uint256 amountOut) {
        Pool storage p=pools[id]; require(p.enabled && amountIn>0 && recipient!=address(0),"SWAP");
        uint256 reserveIn=wbnbForToken?p.wbnbReserve:p.tokenReserve;
        uint256 reserveOut=wbnbForToken?p.tokenReserve:p.wbnbReserve;
        require(reserveIn>0 && reserveOut>0,"LIQUIDITY");
        uint256 feeRate=uint256(p.fee)+p.volatilityFee;
        uint256 fee;
        if(wbnbForToken){
            fee=amountIn*feeRate/FEE_DENOMINATOR;
            uint256 net=amountIn-fee;
            amountOut=net*reserveOut/(reserveIn+net);
            require(amountOut>=minOut && amountOut>0 && amountOut<reserveOut,"SLIPPAGE");
            IERC20(wbnb).safeTransferFrom(msg.sender,address(this),amountIn);
            p.wbnbReserve+=uint112(net); p.tokenReserve-=uint112(amountOut);
            IERC20(p.token).safeTransfer(recipient,amountOut);
        } else {
            uint256 grossOut=amountIn*reserveOut/(reserveIn+amountIn);
            fee=grossOut*feeRate/FEE_DENOMINATOR;
            amountOut=grossOut-fee;
            require(amountOut>=minOut && amountOut>0 && grossOut<reserveOut,"SLIPPAGE");
            IERC20(p.token).safeTransferFrom(msg.sender,address(this),amountIn);
            p.tokenReserve+=uint112(amountIn); p.wbnbReserve-=uint112(grossOut);
            IERC20(wbnb).safeTransfer(recipient,amountOut);
        }
        if(fee>0){ IERC20(wbnb).safeTransfer(treasury,fee); INanoV3Treasury(treasury).notifyFee(wbnb,fee); }
        emit Swap(id,msg.sender,recipient,wbnbForToken,amountIn,amountOut,fee);
    }
    function multicall(bytes[] calldata calls) external payable returns(bytes[] memory results) {
        results=new bytes[](calls.length);
        for(uint256 i;i<calls.length;i++){ (bool ok,bytes memory ret)=address(this).delegatecall(calls[i]); require(ok,"BATCH_CALL"); results[i]=ret; }
    }
    /// @notice Swap entry point available only to the active flash borrower during its callback.
    /// @dev The flashLoan nonReentrant lock remains held throughout the callback. No other
    ///      state-changing pool entry point can be re-entered while this context is active.
    function flashContextSwapExactInput(uint256 id,bool wbnbForToken,uint256 amountIn,uint256 minOut,address recipient) external returns(uint256 amountOut) {
        require(_activeFlashBorrower != address(0) && msg.sender == _activeFlashBorrower,"FLASH_CONTEXT_ONLY");
        amountOut = _swap(id,wbnbForToken,amountIn,minOut,recipient);
    }

    function flashLoan(address receiver,address token,uint256 amount,bytes calldata data) external nonReentrant {
        require(receiver.code.length>0 && (token==wbnb),"FLASH_ASSET");
        uint256 beforeBal=IERC20(token).balanceOf(address(this)); require(amount>0 && amount<=beforeBal,"LIQUIDITY");
        require(_activeFlashBorrower == address(0),"FLASH_ACTIVE");
        uint256 fee=amount*FLASH_FEE/FEE_DENOMINATOR;
        _activeFlashBorrower = receiver;
        IERC20(token).safeTransfer(receiver,amount);
        require(INanoV3FlashBorrower(receiver).onNanoV3FlashLoan(msg.sender,token,amount,fee,data)==CALLBACK_SUCCESS,"CALLBACK");
        require(_activeFlashBorrower == receiver,"FLASH_CONTEXT");
        require(IERC20(token).balanceOf(address(this))>=beforeBal+fee,"NOT_REPAID");
        _activeFlashBorrower = address(0);
        if(fee>0){ IERC20(token).safeTransfer(treasury,fee); INanoV3Treasury(treasury).notifyFee(token,fee); }
        emit FlashLoan(receiver,token,amount,fee);
    }
    function poolState(uint256 id) external view returns(Pool memory){return pools[id];}
}