// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "./NanoDexPair.sol";
contract NanoDexFactory{
 address public owner;address public treasury;mapping(address=>mapping(address=>address)) public getPair;address[] public allPairs;mapping(address=>bool) public stablecoin;mapping(address=>bool) public traderExempt;address[] private exemptTraders;mapping(address=>bool) private traderRegistered;
 event PairCreated(address indexed token0,address indexed token1,address pair,uint index,uint16 feeBps);event StablecoinSet(address indexed token,bool enabled);
 constructor(address sink){require(sink!=address(0),"SINK");owner=msg.sender;treasury=sink;}
 function setTreasury(address sink) external{require(msg.sender==owner&&sink!=address(0),"AUTH");treasury=sink;}
 function setStablecoin(address token,bool enabled) external{require(msg.sender==owner&&token!=address(0),"AUTH");stablecoin[token]=enabled;emit StablecoinSet(token,enabled);}
 function createPair(address a,address b) external returns(address pair){require(a!=b&&a!=address(0)&&b!=address(0),"TOKENS");(address x,address y)=a<b?(a,b):(b,a);require(getPair[x][y]==address(0),"EXISTS");uint16 fee=(stablecoin[x]&&stablecoin[y])?0:10;bytes32 salt=keccak256(abi.encodePacked(x,y));pair=address(new NanoDexPair{salt:salt}());NanoDexPair(pair).initialize(x,y,treasury,fee);for(uint256 i;i<exemptTraders.length;i++){address who=exemptTraders[i];NanoDexPair(pair).setTraderExempt(who,traderExempt[who]);}getPair[x][y]=pair;getPair[y][x]=pair;allPairs.push(pair);emit PairCreated(x,y,pair,allPairs.length,fee);}
 function setPairFeeExempt(address pair,address account,bool enabled) external{require(msg.sender==owner&&pair!=address(0)&&account!=address(0),"AUTH");NanoDexPair p=NanoDexPair(pair);require(p.factory()==address(this),"PAIR");p.setFeeExempt(account,enabled);}
 function setTraderExempt(address account,bool enabled) external{require(msg.sender==owner&&account!=address(0),"AUTH");traderExempt[account]=enabled;if(enabled&&!traderRegistered[account]){traderRegistered[account]=true;exemptTraders.push(account);}}
 function setPairTraderExempt(address pair,address account,bool enabled) external{require(msg.sender==owner&&pair!=address(0)&&account!=address(0),"AUTH");NanoDexPair p=NanoDexPair(pair);require(p.factory()==address(this),"PAIR");p.setTraderExempt(account,enabled);}
 function transferOwnership(address nextOwner) external{require(msg.sender==owner&&nextOwner!=address(0),"AUTH");address previous=owner;owner=nextOwner;emit OwnershipTransferred(previous,nextOwner);}
 event OwnershipTransferred(address indexed previousOwner,address indexed newOwner);
 function allPairsLength() external view returns(uint){return allPairs.length;}
}