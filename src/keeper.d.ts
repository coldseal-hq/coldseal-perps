import type { Connection, Keypair } from "@solana/web3.js";
export const DEVNET_RPC: string;
export function assertDevnet(connection: Connection): Promise<void>;
export function keypairFromEnv(name: string): Keypair | null;
export function startKeeper(options: {
  markets: Array<{ id: number; symbol: string }>;
  log: { info: (...args: any[]) => void; warn: (...args: any[]) => void };
}): Promise<boolean>;
