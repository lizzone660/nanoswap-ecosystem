// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";

interface INanoLiquidityExecutor {
    function swapBackAndBurnLP(address token, address pair, uint256 amount, address lpRecipient, uint16 maxImpactBps) external returns (uint256 lpBurned);
}
interface INanoTokenTreasuryFeeQueue { function notifyERC20Fee(address asset,uint256 amount) external; }
interface INanoTaxPair {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function getReserves() external view returns (uint112, uint112, uint32);
}

/// @custom:website https://nanoswapp.netlify.app
contract NanoToken is ERC20, Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    string public constant PLATFORM_URL = "https://nanoswapp.netlify.app";
    uint256 public constant INITIAL_SUPPLY = 100_000_000_000 ether;
    uint256 public constant DEVELOPER_ALLOCATION = 5_000_000_000 ether;
    uint256 public constant MIGRATION_ALLOCATION = 95_000_000_000 ether;
    uint256 public constant BURN_FLOOR = 8_000_000_000 ether;
    uint256 public constant MAX_TX = INITIAL_SUPPLY * 2 / 100;
    uint256 public constant MAX_WALLET = INITIAL_SUPPLY * 2 / 100;
    uint256 public constant BPS = 10_000;
    uint256 public constant DEX_TAX_BPS = 80;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    address public developerWallet;
    bool public developerWalletFinalized;
    address public treasury;
    address public migrationController;
    address public nanoSwapPair;
    address public autoLiquidityExecutor;
    bool public tradingLaunched;
    uint256 public tradingLaunchedAt;
    bool public postMigrationEnabled;
    bool public burnPhaseActive;
    bool public burnCompleted;
    uint256 public txCount;
    uint256 public constant BURN_INTERVAL = 150;
    uint256 public constant BURN_PER_INTERVAL = 500_000 ether;

    mapping(address => bool) public taxExempt;
    mapping(address => bool) public protocolContracts;
    mapping(address => bool) public cexWallets;
    mapping(address => bool) public externalDexPair;

    event MigrationControllerSet(address indexed controller, uint256 reserveTransferred);
    event DeveloperWalletSet(address indexed previousWallet,address indexed newWallet);
    event TradingLaunched(uint256 timestamp);
    event PostMigrationEnabled();
    event BurnPhaseChanged(bool active, uint256 totalSupply);
    event ExternalDexPairSet(address indexed pair, bool enabled);
    event AutoLiquidityExecutorSet(address indexed executor);
    event SwapbackProcessed(address indexed pair, uint256 tokenAmount, uint256 lpBurned);
    event VaultBurned(uint256 indexed txCount, uint256 amount, uint256 totalSupply);

    // The legacy second argument is retained for deployment-script compatibility; supply is fixed.
    constructor(address sink, uint256) ERC20("NanoSwap", "NANO") Ownable(msg.sender) {
        require(sink != address(0), "SINK");
        developerWallet = msg.sender;
        treasury = sink;
        taxExempt[msg.sender] = true;
        taxExempt[sink] = true;
        protocolContracts[msg.sender] = true;
        protocolContracts[sink] = true;
        _mint(msg.sender, DEVELOPER_ALLOCATION);
        _mint(address(this), MIGRATION_ALLOCATION);
    }

    function setDeveloperWallet(address wallet) external onlyOwner {
        require(!developerWalletFinalized && !tradingLaunched && wallet != address(0),"DEVELOPER_WALLET");
        address previous = developerWallet;
        developerWallet = wallet;
        developerWalletFinalized = true;
        emit DeveloperWalletSet(previous,wallet);
    }

    function setMigrationController(address controller) external onlyOwner {
        require(migrationController == address(0) && controller != address(0), "CONTROLLER_SET");
        migrationController = controller;
        protocolContracts[controller] = true;
        taxExempt[controller] = true;
        IERC20(address(this)).safeTransfer(controller, MIGRATION_ALLOCATION);
        // The controller atomically segregates 92B burn inventory from the 3B market reserve.
        if (controller.code.length > 0) {
            (bool initialized,) = controller.call(abi.encodeWithSignature("initializeReserves()"));
            require(initialized, "RESERVE_INITIALIZATION");
        }
        emit MigrationControllerSet(controller, MIGRATION_ALLOCATION);
    }

    function setTreasury(address sink) external onlyOwner {
        require(sink != address(0), "SINK");
        treasury = sink;
        protocolContracts[sink] = true;
        taxExempt[sink] = true;
    }

    function setTaxExempt(address account, bool value) external onlyOwner {
        require(account != address(0), "ACCOUNT");
        taxExempt[account] = value;
    }

    function setTaxExemptBatch(address[] calldata accounts, bool value) external onlyOwner {
        for (uint256 i; i < accounts.length; ++i) {
            require(accounts[i] != address(0), "ACCOUNT");
            taxExempt[accounts[i]] = value;
        }
    }

    function setExternalDexPair(address pair, bool enabled) external onlyOwner {
        require(pair != address(0), "PAIR");
        externalDexPair[pair] = enabled;
        if (enabled) {
            // A configured DEX pair must never inherit a generic protocol exemption.
            taxExempt[pair] = false;
            protocolContracts[pair] = false;
        }
        emit ExternalDexPairSet(pair, enabled);
    }

    function setNanoSwapPair(address pair) external onlyOwner {
        require(pair != address(0), "PAIR");
        nanoSwapPair = pair;
        protocolContracts[pair] = true;
        // DEX-pair precedence in _isExempt keeps this pair taxable despite its protocol flag.
        taxExempt[pair] = false;
    }

    function setProtocolContract(address account, bool enabled) external onlyOwner {
        require(account != address(0), "ACCOUNT");
        protocolContracts[account] = enabled;
        taxExempt[account] = enabled;
    }

    function setCexWallet(address account, bool enabled) external onlyOwner {
        require(account != address(0), "ACCOUNT");
        cexWallets[account] = enabled;
        taxExempt[account] = enabled;
    }

    function setTradingLaunched() external onlyOwner {
        require(!tradingLaunched, "ALREADY_LAUNCHED");
        tradingLaunched = true;
        tradingLaunchedAt = block.timestamp;
        emit TradingLaunched(block.timestamp);
    }

    function enablePostMigration() external {
        require(msg.sender == migrationController && migrationController != address(0), "CONTROLLER_ONLY");
        require(!postMigrationEnabled, "ALREADY_MIGRATED");
        postMigrationEnabled = true;
        emit PostMigrationEnabled();
    }

    function setBurnPhaseActive(bool active) external {
        require(msg.sender == migrationController && migrationController != address(0), "CONTROLLER_ONLY");
        require(!active || postMigrationEnabled, "NOT_MIGRATED");
        burnPhaseActive = active && !burnCompleted && totalSupply() > BURN_FLOOR;
        emit BurnPhaseChanged(burnPhaseActive, totalSupply());
    }

    function setAutoLiquidityExecutor(address executor) external onlyOwner {
        require(executor != address(0) && executor.code.length > 0, "EXECUTOR");
        autoLiquidityExecutor = executor;
        emit AutoLiquidityExecutorSet(executor);
    }

    // Permissionless execution; every individual swapback is capped at 0.25% of the token-side reserve.
    function processAutoLiquidity(address pair, uint256 amount) external nonReentrant returns (uint256 lpBurned) {
        require(autoLiquidityExecutor != address(0) && pair != address(0) && amount > 0, "SWAPBACK_ARGS");
        INanoTaxPair p = INanoTaxPair(pair);
        address t0 = p.token0();
        require(t0 == address(this) || p.token1() == address(this), "NOT_NANO_PAIR");
        (uint112 r0, uint112 r1,) = p.getReserves();
        uint256 reserve = t0 == address(this) ? uint256(r0) : uint256(r1);
        require(amount <= Math.mulDiv(reserve, 25, BPS), "SWAPBACK_IMPACT");
        IERC20(address(this)).forceApprove(autoLiquidityExecutor, amount);
        lpBurned = INanoLiquidityExecutor(autoLiquidityExecutor).swapBackAndBurnLP(address(this), pair, amount, DEAD, 25);
        IERC20(address(this)).forceApprove(autoLiquidityExecutor, 0);
        require(lpBurned > 0, "LP_NOT_BURNED");
        emit SwapbackProcessed(pair, amount, lpBurned);
    }

    function _isExempt(address account) private view returns (bool) {
        // DEX pairs are taxable even if another configuration path marked them as protocol contracts.
        if (account == nanoSwapPair || externalDexPair[account]) return false;
        return account == address(0) || account == developerWallet || account == migrationController ||
            account == treasury || taxExempt[account] || protocolContracts[account] || cexWallets[account];
    }

    function _update(address from, address to, uint256 value) internal override {
        bool exempt = _isExempt(from) || _isExempt(to);
        // Enforce permanently after launch; exempt senders do not exempt public recipients from wallet caps.
        if (tradingLaunched && from != address(0) && to != address(0)) {
            if (!_isExempt(from) && !_isExempt(to)) require(value <= MAX_TX, "MAX_TX");
            if (!_isExempt(to) && to.code.length == 0) require(balanceOf(to) + value <= MAX_WALLET, "MAX_WALLET");
        }

        bool dexActivity = externalDexPair[from] || externalDexPair[to] ||
            from == nanoSwapPair || to == nanoSwapPair;
        if (dexActivity && from != address(0) && to != address(0) && !exempt) {
            // One universal 0.8% tax on DEX buys and sells across NanoSwap, PancakeSwap and Biswap.
            uint256 protocolTax = Math.mulDiv(value, DEX_TAX_BPS, BPS);
            if (protocolTax > 0) {
                super._update(from, treasury, protocolTax);
                if (treasury.code.length > 0) {
                    try INanoTokenTreasuryFeeQueue(treasury).notifyERC20Fee(address(this),protocolTax) {} catch {}
                }
            }
            value -= protocolTax;
        }
        super._update(from, to, value);

        if (dexActivity && from != address(0) && to != address(0) && value > 0 &&
            postMigrationEnabled && !burnCompleted) {
            ++txCount;
            if (txCount % BURN_INTERVAL == 0 && totalSupply() > BURN_FLOOR) {
                uint256 remaining = totalSupply() - BURN_FLOOR;
                uint256 burnAmount = remaining < BURN_PER_INTERVAL ? remaining : BURN_PER_INTERVAL;
                require(migrationController != address(0) && balanceOf(migrationController) >= burnAmount, "VAULT_BURN_INVENTORY");
                _burn(migrationController, burnAmount);
                emit VaultBurned(txCount, burnAmount, totalSupply());
                if (totalSupply() == BURN_FLOOR) {
                    burnCompleted = true;
                    burnPhaseActive = false;
                    emit BurnPhaseChanged(false, BURN_FLOOR);
                    if (migrationController.code.length > 0) {
                        (bool notified,) = migrationController.call(abi.encodeWithSignature("onBurnCompleted()"));
                        require(notified, "REWARD_VAULT_NOTIFY");
                    }
                }
            }
        }
    }
}
