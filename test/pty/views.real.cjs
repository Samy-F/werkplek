// The views against real tmux and the editor's own node-pty, without opening a window:
// run with the editor as node:  npm run test:pty
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Tmux } = require('../../out/src/core/tmux');
const { Views, editorPty } = require('../../out/src/core/views');

const appRoot = process.env.WERKPLEK_APP_ROOT || '/Applications/Visual Studio Code.app/Contents/Resources/app';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'werkplek-pty-'));
const conf = path.join(__dirname, '../../resources/tmux.conf');
const tmux = new Tmux({ server: `werkplek-pty-test-${process.pid}`, config: conf });
const until = async (what, ok, ms = 5000) => { const t0 = Date.now(); while (!ok()) { if (Date.now() - t0 > ms) throw new Error('timeout: ' + what); await new Promise(r => setTimeout(r, 30)); } };

(async () => {
  let out = '';
  const ended = [];
  const views = new Views({ spawn: editorPty(appRoot), attach: k => tmux.attachCommand(k), send: (_id, d) => { out += d; }, ended: (id, key) => ended.push([id, key]) });
  try {
    await tmux.start('s_probe', dir, '', {});
    views.attach('v1', 's_probe', 77, 21);
    await until('prompt', () => out.length > 0);
    views.input('v1', 'stty size; echo KLAAR-$((6*7))\r');
    await until('output of the command', () => out.includes('KLAAR-42'));
    assert.match(out, /21 77/, 'the session sees the size of the view');
    views.resize('v1', 101, 33);
    await new Promise(r => setTimeout(r, 300));      // tmux takes the new size on its own time
    out = '';
    views.input('v1', 'stty size\r');
    await until('new size', () => /33 101/.test(out));
    views.detach('v1');
    await new Promise(r => setTimeout(r, 200));
    assert.ok((await tmux.alive()).has('s_probe'), 'closing the view leaves the session running');
    views.attach('v2', 's_probe', 80, 24);
    await tmux.stop('s_probe');
    await until('the view of a stopped session ends', () => ended.length === 1);
    assert.deepEqual(ended, [['v2', 's_probe']]);
    console.log('ok - views on real tmux through the editor\'s node-pty');
  } catch (e) {
    console.log('not ok - ' + e.message + '\n' + JSON.stringify(out.slice(-400)));
    process.exitCode = 1;
  } finally {
    views.detachAll();
    try { await tmux.stop('s_probe'); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();
