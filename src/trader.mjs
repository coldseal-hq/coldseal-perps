// Trader actions: deposit, seal, reveal and read back. Works in Node and in a browser.
import * as c from '@coldseal/program/client';
import { PublicKey } from '@solana/web3.js';

export const U = 1_000_000;
const SIGN_SLOTS = 175; // about 40 s on devnet, longer than a transaction stays valid
const num = (v) => Number(v.toString());

/** "12.5" -> 12500000n. Returns null for anything that is not a positive amount. */
export function toUnits(text) {
  const m = /^\s*(\d*)(?:\.(\d{0,6}))?\s*$/.exec(String(text));
  if (!m || (!m[1] && !m[2])) return null;
  const v = BigInt(m[1] || 0) * 1_000_000n + BigInt((m[2] || '').padEnd(6, '0'));
  return v > 0n ? v : null;
}

/** Display values for one on-chain position (all inputs in 6-decimal units). */
export function positionView(position, market) {
  const size = num(position.size) / U;
  const entryValue = num(position.entry_notional) / U;
  const margin = num(position.margin) / U;
  const mark = num(market.price) / U;
  const sign = position.side === 0 ? 1 : -1;
  const funding = (sign * (num(market.funding_index) - num(position.funding_index)) * size) / U;
  const mm = market.maintenance_bps / 10_000;
  const liq = (entryValue - sign * (margin - funding)) / (size * (1 - sign * mm));
  return {
    side: position.side, size, entry: entryValue / size, mark, margin, funding,
    pnl: sign * (mark * size - entryValue) - funding,
    liquidation: Math.max(0, liq),
  };
}

export function createTrader({ connection, owner, sign, deployment, storage }) {
  const ix = c.instructions(c.makeProgram(connection));
  const mint = new PublicKey(deployment.mint);
  const send = (list) => c.sendAndPoll(connection, list, owner, sign);
  const key = `coldseal.devnet.orders.${deployment.programId}.${owner.toBase58()}`;
  const orders = () => JSON.parse(storage.getItem(key) || '[]');
  const save = (order) => {
    const list = orders().filter((o) => o.id !== order.id);
    storage.setItem(key, JSON.stringify([order, ...list].slice(0, 30)));
    return order;
  };
  const read = async (name, address) => {
    const a = await connection.getAccountInfo(address, 'confirmed');
    return a ? c.decode(name, a.data) : null;
  };

  async function state() {
    const addresses = [
      c.pdas.vault(), c.pdas.user(owner), c.ata(mint, owner), c.pdas.vaultToken(),
      ...deployment.markets.map((m) => c.pdas.market(m.id)),
    ];
    const [infos, lamports, slot] = await Promise.all([
      connection.getMultipleAccountsInfo(addresses, 'confirmed'),
      connection.getBalance(owner, 'confirmed'),
      connection.getSlot('confirmed'),
    ]);
    const [vaultInfo, userInfo, walletToken, vaultToken, ...marketInfos] = infos;
    const vault = c.decode('Vault', vaultInfo.data);
    const user = userInfo ? c.decode('UserAccount', userInfo.data) : null;
    const owed = vault.books.reduce((s, b) => s + Math.max(0, num(b.long_pnl)) + Math.max(0, num(b.short_pnl)), 0);
    const available = num(vault.pool) + num(vault.insurance);
    const markets = deployment.markets.map((m, i) => ({ ...m, data: c.decode('Market', marketInfos[i].data) }));
    return {
      slot,
      sol: lamports / 1e9,
      wallet: walletToken ? Number(c.tokenAmount(walletToken.data)) / U : 0,
      collateral: user ? num(user.collateral) / U : 0,
      hasAccount: !!user,
      markets,
      positions: markets.flatMap((m) =>
        user && num(user.positions[m.id].size) ? [{ market: m, ...positionView(user.positions[m.id], m.data) }] : [],
      ),
      vault: {
        tvl: Number(c.tokenAmount(vaultToken.data)) / U,
        insurance: num(vault.insurance) / U,
        haircut: owed > available ? available / owed : 1,
      },
    };
  }

  const withAccount = async (list) =>
    (await connection.getAccountInfo(c.pdas.user(owner), 'confirmed')) ? list : [await ix.initUser({ owner }), ...list];

  const deposit = async (amount) =>
    send(await withAccount([c.createAtaIx(owner, owner, mint), await ix.deposit({ owner, mint, amount })]));
  const withdraw = async (amount) =>
    send([c.createAtaIx(owner, owner, mint), await ix.withdraw({ owner, mint, amount })]);

  /** Seals an order. The salt is stored before sending so it can always be revealed. */
  async function commit({ marketId, side, size, limitPrice = 0n, leverage, reduceOnly = false }) {
    const market = c.pdas.market(marketId);
    const [m, slot] = await Promise.all([read('Market', market), connection.getSlot('confirmed')]);
    const batchSlots = num(m.batch_slots);
    const genesis = num(m.genesis_slot);
    // Aim at a batch that closes at least SIGN_SLOTS from now, so there is time
    // to approve the order in the wallet.
    const batchId = Math.floor((slot + SIGN_SLOTS - genesis) / batchSlots);
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const terms = { side, size, limitPrice, leverage, reduceOnly, salt, batchId };
    const hash = await c.orderHash({ owner, market, ...terms });
    const closeSlot = genesis + (batchId + 1) * batchSlots;
    const order = save({
      id: `${marketId}:${batchId}`, marketId, batchId, side, size: String(size), limitPrice: String(limitPrice),
      leverage, reduceOnly, salt: Array.from(salt), hash: Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join(''),
      closeSlot, revealEnd: closeSlot + num(m.reveal_slots), status: 'sealing', time: Date.now(),
    });
    try {
      const bond = BigInt(deployment.bond);
      await send([await ix.commitOrder({ owner, id: marketId, batchId, hash, bond })]);
    } catch (error) {
      // Only drop the salt when the commitment really is not on chain.
      if (!(await connection.getAccountInfo(c.pdas.commitment(market, batchId, owner), 'confirmed'))) {
        save({ ...order, status: 'not sent' });
        throw error;
      }
    }
    return save({ ...order, status: 'sealed' });
  }

  async function reveal(order) {
    await send([
      await ix.revealOrder({
        owner, id: order.marketId, batchId: order.batchId, side: order.side, size: BigInt(order.size),
        limitPrice: BigInt(order.limitPrice), leverage: order.leverage, reduceOnly: order.reduceOnly, salt: order.salt,
      }),
    ]);
    return save({ ...order, status: 'revealed' });
  }

  async function waitForSlot(target, onTick) {
    for (;;) {
      const slot = await connection.getSlot('confirmed');
      if (slot >= target) return;
      onTick?.(target - slot);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  const seenTx = new Map();

  /** Fills, cancellations and liquidations read back from program logs. */
  async function history(limit = 20) {
    const signatures = await connection.getSignaturesForAddress(c.pdas.user(owner), { limit }, 'confirmed');
    // One at a time and cached: a confirmed transaction never changes, and the
    // public devnet RPC limits bursts.
    const txs = [];
    for (const s of signatures.filter((x) => !x.err)) {
      if (!seenTx.has(s.signature)) {
        const t = await connection
          .getTransaction(s.signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 })
          .catch(() => null);
        if (t) seenTx.set(s.signature, t);
      }
      txs.push({ t: seenTx.get(s.signature), ...s });
    }
    return txs.flatMap((x) =>
      x?.t ? c.parseEvents(x.t.meta.logMessages)
        .filter((e) => e.data.owner?.equals(owner))
        .map((e) => ({ type: e.name, data: e.data, signature: x.signature, time: x.blockTime })) : [],
    );
  }

  return { state, deposit, withdraw, commit, reveal, waitForSlot, history, orders, save };
}
