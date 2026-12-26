// Runs the keeper on its own: npm run keeper
import { readFile } from 'node:fs/promises';
import { startKeeper } from './keeper.js';

const file = process.env.COLDSEAL_DEPLOYMENT_FILE || new URL('../deployment.devnet.json', import.meta.url);
const deployment = JSON.parse(await readFile(file, 'utf8'));
const log = {
  info: (...a) => console.log(new Date().toISOString(), ...a),
  warn: (...a) => console.warn(new Date().toISOString(), ...a),
};
if (!(await startKeeper({ markets: deployment.markets, log }))) process.exitCode = 1;
