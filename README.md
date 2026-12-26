# coldseal-perps

Everything around the [Coldseal program](https://github.com/coldseal-hq/coldseal-program) needed to run sealed-order perpetuals on Solana devnet: keeper, trader library and market setup.

**Status:** devnet only, test tokens, not audited.

| Part | File | What it does |
|---|---|---|
| Keeper | `src/keeper.js` | Pushes Coinbase prices, settles batches, updates funding, liquidates |
| Trader library | `src/trader.mjs` | Deposit, withdraw, seal, reveal, positions and fills |
| Setup | `scripts/setup.mjs` | Creates tUSDC, markets and the vault |
| Devnet addresses | `deployment.devnet.json` | The live devnet deployment |
| Design | `docs/sealed-batch-perps.md` | How sealed batches work |

## Run the keeper

```sh
npm install
export KEEPER_KEYPAIR=...   # JSON array or base58 private key, devnet only
npm run keeper
```

The keeper must be one listed in the program's config, and prices need the configured oracle authority. To run your own markets, deploy your own copy of the program first. Run only one keeper per deployment.

## Set up markets for your own deployment

```sh
export DEPLOYER_KEYPAIR=... KEEPER_KEYPAIR=...
npm run setup:devnet
```

The script refuses any RPC that is not devnet or a local one.

## Test

The end-to-end test needs the compiled program. Point `COLDSEAL_SO` at it:

```sh
COLDSEAL_SO=../coldseal-program/target/deploy/coldseal.so npm test
```

It runs setup, the keeper and a full open and close against a local RPC built on LiteSVM.

## License

[Apache-2.0](LICENSE)
