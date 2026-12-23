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
        require(sink!=address(0),"SINK"); treasury=sink;
        excludeFromTax[msg.sender]=true; excludeFromTax[sink]=true; _mint(msg.sender,supply);
    }
    function setTreasury(address sink) external onlyOwner {
        require(sink!=address(0),"SINK");
        excludeFromTax[treasury]=false; treasury=sink; excludeFromTax[sink]=true;
        emit TaxExemption(sink,true);
    }
    function setTaxExempt(address account,bool value) external onlyOwner {
        require(account!=address(0),"ACCOUNT");
        require(value || (account!=owner() && account!=treasury),"CORE_EXEMPTION_REQUIRED");
        excludeFromTax[account]=value; emit TaxExemption(account,value);
    }
    function setTaxExemptBatch(address[] calldata accounts,bool value) external onlyOwner {
        for(uint256 i;i<accounts.length;i++) {
            require(accounts[i]!=address(0),"ACCOUNT");
            require(value || (accounts[i]!=owner() && accounts[i]!=treasury),"CORE_EXEMPTION_REQUIRED");
            excludeFromTax[accounts[i]]=value; emit TaxExemption(accounts[i],value);
        }
    }
    // Only the two owner-verified PancakeSwap/Biswap pair addresses should be enabled here.
    function setExternalDexPair(address pair,bool value) external onlyOwner {
        require(pair!=address(0),"PAIR"); externalDexPair[pair]=value; emit ExternalPairSet(pair,value);
    }
    function setExternalDexPairs(address pancakePair,address biswapPair) external onlyOwner {
        require(pancakePair!=address(0)&&biswapPair!=address(0)&&pancakePair!=biswapPair,"PAIRS");
        externalDexPair[pancakePair]=true; externalDexPair[biswapPair]=true;
        emit ExternalPairSet(pancakePair,true); emit ExternalPairSet(biswapPair,true);
    }
    function _transferOwnership(address newOwner) internal override {
        super._transferOwnership(newOwner);
        if(newOwner!=address(0)) { excludeFromTax[newOwner]=true; emit TaxExemption(newOwner,true); }
    }
    function _update(address from,address to,uint256 value) internal override {
        bool pairTransfer=externalDexPair[from] || externalDexPair[to];
        bool taxed=pairTransfer && from!=address(0) && to!=address(0) && !excludeFromTax[from] && !excludeFromTax[to];
        if(taxed) {
            uint256 tax=value*EXTERNAL_TAX_BPS/10_000;
            if(tax!=0) super._update(from,treasury,tax);
            super._update(from,to,value-tax);
        } else super._update(from,to,value);
    }
}
