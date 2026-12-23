// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
library NanoDexLibrary {
    // Updated by scripts/computeInitHash.js from the exact compiled NanoDexPair creation bytecode.
    bytes32 internal constant INIT_CODE_HASH = 0x4660ea8e1ff20f8669cd148ca5852c36febdcf15189fac45dd270a372177e2e5;
    function sortTokens(address a,address b) internal pure returns(address x,address y) {
        require(a!=b && a!=address(0) && b!=address(0),"TOKENS"); return a<b?(a,b):(b,a);
    }
    function pairFor(address factory,address a,address b) internal pure returns(address pair) {
        (address x,address y)=sortTokens(a,b);
        pair=address(uint160(uint(keccak256(abi.encodePacked(hex"ff",factory,keccak256(abi.encodePacked(x,y)),INIT_CODE_HASH)))));
    }
    function getAmountOut(uint amountIn,uint reserveIn,uint reserveOut,uint feeBps) internal pure returns(uint) {
        require(amountIn>0 && reserveIn>0 && reserveOut>0 && feeBps<=10,"LIQUIDITY_OR_FEE");
        uint net=amountIn*(10_000-feeBps)/10_000; return net*reserveOut/(reserveIn+net);
    }
}
