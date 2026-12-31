require("@nomicfoundation/hardhat-toolbox");
// Explicitly register Chai matchers for revert and BigInt assertions in every Hardhat test process.
require("@nomicfoundation/hardhat-chai-matchers");
// Explicitly register Chai matchers for revert and BigInt assertions in every Hardhat test process.
require("@nomicfoundation/hardhat-chai-matchers");
require("dotenv").config();
const key=process.env.PRIVATE_KEY||"";
const accounts=[key,process.env.PRIVATE_KEY_2].filter(Boolean);
const forkUrl=process.env.BSC_FORK_URL||process.env.BSC_MAINNET_RPC_URL||"";
const localRpcUrl=process.env.HARDHAT_LOCAL_RPC_URL||"http://127.0.0.1:8545";
module.exports={
 solidity:{version:"0.8.26",settings:{optimizer:{enabled:true,runs:200},viaIR:true,evmVersion:"cancun"}},
 networks:{
  hardhat:{chainId:forkUrl?56:31337},
  localhost:{url:localRpcUrl,chainId:forkUrl?56:31337,...(accounts.length?{accounts}:{})},
  bscTestnet:{url:process.env.BSC_TESTNET_RPC_URL||"https://data-seed-prebsc-1-s1.binance.org:8545",chainId:97,accounts},
  bscMainnet:{url:process.env.BSC_MAINNET_RPC_URL||"https://bsc-dataseed.binance.org",chainId:56,accounts}
 },
 etherscan:{apiKey:{bscTestnet:process.env.BSCSCAN_API_KEY||"",bscMainnet:process.env.BSCSCAN_API_KEY||""},customChains:[
  {network:"bscTestnet",chainId:97,urls:{apiURL:"https://api-testnet.bscscan.com/api",browserURL:"https://testnet.bscscan.com"}},
  {network:"bscMainnet",chainId:56,urls:{apiURL:"https://api.bscscan.com/api",browserURL:"https://bscscan.com"}}
 ]}
};
