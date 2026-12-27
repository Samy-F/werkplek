// The session host of Windows (resources/ptyhost.js) with real pseudo terminals: on a Mac with zsh, on Windows
// with PowerShell in a ConPTY. Start, view, type, resize, a second view, detach keeps it running, stop ends the
// view, the screen as text, keys, sleep and wake, another program in the same session. Run with the editor as node:
//   ELECTRON_RUN_AS_NODE=1 "/Applications/Visual Studio Code.app/Contents/MacOS/Code" test/pty/ptyhost.real.cjs
//   (Windows: set ELECTRON_RUN_AS_NODE=1 and WERKPLEK_APP_ROOT=<VS Code>\resources\app, then <VS Code>\Code.exe test\pty\ptyhost.real.cjs)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PtyHost, shellFor } = require('../../out/src/core/ptyhost');
const { Views } = require('../../out/src/core/views');

const WIN = process.platform === 'win32';
const appRoot = process.env.WERKPLEK_APP_ROOT || '/Applications/Visual Studio Code.app/Contents/Resources/app';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-host-'));
const address = WIN ? `\\\\.\\pipe\\werkplek-test-${process.pid}` : path.join(dir, 'h.sock');
const host = new PtyHost({ address, script: path.join(__dirname, '../../resources/ptyhost.js'), appRoot, exec: process.execPath });
// The same steps in the shell of each system.
const SH = WIN ? {
  size: '"MAAT $($Host.UI.RawUI.WindowSize.Height) $($Host.UI.RawUI.WindowSize.Width)"',
  sizeAndEcho: '"MAAT $($Host.UI.RawUI.WindowSize.Height) $($Host.UI.RawUI.WindowSize.Width)"; "KLAAR-$(6*7)"',
  ends: 'Write-Output hoi; exit 3',
  typed: '"GETYPT-$(3*3)"',
  wakes: 'function f($m) { "WAKKER[$m]"; Read-Host }; f',
  again: ['powershell.exe', '-NoLogo', '-NoProfile', '-Command', '"OPNIEUW"; while ($true) { $x = Read-Host; "KREEG[$x]" }'],
  fresh: '"NIEUW-$(5*5)"; Read-Host',
} : {
  size: 'echo MAAT $(stty size)',
  sizeAndEcho: 'echo MAAT $(stty size); echo KLAAR-$((6*7)) $WERKPLEK_KEY',
  ends: 'echo hoi; exit 3',
  typed: 'echo GETYPT-$((3*3))',
  wakes: 'f() { echo "WAKKER[$1]"; cat; }; f',
  again: ['/bin/sh', '-c', 'echo OPNIEUW; while read x; do echo "KREEG[$x]"; done'],
  fresh: 'echo NIEUW-$((5*5)); cat',
};
const until = async (what, ok, ms = WIN ? 30000 : 8000) => { const t0 = Date.now(); while (!(await ok())) { if (Date.now() - t0 > ms) throw new Error('timeout: ' + what); await new Promise(r => setTimeout(r, 50)); } };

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
    views.input('v1', SH.sizeAndEcho + '\r');
    await until('output', () => out.includes('KLAAR-42'));
    assert.match(out, /MAAT 21 77/, 'the session has the size of the view');
    views.resize('v1', 101, 33);
    await new Promise(r => setTimeout(r, WIN ? 1000 : 200));
    out = '';
    views.input('v1', SH.size + '\r');
    await until('new size', () => /MAAT 33 101/.test(out));
    views.attach('v2', 's_probe', 101, 33);
    await until('replay for a second view', () => out2.includes('KLAAR-42'));
    assert.equal(await host.viewers('s_probe'), 2);
    views.detach('v1'); views.detach('v2');
    await new Promise(r => setTimeout(r, 200));
    assert.ok((await host.alive()).has('s_probe'), 'closing the views leaves the session running');
    // A command that ends: the session goes with it.
    await host.start('s_cmd', dir, SH.ends, { WERKPLEK_KEY: 's_cmd' });
    assert.equal(await host.survives('s_cmd', WIN ? 20000 : 3000), false, 'a command that ends takes its session along');
    // Missing folder.
    await assert.rejects(host.start('s_x', path.join(dir, 'weg'), '', {}), /Map bestaat niet meer/);
    views.attach('v3', 's_probe', 80, 24);
    await host.stop('s_probe');
    await until('the view of a stopped session ends', () => ended.length === 1);
    assert.deepEqual(ended, [['v3', 's_probe']]);
    assert.equal((await host.alive()).size, 0);
    // What the account switch needs: the screen as text, keys by name, text typed and sent, the process of the session.
    await host.start('s_nap', dir, '', {});
    out = '';
    views.attach('v4', 's_nap', 80, 24);
    await until('prompt of the second session', () => out.length > 0);
    await new Promise(r => setTimeout(r, WIN ? 3000 : 300));
    assert.ok((await host.panePid('s_nap')) > 0, 'the session has a process');
    await host.type('s_nap', SH.typed);
    await until('typed text was run', () => out.includes('GETYPT-9'));
    await until('the screen as text', async () => /GETYPT-9/.test(await host.capture('s_nap')));
    // Sleep: the program stops, the session and its view stay; Enter runs the command in <key>.sleep with what was typed.
    const status = path.join(dir, 'status');
    fs.mkdirSync(status);
    fs.writeFileSync(path.join(status, 's_nap.sleep'), SH.wakes);
    out = '';
    await host.fallAsleep('s_nap', dir, {}, { script: '', statusDir: status });
    await until('the sleeping session says so', () => out.includes('Slaapt sinds'));
    assert.ok((await host.alive()).has('s_nap'), 'a sleeping session still exists');
    assert.equal(await host.panePid('s_nap'), null, 'and runs no process');
    assert.equal(ended.length, 1, 'its view stayed open');
    assert.match(await host.capture('s_nap'), /Slaapt sinds/);
    views.input('v4', 'hallo daar');
    await until('typing is echoed', () => out.includes('hallo daar'));
    views.input('v4', '\r');
    await until('it woke with the message', () => out.includes('WAKKER[hallo daar]'));
    assert.ok(!fs.existsSync(path.join(status, 's_nap.sleep')), 'the sleep mark is gone');
    assert.ok(fs.existsSync(path.join(status, 's_nap.woke')), 'and it says when it woke');
    assert.ok((await host.panePid('s_nap')) > 0);
    // Another program in the same session: the view stays.
    out = '';
    await host.respawn('s_nap', dir, SH.again, {});
    await until('the new program runs in the same view', () => out.includes('OPNIEUW'));
    await new Promise(r => setTimeout(r, WIN ? 1500 : 200));
    await host.press('s_nap', 'k', 'Enter');
    await until('keys reach it', () => out.includes('KREEG[k]'));
    assert.equal(ended.length, 1);
    // A session that starts asleep (the editor opening): no process until Enter.
    fs.writeFileSync(path.join(status, 's_new.sleep'), SH.fresh);
    await host.startAsleep('s_new', dir, {}, { script: '', statusDir: status });
    assert.ok((await host.alive()).has('s_new'));
    assert.equal(await host.panePid('s_new'), null);
    await host.enter('s_new');
    await until('Enter wakes it without a message', async () => /NIEUW-25/.test(await host.capture('s_new')));
    await host.stop('s_new');
    await host.stop('s_nap');
    await until('both are gone', async () => (await host.alive()).size === 0);
    // PowerShell command line (Windows): encoded, nothing quoted twice.
    const ps = shellFor("claude --settings 'C:/x y/h.json'", true);
    assert.equal(ps.file, 'powershell.exe');
    assert.equal(Buffer.from(ps.args[ps.args.length - 1], 'base64').toString('utf16le'), "claude --settings 'C:/x y/h.json'");
    console.log('ok - session host: start, view, type, resize, second view, detach, end, stop, screen, keys, sleep and wake, respawn');
  } catch (e) {
    console.log('not ok - ' + (e && e.stack || e) + '\n' + JSON.stringify(out.slice(-400)));
    process.exitCode = 1;
  } finally {
    views.detachAll();
    for (const k of await host.alive()) await host.stop(k);
    setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows: the host still holds its log; the temp folder stays */ } process.exit(process.exitCode || 0); }, 300);
  }
})();
