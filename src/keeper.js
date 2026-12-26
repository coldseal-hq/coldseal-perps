// Coldseal devnet keeper: pushes oracle prices, settles sealed batches, updates
// funding and liquidates unhealthy accounts. Devnet (or a local validator) only.
import { Connection, Keypair } from '@solana/web3.js';
import * as c from '@coldseal/program/client';
import bs58 from 'bs58';

export const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
export const DEVNET_RPC = 'https://api.devnet.solana.com';

/** Throws unless the RPC is devnet (or a validator on this machine). */
export async function assertDevnet(connection) {
  const { hostname } = new URL(connection.rpcEndpoint);
  if (hostname === '127.0.0.1') return;
  const genesis = await connection.getGenesisHash();
  if (genesis !== DEVNET_GENESIS) throw new Error('Refusing to run: the RPC endpoint is not Solana devnet');
}

export function keypairFromEnv(name) {
  const raw = process.env[name];
  if (!raw) return null;
  try {
    const text = raw.trim();
    // A JSON array, or the base58 private key that wallet apps export.
    return Keypair.fromSecretKey(text.startsWith('[') ? Uint8Array.from(JSON.parse(text)) : bs58.decode(text));
  } catch {
    // Never echo the value: it is a private key.
    throw new Error(`${name} is not a valid private key (JSON array or base58)`);
  }
}

const COINBASE = { 'SOL-PERP': 'SOL-USD', 'ETH-PERP': 'ETH-USD', 'BTC-PERP': 'BTC-USD' };

export async function coinbasePrice(symbol) {
  const r = await fetch(`https://api.exchange.coinbase.com/products/${COINBASE[symbol]}/ticker`, {
    headers: { 'user-agent': 'coldseal-keeper', accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(`Coinbase answered ${r.status}`);
  const price = Number((await r.json()).price);
  if (!(price > 0)) throw new Error('Coinbase returned no price');
  return BigInt(Math.round(price * 1e6));
}

const n = (v) => BigInt(v.toString());
const bytes = (name) => ({ memcmp: { offset: 0, bytes: c.coder.accounts.memcmp(name).bytes } });

export function createKeeper({ connection, keypair, markets, log, getPrice = coinbasePrice }) {
  const ix = c.instructions(c.makeProgram(connection));
  const send = (instructions) =>
    c.sendWithKeys(connection, instructions, [keypair]);
  const all = async (name) =>
    (await connection.getProgramAccounts(c.PROGRAM_ID, { commitment: 'confirmed', filters: [bytes(name)] })).map((a) => ({
      pubkey: a.pubkey,
      data: c.decode(name, a.account.data),
    }));
  const readMarkets = async () => {
    const infos = await connection.getMultipleAccountsInfo(markets.map((m) => c.pdas.market(m.id)), 'confirmed');
    return markets.map((m, i) => ({ ...m, address: c.pdas.market(m.id), data: c.decode('Market', infos[i].data) }));
  };
  const attempt = async (what, fn) => {
    try {
      await fn();
    } catch (error) {
      log.warn({ what, error: String(error.message).split('\n').slice(0, 3).join(' ') }, 'keeper step failed');
    }
  };

  async function pushPrices() {
    const publishTime = Math.floor(Date.now() / 1000);
    const prices = await Promise.all(markets.map(async (m) => [m, await getPrice(m.symbol)]));
    await send(
      await Promise.all(prices.map(([m, price]) => ix.setOraclePrice({ oracleAuthority: keypair.publicKey, id: m.id, price, publishTime }))),
    );
    log.info({ prices: Object.fromEntries(prices.map(([m, p]) => [m.symbol, Number(p) / 1e6])) }, 'oracle prices pushed');
  }

  async function settle() {
    const batches = await all('Batch');
    if (!batches.length) return;
    const slot = BigInt(await connection.getSlot('confirmed'));
    const state = await readMarkets();
    const commitments = await all('Commitment');
    for (const { data: batch } of batches) {
      const m = state.find((x) => x.address.equals(batch.market));
      if (!m) continue;
      const revealEnd = n(m.data.genesis_slot) + (n(batch.batch_id) + 1n) * n(m.data.batch_slots) + n(m.data.reveal_slots);
      // Before the first fill the price must be newer than the reveal window.
      if (slot < revealEnd || (n(batch.clearing_price) === 0n && n(m.data.oracle_slot) < revealEnd)) continue;
      const owners = commitments
        .filter((x) => x.data.market.equals(batch.market) && n(x.data.batch_id) === n(batch.batch_id))
        .map((x) => x.data.owner);
      for (let i = 0; i < owners.length; i += 5) {
        const group = owners.slice(i, i + 5);
        await attempt('settle', async () => {
          const signature = await send([
            await ix.settleBatch({ caller: keypair.publicKey, id: m.id, batchId: n(batch.batch_id), rentPayer: batch.rent_payer, owners: group }),
          ]);
          log.info({ market: m.symbol, batch: String(batch.batch_id), orders: group.length, signature }, 'batch settled');
        });
      }
    }
  }

  async function funding() {
    const now = Math.floor(Date.now() / 1000);
    for (const m of await readMarkets()) {
      if (now - Number(m.data.last_funding) < 3605) continue;
      await attempt('funding', async () => {
        const signature = await send([await ix.updateFunding({ keeper: keypair.publicKey, id: m.id })]);
        log.info({ market: m.symbol, signature }, 'funding updated');
      });
    }
  }

  async function liquidations() {
    const users = await all('UserAccount');
    const state = await readMarkets();
    const mine = c.pdas.user(keypair.publicKey);
    const hasAccount = users.some((u) => u.pubkey.equals(mine));
    for (const { data: user } of users) {
      for (const m of state) {
        const p = user.positions[m.id];
        if (!n(p.size)) continue;
        const sign = p.side === 0 ? 1n : -1n;
        const value = (n(p.size) * n(m.data.price)) / 1_000_000n;
        const funding = (sign * (n(m.data.funding_index) - n(p.funding_index)) * n(p.size)) / 1_000_000n;
        const equity = n(p.margin) + sign * (value - n(p.entry_notional)) - funding;
        if (equity >= (value * BigInt(m.data.maintenance_bps)) / 10_000n) continue;
        await attempt('liquidate', async () => {
          const signature = await send([
            await ix.liquidate({ caller: keypair.publicKey, id: m.id, owner: user.owner, rewardToCaller: hasAccount }),
          ]);
          log.info({ market: m.symbol, owner: user.owner.toBase58(), signature }, 'position liquidated');
        });
      }
    }
  }

  async function tick() {
    await attempt('prices', pushPrices);
    await attempt('settlement', settle);
    await attempt('liquidation scan', liquidations);
    await attempt('funding scan', funding);
  }

  return { tick, pushPrices, settle, liquidations, funding };
}

/** Starts the loop. Returns false when the keeper is not configured. */
export async function startKeeper({ markets, log, rpcUrl = process.env.SOLANA_DEVNET_RPC_URL || DEVNET_RPC, intervalMs = 5000 }) {
  const keypair = keypairFromEnv('KEEPER_KEYPAIR');
  if (!keypair || !markets?.length) {
    log.info('keeper not started: KEEPER_KEYPAIR or devnet deployment is missing');
    return false;
  }
  const connection = new Connection(rpcUrl, 'confirmed');
  await assertDevnet(connection);
  const keeper = createKeeper({ connection, keypair, markets, log });
  const loop = async () => {
    await keeper.tick();
    setTimeout(loop, intervalMs);
  };
  log.info({ keeper: keypair.publicKey.toBase58() }, 'keeper started');
  void loop();
  return true;
}
