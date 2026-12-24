// The unit tests that make sense without tmux and zsh (Windows): every file in out/test/core but the ones that
// start tmux or run zsh and report.sh (their Windows side is in ptyhost.test.ts and windows.test.ts).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const dir = path.resolve('out/test/core');
const skip = new Set(['tmux.test.js', 'quit.test.js', 'starters.test.js']);
const files = fs.readdirSync(dir).filter(f => f.endsWith('.test.js') && !skip.has(f)).map(f => path.join(dir, f));
const run = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
process.exit(run.status ?? 1);
