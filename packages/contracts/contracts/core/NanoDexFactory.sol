// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "./NanoDexPair.sol";
contract NanoDexFactory {
    address public owner;
    address public treasury;
    mapping(address=>mapping(address=>address)) public getPair;
    address[] public allPairs;
    event PairCreated(address indexed token0,address indexed token1,address pair,uint index);
    constructor(address sink) { require(sink!=address(0),"SINK"); owner=msg.sender; treasury=sink; }
    function setTreasury(address sink) external { require(msg.sender==owner && sink!=address(0),"AUTH"); treasury=sink; }
    function createPair(address a,address b) external returns(address pair) {
        require(a!=b && a!=address(0) && b!=address(0),"TOKENS");
        (address x,address y)=a<b?(a,b):(b,a); require(getPair[x][y]==address(0),"EXISTS");
        bytes32 salt=keccak256(abi.encodePacked(x,y));
        pair=address(new NanoDexPair{salt:salt}()); NanoDexPair(pair).initialize(x,y,treasury);
        getPair[x][y]=pair; getPair[y][x]=pair; allPairs.push(pair); emit PairCreated(x,y,pair,allPairs.length);
    }
    function allPairsLength() external view returns(uint){return allPairs.length;}
}
