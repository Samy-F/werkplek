// The session host of Windows (resources/ptyhost.js), run here on a Mac with zsh: start, view, type,
// resize, a second view, detach keeps it running, stop ends the view. Run with the editor as node:
//   ELECTRON_RUN_AS_NODE=1 "/Applications/Visual Studio Code.app/Contents/MacOS/Code" test/pty/ptyhost.real.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PtyHost, shellFor } = require('../../out/src/core/ptyhost');
const { Views } = require('../../out/src/core/views');

const appRoot = process.env.WERKPLEK_APP_ROOT || '/Applications/Visual Studio Code.app/Contents/Resources/app';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-host-'));
const address = path.join(dir, 'h.sock');
const host = new PtyHost({ address, script: path.join(__dirname, '../../resources/ptyhost.js'), appRoot, exec: process.execPath });
const until = async (what, ok, ms = 8000) => { const t0 = Date.now(); while (!(await ok())) { if (Date.now() - t0 > ms) throw new Error('timeout: ' + what); await new Promise(r => setTimeout(r, 50)); } };

(async () => {
  let out = '', out2 = '';
  const ended = [];
  const views = new Views({ spawn: host.spawn, attach: k => host.attachCommand(k), send: (id, d) => { if (id === 'v2') out2 += d; else out += d; }, ended: (id, key) => ended.push([id, key]) });
  try {
    assert.deepEqual([...(await host.alive())], [], 'no host = no sessions');
    await host.start('s_probe', dir, '', {});
    assert.ok((await host.alive()).has('s_probe'));
    assert.ok((await host.created()).get('s_probe') > 0);
    views.attach('v1', 's_probe', 77, 21);
    await until('prompt', () => out.length > 0);
    await new Promise(r => setTimeout(r, 300));
    views.input('v1', 'stty size; echo KLAAR-$((6*7)) $WERKPLEK_KEY\r');
    await until('output', () => out.includes('KLAAR-42'));
    assert.match(out, /21 77/, 'the session has the size of the view');
    views.resize('v1', 101, 33);
    await new Promise(r => setTimeout(r, 200));
    out = '';
    views.input('v1', 'stty size\r');
    await until('new size', () => /33 101/.test(out));
    views.attach('v2', 's_probe', 101, 33);
    await until('replay for a second view', () => out2.includes('KLAAR-42'));
    assert.equal(await host.viewers('s_probe'), 2);
    views.detach('v1'); views.detach('v2');
    await new Promise(r => setTimeout(r, 200));
    assert.ok((await host.alive()).has('s_probe'), 'closing the views leaves the session running');
    // A command that ends: the session goes with it.
    await host.start('s_cmd', dir, 'echo hoi; exit 3', { WERKPLEK_KEY: 's_cmd' });
    assert.equal(await host.survives('s_cmd', 3000), false, 'a command that ends takes its session along');
    // Missing folder.
    await assert.rejects(host.start('s_x', path.join(dir, 'weg'), '', {}), /Map bestaat niet meer/);
    views.attach('v3', 's_probe', 80, 24);
    await host.stop('s_probe');
    await until('the view of a stopped session ends', () => ended.length === 1);
    assert.deepEqual(ended, [['v3', 's_probe']]);
    assert.equal((await host.alive()).size, 0);
    // PowerShell command line (Windows): encoded, nothing quoted twice.
    const ps = shellFor("claude --settings 'C:/x y/h.json'", true);
    assert.equal(ps.file, 'powershell.exe');
    assert.equal(Buffer.from(ps.args[ps.args.length - 1], 'base64').toString('utf16le'), "claude --settings 'C:/x y/h.json'");
    console.log('ok - session host: start, view, type, resize, second view, detach, end, stop');
  } catch (e) {
    console.log('not ok - ' + (e && e.stack || e) + '\n' + JSON.stringify(out.slice(-400)));
    process.exitCode = 1;
  } finally {
    views.detachAll();
    for (const k of await host.alive()) await host.stop(k);
    setTimeout(() => { fs.rmSync(dir, { recursive: true, force: true }); process.exit(process.exitCode || 0); }, 300);
  }
})();
