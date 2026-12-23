// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
contract NanoToken is ERC20, Ownable {
    uint256 public constant EXTERNAL_TAX_BPS=100;
    address public treasury;
    mapping(address=>bool) public excludeFromTax;
    mapping(address=>bool) public externalDexPair;
    event TaxExemption(address indexed account,bool excluded);
    event ExternalPairSet(address indexed pair,bool enabled);
    constructor(address sink,uint256 supply) ERC20("NanoSwap","NANO") Ownable(msg.sender) {
        require(sink!=address(0),"SINK"); treasury=sink; excludeFromTax[msg.sender]=true; excludeFromTax[sink]=true; _mint(msg.sender,supply);
    }
    function setTreasury(address sink) external onlyOwner { require(sink!=address(0),"SINK"); treasury=sink; excludeFromTax[sink]=true; }
    function setTaxExempt(address account,bool value) external onlyOwner { excludeFromTax[account]=value; emit TaxExemption(account,value); }
    function setExternalDexPair(address pair,bool value) external onlyOwner { require(pair!=address(0),"PAIR"); externalDexPair[pair]=value; emit ExternalPairSet(pair,value); }
    function _update(address from,address to,uint256 value) internal override {
        bool taxed=(externalDexPair[from] || externalDexPair[to]) && !excludeFromTax[from] && !excludeFromTax[to];
        if(taxed && from!=address(0) && to!=address(0)) {
            uint256 tax=value*EXTERNAL_TAX_BPS/10_000;
            if(tax>0) super._update(from,treasury,tax);
            super._update(from,to,value-tax);
        } else super._update(from,to,value);
    }
}
