// Editor tests run in the VS Code 1.128 test copy (a fresh Cursor profile shows a login wall),
// in demo mode: fake tasks, fake agents, a temp data dir, its own tmux server and its own profile.
import { defineConfig } from '@vscode/test-cli';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'werkplek-editor-')));
const profile = path.join(root, 'profile');
const folder = path.join(root, 'demo map');
const data = path.join(root, 'data');
fs.mkdirSync(path.join(profile, 'User'), { recursive: true });
fs.mkdirSync(folder, { recursive: true });
fs.writeFileSync(path.join(folder, 'LEESMIJ.txt'), 'Testmap van de Werkplek.\n');
fs.writeFileSync(path.join(profile, 'User', 'settings.json'), JSON.stringify({
  'workbench.startupEditor': 'none', 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
  'security.workspace.trust.enabled': false, 'git.enabled': false, 'window.restoreWindows': 'none',
  'terminal.integrated.tabs.title': '${sequence}', 'chat.disableAIFeatures': true,
}));

// The editor the owner uses: the board loads node-pty and xterm.js from the editor itself, so the test runs on the same one.
const app = process.env.WERKPLEK_TEST_APP || '/Applications/Visual Studio Code.app/Contents/MacOS/Code';

export default defineConfig({
  files: 'test/editor/**/*.test.js',
  useInstallation: { fromPath: app },
  launchArgs: [folder, '--user-data-dir', profile, '--disable-extensions', '--disable-workspace-trust',
    '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
  env: {
    WERKPLEK_DEMO: '1', WERKPLEK_DATA_DIR: data, WERKPLEK_TMUX_SERVER: `werkplek-test-editor-${process.pid}`,
    FAKE_AGENT_DELAY: '0.3', WERKPLEK_TEST_ROOT: root,
  },
  mocha: { ui: 'bdd', timeout: 60000 },
});
