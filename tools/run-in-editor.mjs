// Runs a script in the node of VS Code itself (ELECTRON_RUN_AS_NODE), where node-pty and xterm come from:
//   node tools/run-in-editor.mjs test/pty/ptyhost.real.cjs
// On a Mac the installed VS Code is used; elsewhere (CI on Windows) a copy is fetched first.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const script = process.argv[2];
if (!script) { console.error('gebruik: run-in-editor.mjs <script>'); process.exit(2); }

let exe = process.env.WERKPLEK_TEST_APP || '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
let appRoot = process.env.WERKPLEK_APP_ROOT || '/Applications/Visual Studio Code.app/Contents/Resources/app';
if (!fs.existsSync(exe)) {
  const { downloadAndUnzipVSCode } = await import('@vscode/test-electron');
  exe = await downloadAndUnzipVSCode({ version: 'stable', cachePath: path.join(os.tmpdir(), 'werkplek-vscode-test') });
  // The app folder sits next to the program, in a folder named after the build on newer versions.
  const base = path.dirname(exe);
  const tries = [path.join(base, 'resources', 'app'), ...fs.readdirSync(base).map(n => path.join(base, n, 'resources', 'app')), path.join(base, '..', 'Resources', 'app')];
  appRoot = tries.find(t => fs.existsSync(path.join(t, 'package.json'))) ?? tries[0];
}
console.log(`editor: ${exe}\napp:    ${appRoot}`);
const run = spawnSync(exe, [script], { encoding: 'utf8', timeout: 5 * 60_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', WERKPLEK_APP_ROOT: appRoot } });
process.stdout.write(run.stdout ?? '');
process.stderr.write(run.stderr ?? '');
if (run.error) console.error(String(run.error));
process.exit(run.status ?? 1);
