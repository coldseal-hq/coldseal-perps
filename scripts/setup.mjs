// Creates tUSDC, the config, vault and markets, seeds the LP vault and writes
// deployment.devnet.json. Safe to run again. Devnet (or a local validator) only.
import { writeFile } from 'node:fs/promises';
import { Connection, Keypair, SystemProgram } from '@solana/web3.js';
import * as c from '@coldseal/program/client';
import { DEVNET_RPC, assertDevnet, createKeeper, keypairFromEnv } from '../src/keeper.js';

const U = 1_000_000n;
const LP_SEED = 1_000_000n * U;
const MARKETS = [
  { id: 0, symbol: 'SOL-PERP' },
  { id: 1, symbol: 'ETH-PERP' },
  { id: 2, symbol: 'BTC-PERP' },
];
const out = process.env.COLDSEAL_DEPLOYMENT_FILE || new URL('../deployment.devnet.json', import.meta.url);

const admin = keypairFromEnv('DEPLOYER_KEYPAIR');
const keeper = keypairFromEnv('KEEPER_KEYPAIR');
if (!admin || !keeper) throw new Error('Set the DEPLOYER_KEYPAIR and KEEPER_KEYPAIR environment variables first (see README.md)');

const connection = new Connection(process.env.SOLANA_DEVNET_RPC_URL || DEVNET_RPC, 'confirmed');
await assertDevnet(connection);
const program = await connection.getAccountInfo(c.PROGRAM_ID);
if (!program?.executable) throw new Error(`Program ${c.PROGRAM_ID} is not deployed yet`);

const ix = c.instructions(c.makeProgram(connection));
const send = (instructions, signers = [admin]) =>
  c.sendWithKeys(connection, instructions, signers);
const read = async (name, key) => {
  const a = await connection.getAccountInfo(key, 'confirmed');
  return a && c.decode(name, a.data);
};

let config = await read('Config', c.pdas.config());
if (!config) {
  const mint = Keypair.generate();
  const rent = await connection.getMinimumBalanceForRentExemption(c.MINT_SIZE);
  // The keeper key is the mint authority so the faucet can run without the deployer key.
  await send(c.createMintIxs(admin.publicKey, mint.publicKey, keeper.publicKey, rent), [admin, mint]);
  await send([
    await ix.initializeConfig({ admin: admin.publicKey, mint: mint.publicKey, oracleAuthority: keeper.publicKey, keepers: [keeper.publicKey], bond: U }),
  ]);
  config = await read('Config', c.pdas.config());
  console.log('config created, tUSDC mint', mint.publicKey.toBase58());
}
if (!config.admin.equals(admin.publicKey) || !config.oracle_authority.equals(keeper.publicKey)) {
  throw new Error('The deployed config belongs to different keys. Redeploy under a new program id.');
}
const mint = config.mint;

// The keeper pays its own transaction fees.
if ((await connection.getBalance(keeper.publicKey)) < 500_000_000) {
  await send([SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: keeper.publicKey, lamports: 500_000_000 })]);
}

for (const m of MARKETS) {
  if (await read('Market', c.pdas.market(m.id))) continue;
  await send([
    await ix.createMarket({ admin: admin.publicKey, id: m.id, symbol: m.symbol, maxLeverage: 10, maintenanceBps: 500, takerFeeBps: 5, oiCap: 2_000_000n * U, batchSlots: 25, revealSlots: 200 }),
  ]);
  console.log('market created', m.symbol);
}

const vault = await read('Vault', c.pdas.vault());
if (vault.total_shares.toString() === '0') {
  await send(
    [c.createAtaIx(admin.publicKey, admin.publicKey, mint), c.mintToIx(mint, c.ata(mint, admin.publicKey), keeper.publicKey, LP_SEED),
      await ix.lpDeposit({ owner: admin.publicKey, mint, amount: LP_SEED })],
    [admin, keeper],
  );
  console.log('LP vault seeded with 1,000,000 tUSDC');
}

// The keeper's own account receives liquidation rewards.
if (!(await connection.getAccountInfo(c.pdas.user(keeper.publicKey)))) {
  await send([await ix.initUser({ owner: keeper.publicKey })], [keeper]);
}

await createKeeper({ connection, keypair: keeper, markets: MARKETS, log: console }).pushPrices();

const deployment = {
  cluster: 'devnet',
  programId: c.PROGRAM_ID.toBase58(),
  mint: mint.toBase58(),
  config: c.pdas.config().toBase58(),
  vault: c.pdas.vault().toBase58(),
  vaultToken: c.pdas.vaultToken().toBase58(),
  bond: config.bond.toString(),
  markets: MARKETS.map((m) => ({ ...m, address: c.pdas.market(m.id).toBase58() })),
};
await writeFile(out, `${JSON.stringify(deployment, null, 2)}\n`);
console.log(deployment);
