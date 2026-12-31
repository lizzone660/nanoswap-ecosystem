# Bots workspace

Python `web3.py` monitoring and test utilities. Bot defaults must be read-only and BSC Testnet; execution requires explicit opt-in, bounded amounts, slippage/deadline checks and a dedicated low-value test wallet.

## V2 bots

- `social_launch_bot.py webhook` runs an authenticated inbound webhook endpoint; `social_launch_bot.py watch` polls SocialFi V2 events and relays them with retry/idempotency handling.
- `generate_keeper_wallets.py --addresses` derives 150 BIP-44 public addresses from `MASTER_KEEPER_MNEMONIC`. Private keys are never written to disk. `--next` consumes a non-repeating Fisher–Yates queue.
- `nano_internal_mm_bot.py` defaults to dry-run. It reads on-chain `tradingLaunched()`: pre-launch it selects CurveBoosterMode and the controller's 1% curve fee split (30% NanoMMVault / 70% developer); post-launch it compares NanoSwap, PancakeSwap and Biswap quotes and prepares a master-signed EIP-712 rebalance for an ephemeral keeper. Use `--execute` only after funding keeper wallets and checking deployment addresses.
- Keep `.env` private. The committed `.env.example` contains names only.


Mainnet keeper deployment requires `NANO_KEEPER_ADDRESSES` to contain exactly the 150 public addresses derived from the same `MASTER_KEEPER_MNEMONIC`, `NANO_KEEPER_SIGNER_ADDRESS` to equal mnemonic account index 0, and `NANO_KEEPER_ADDRESS` (the primary keeper) to be one of those 150. The deploy script registers the full pool in NanoMMVault and the bot refuses to execute if its selected wallet is not authorized. Never commit or share the mnemonic.
