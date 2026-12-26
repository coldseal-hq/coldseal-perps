// End to end on a local RPC: setup script, keeper and a trader.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as c from '@coldseal/program/client';
import { Connection, Keypair } from '@solana/web3.js';
import { createKeeper } from '../src/keeper.js';
import { createTrader, toUnits } from '../src/trader.mjs';
import { startLocalRpc } from './local-rpc.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const [admin, keeperKey, user] = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
const quiet = { info: () => {}, warn: () => {} };
let rpc;
let connection;
let deployment;
let trader;
let timer;
let running = true;

before(async () => {
  rpc = await startLocalRpc();
  for (const k of [admin, keeperKey, user]) rpc.airdrop(k.publicKey);
  const file = path.join(await mkdtemp(path.join(os.tmpdir(), 'coldseal-')), 'deployment.json');
  const env = {
    ...process.env,
    DEPLOYER_KEYPAIR: JSON.stringify([...admin.secretKey]),
    KEEPER_KEYPAIR: JSON.stringify([...keeperKey.secretKey]),
    SOLANA_DEVNET_RPC_URL: rpc.url,
    COLDSEAL_DEPLOYMENT_FILE: file,
  };
  const setup = spawn(process.execPath, ['scripts/setup.mjs'], { cwd: root, env, stdio: 'inherit' });
  assert.equal(await new Promise((resolve) => setup.on('exit', resolve)), 0, 'setup script');
  deployment = JSON.parse(await readFile(file, 'utf8'));
  connection = new Connection(rpc.url, 'confirmed');

  const prices = { 'SOL-PERP': 100_000_000n, 'ETH-PERP': 2_000_000_000n, 'BTC-PERP': 50_000_000_000n };
  const keeper = createKeeper({
    connection, keypair: keeperKey, markets: deployment.markets, log: quiet,
    getPrice: async (symbol) => prices[symbol],
  });
  const loop = async () => {
    await keeper.tick();
    if (running) timer = setTimeout(loop, 1000);
  };
  void loop();

  const mint = c.decode('Config', (await connection.getAccountInfo(c.pdas.config())).data).mint;
  await c.sendWithKeys(connection, [
    c.createAtaIx(keeperKey.publicKey, user.publicKey, mint),
    c.mintToIx(mint, c.ata(mint, user.publicKey), keeperKey.publicKey, 1_000_000_000n),
  ], [keeperKey]);

  const store = new Map();
  trader = createTrader({
    connection,
    owner: user.publicKey,
    sign: (tx) => (tx.sign(user), tx.serialize()),
    deployment,
    storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
  });
});

after(() => {
  running = false;
  clearTimeout(timer);
  rpc?.close();
});

async function roundTrip(terms) {
  const order = await trader.commit({ marketId: 0, ...terms });
  await trader.waitForSlot(order.closeSlot);
  await trader.reveal(order);
  for (let i = 0; i < 240; i++) {
    const events = await trader.history();
    if (events.some((e) => e.type === 'FillEvent' && String(e.data.batch_id) === String(order.batchId))) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.fail('order was not filled');
}

it('deposits, opens and closes a sealed position, then withdraws', { timeout: 280_000 }, async () => {
  await trader.deposit(toUnits('500'));
  assert.equal((await trader.state()).collateral, 500);

  await roundTrip({ side: 0, size: toUnits('2'), leverage: 5 });
  let state = await trader.state();
  assert.equal(state.positions[0].size, 2);
  assert.equal(state.positions[0].entry, 100);

  await roundTrip({ side: 1, size: toUnits('2'), leverage: 1, reduceOnly: true });
  state = await trader.state();
  assert.equal(state.positions.length, 0);

  await trader.withdraw(toUnits(state.collateral.toFixed(6)));
  assert.equal((await trader.state()).collateral, 0);
});
