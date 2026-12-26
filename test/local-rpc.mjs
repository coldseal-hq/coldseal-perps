// A small JSON-RPC server over LiteSVM, for end-to-end runs where
// solana-test-validator cannot start. Local testing only.
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getTransactionDecoder } from '@solana/kit';
import { PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { Clock, FailedTransactionMetadata, LiteSVM } from 'litesvm';
import { ATA_PROGRAM, PROGRAM_ID, TOKEN_PROGRAM } from '@coldseal/program/client';

const root = path.dirname(fileURLToPath(import.meta.url));

export async function startLocalRpc({ port = 8899, slotMs = 100, so = process.env.COLDSEAL_SO || path.join(root, '../../coldseal-program/target/deploy/coldseal.so') } = {}) {
  const svm = new LiteSVM();
  svm.addProgramFromFile(PROGRAM_ID.toBase58(), so);
  const started = Date.now();
  const tick = () => svm.setClock(new Clock(1000n + BigInt(Math.floor((Date.now() - started) / slotMs)), 0n, 0n, 0n, BigInt(Math.floor(Date.now() / 1000))));
  const known = new Set();
  const history = new Map(); // address -> signatures, newest first
  const txs = new Map();

  const info = (key) => {
    const a = svm.getAccount(key);
    if (key === PROGRAM_ID.toBase58()) return { data: ['', 'base64'], executable: true, lamports: 1, owner: 'BPFLoaderUpgradeab1e11111111111111111111111', rentEpoch: 0, space: 0 };
    if (!a.exists || Number(a.lamports) === 0) return null;
    return { data: [Buffer.from(a.data).toString('base64'), 'base64'], executable: a.executable, lamports: Number(a.lamports), owner: a.programAddress, rentEpoch: 0, space: a.data.length };
  };
  const context = () => ({ slot: Number(svm.getClock().slot) });
  const value = (v) => ({ context: context(), value: v });

  const methods = {
    getGenesisHash: () => 'local',
    getSlot: () => context().slot,
    getEpochInfo: () => ({ absoluteSlot: context().slot, epoch: 0, slotIndex: context().slot, slotsInEpoch: 432000, blockHeight: context().slot }),
    getBalance: ([k]) => value(Number(svm.getAccount(k).exists ? svm.getAccount(k).lamports : 0)),
    getAccountInfo: ([k]) => value(info(k)),
    getMultipleAccounts: ([ks]) => value(ks.map(info)),
    getMinimumBalanceForRentExemption: ([n]) => Number(svm.minimumBalanceForRentExemption(BigInt(n))),
    getLatestBlockhash: () => {
      svm.expireBlockhash();
      return value({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: context().slot + 150 });
    },
    getProgramAccounts: ([programId, config]) =>
      [...known].flatMap((k) => {
        const a = info(k);
        if (!a || a.owner !== programId) return [];
        const data = Buffer.from(a.data[0], 'base64');
        const ok = (config?.filters ?? []).every(({ memcmp }) => {
          const want = bs58.decode(memcmp.bytes);
          return data.subarray(memcmp.offset, memcmp.offset + want.length).equals(Buffer.from(want));
        });
        return ok ? [{ pubkey: k, account: a }] : [];
      }),
    sendTransaction: ([encoded, config]) => {
      const raw = Buffer.from(encoded, config?.encoding === 'base64' ? 'base64' : 'utf8');
      const tx = Transaction.from(raw);
      const signature = bs58.encode(tx.signature);
      const result = svm.sendTransaction(getTransactionDecoder().decode(raw));
      const failed = result instanceof FailedTransactionMetadata;
      const logs = failed ? result.meta().logs() : result.logs();
      if (failed) throw { code: -32002, message: `Transaction simulation failed: ${result.err()} ${logs.filter((l) => /Error/.test(l)).join(' ')}`, data: { logs } };
      const keys = tx.compileMessage().accountKeys.map((k) => k.toBase58());
      txs.set(signature, { slot: context().slot, blockTime: Math.floor(Date.now() / 1000), meta: { err: null, logMessages: logs, fee: 5000, preBalances: [], postBalances: [] }, transaction: { signatures: [signature], message: { accountKeys: keys, header: tx.compileMessage().header, instructions: [], recentBlockhash: tx.recentBlockhash } } });
      for (const k of keys) {
        known.add(k);
        history.set(k, [signature, ...(history.get(k) ?? [])]);
      }
      return signature;
    },
    getSignatureStatuses: ([list]) => value(list.map((s) => (txs.has(s) ? { slot: txs.get(s).slot, err: null, confirmationStatus: 'confirmed', confirmations: 1 } : null))),
    getSignaturesForAddress: ([k, o]) => (history.get(k) ?? []).slice(0, o?.limit ?? 1000).map((s) => ({ signature: s, slot: txs.get(s).slot, blockTime: txs.get(s).blockTime, err: null, memo: null, confirmationStatus: 'confirmed' })),
    getTransaction: ([s]) => txs.get(s) ?? null,
  };

  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const one = ({ id, method, params = [] }) => {
      tick();
      try {
        if (!methods[method]) throw { code: -32601, message: `unsupported ${method}` };
        return { jsonrpc: '2.0', id, result: methods[method](params) };
      } catch (e) {
        return { jsonrpc: '2.0', id, error: { code: e.code ?? -32000, message: e.message, data: e.data } };
      }
    };
    const parsed = JSON.parse(body || '{}');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(one) : one(parsed)));
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  tick();
  const airdrop = (key, sol = 100) => {
    svm.airdrop(key.toBase58(), BigInt(sol) * 1_000_000_000n);
    known.add(key.toBase58());
  };
  return { url: `http://127.0.0.1:${port}`, airdrop, close: () => server.close() };
}
