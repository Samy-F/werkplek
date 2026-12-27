// The session host outlives the process that started it (the editor closing): a first process starts the host
// and a session and ends; this one then finds the session still there. Run with the editor as node:
//   node tools/run-in-editor.mjs test/pty/ptyhost.survive.cjs
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PtyHost } = require('../../out/src/core/ptyhost');

const WIN = process.platform === 'win32';
const appRoot = process.env.WERKPLEK_APP_ROOT || '/Applications/Visual Studio Code.app/Contents/Resources/app';
const make = (address) => new PtyHost({ address, script: path.join(__dirname, '../../resources/ptyhost.js'), appRoot, exec: process.execPath });

if (process.argv[2] === 'starter') {
  // The "editor": starts the host and one session, then goes away at once.
  const [, , , address, dir] = process.argv;
  make(address).start('s_blijft', dir, '', {}).then(() => process.exit(0), e => { console.error(e); process.exit(1); });
} else {
  (async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-surv-'));
    const address = WIN ? `\\\\.\\pipe\\werkplek-surv-${process.pid}` : path.join(dir, 'h.sock');
    const host = make(address);
    try {
      const first = spawnSync(process.execPath, [__filename, 'starter', address, dir], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
      assert.equal(first.status, 0, `the starter failed: ${first.stderr}`);
      await new Promise(r => setTimeout(r, 1500));
      assert.ok((await host.alive()).has('s_blijft'), 'the session is still there after its starter ended');
      assert.ok((await host.panePid('s_blijft')) > 0);
      console.log('ok - the session host outlives the process that started it');
    } catch (e) {
      console.log('not ok - ' + (e && e.stack || e));
      process.exitCode = 1;
    } finally {
      for (const k of await host.alive()) await host.stop(k);
      setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows: the host still holds its log; the temp folder stays */ } process.exit(process.exitCode || 0); }, 300);
    }
  })();
}
