// Werkplek pty host: keeps the sessions alive where there is no tmux (Windows).
// Run by the extension as `<editor> ptyhost.js <address> <appRoot>` with ELECTRON_RUN_AS_NODE=1, detached:
// closing or reloading the editor stops nothing. One host per user; every editor window talks to it.
//
// Protocol: newline-delimited JSON over a named pipe (Windows) or a unix socket.
//   request/answer:  {op:'list'} -> {ok:true, sessions:[{key, created}]}
//                    {op:'start', key, cwd, file, args, env, cols, rows} -> {ok:true} | {ok:false, error}
//                    {op:'stop', key} -> {ok:true}
//                    {op:'viewers', key} -> {ok:true, n}
//                    {op:'ping'} -> {ok:true, version}
//   view (stays open): {op:'attach', key, cols, rows} -> {d:'output'}... and {exit:code} at the end
//                      the view sends {i:'input'} and {r:[cols, rows]}; closing the connection detaches.
'use strict';
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const VERSION = 1;
const KEEP = 256 * 1024;            // output kept per session, replayed to a view that attaches
const IDLE_MS = 10 * 60 * 1000;     // a host without sessions goes after this long

const [address, appRoot] = process.argv.slice(2);
if (!address || !appRoot) { console.error('gebruik: ptyhost.js <adres> <appRoot>'); process.exit(2); }

function loadPty() {
  const tries = [path.join(appRoot, 'node_modules.asar', 'node-pty'), path.join(appRoot, 'node_modules', 'node-pty'), 'node-pty'];
  for (const t of tries) { try { return require(t); } catch { /* next */ } }
  throw new Error('node-pty niet gevonden in ' + appRoot);
}
const pty = loadPty();

/** key -> { proc, created, buf, views:Set<socket>, size:[c,r] } */
const sessions = new Map();
let idleTimer = null;

const send = (sock, obj) => { try { if (!sock.destroyed) sock.write(JSON.stringify(obj) + '\n'); } catch { /* gone */ } };
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, Math.floor(Number.isFinite(Number(n)) ? Number(n) : lo)));

function watchIdle() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  if (!sessions.size) idleTimer = setTimeout(() => { if (!sessions.size) shutdown(); }, IDLE_MS);
}

function start(m) {
  if (sessions.has(m.key)) return { ok: true };       // another window was first
  let st;
  try { st = fs.statSync(m.cwd); } catch { st = null; }
  if (!st || !st.isDirectory()) return { ok: false, error: 'Map bestaat niet meer: ' + m.cwd };
  const cols = clamp(m.cols || 200, 2, 1000), rows = clamp(m.rows || 50, 2, 500);
  let proc;
  try {
    proc = pty.spawn(m.file, m.args || [], { name: 'xterm-256color', cols, rows, cwd: m.cwd, env: m.env || process.env, useConpty: true });
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  const s = { proc, created: Math.floor(Date.now() / 1000), buf: '', views: new Set(), size: [cols, rows] };
  sessions.set(m.key, s);
  proc.onData(d => {
    s.buf += d;
    if (s.buf.length > KEEP * 1.5) {
      // Cut on a line start, so a replay never begins halfway an escape sequence.
      let from = s.buf.length - KEEP;
      const nl = s.buf.indexOf('\n', from);
      s.buf = s.buf.slice(nl >= 0 ? nl + 1 : from);
    }
    for (const v of s.views) send(v, { d });
  });
  proc.onExit(e => {
    if (sessions.get(m.key) !== s) return;
    sessions.delete(m.key);
    for (const v of s.views) { send(v, { exit: e.exitCode }); try { v.end(); } catch { /* gone */ } }
    watchIdle();
  });
  watchIdle();
  return { ok: true };
}

function stop(key) {
  const s = sessions.get(key);
  if (!s) return;
  try { s.proc.kill(); } catch { /* gone */ }
  // ConPTY can keep a child alive for a moment; the record goes now, the exit event finds nothing.
  sessions.delete(key);
  for (const v of s.views) { send(v, { exit: 0 }); try { v.end(); } catch { /* gone */ } }
  watchIdle();
}

function resize(s, cols, rows) {
  const c = clamp(cols, 2, 1000), r = clamp(rows, 2, 500);
  s.size = [c, r];
  try { s.proc.resize(c, r); } catch { /* it just ended */ }
}

function attach(sock, m) {
  const s = sessions.get(m.key);
  if (!s) { send(sock, { exit: 0 }); sock.end(); return; }
  s.views.add(sock);
  if (s.buf) send(sock, { d: s.buf });
  // A redraw: a full-screen program (Claude Code) paints itself again on a change of size.
  const cols = clamp(m.cols, 2, 1000), rows = clamp(m.rows, 2, 500);
  resize(s, cols, Math.max(2, rows - 1));
  setTimeout(() => { if (sessions.get(m.key) === s) resize(s, s.size[0], rows); }, 60);
  sock.on('close', () => s.views.delete(sock));
  return s;
}

function handle(sock) {
  let rest = '';
  let view = null;
  sock.setEncoding('utf8');
  sock.on('error', () => { /* the other side went */ });
  sock.on('data', chunk => {
    rest += chunk;
    let nl;
    while ((nl = rest.indexOf('\n')) >= 0) {
      const line = rest.slice(0, nl);
      rest = rest.slice(nl + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (view) {
        if (typeof m.i === 'string') { try { view.proc.write(m.i); } catch { /* ended */ } }
        else if (Array.isArray(m.r)) resize(view, m.r[0], m.r[1]);
        continue;
      }
      switch (m.op) {
        case 'ping': send(sock, { ok: true, version: VERSION, pid: process.pid }); sock.end(); break;
        case 'list': send(sock, { ok: true, sessions: [...sessions].map(([key, s]) => ({ key, created: s.created })) }); sock.end(); break;
        case 'start': send(sock, start(m)); sock.end(); break;
        case 'stop': stop(m.key); send(sock, { ok: true }); sock.end(); break;
        case 'viewers': send(sock, { ok: true, n: sessions.get(m.key)?.views.size ?? 0 }); sock.end(); break;
        case 'attach': view = attach(sock, m) || null; break;
        default: send(sock, { ok: false, error: 'onbekend: ' + m.op }); sock.end();
      }
    }
  });
}

const server = net.createServer(handle);
function shutdown() {
  for (const key of [...sessions.keys()]) stop(key);
  server.close();
  if (process.platform !== 'win32') { try { fs.unlinkSync(address); } catch { /* gone */ } }
  process.exit(0);
}
server.on('error', e => {
  if (e.code !== 'EADDRINUSE') { console.error(e); process.exit(1); }
  // Another host may be listening already: then this one is not needed.
  const probe = net.connect(address, () => { probe.destroy(); process.exit(0); });
  probe.on('error', () => {
    if (process.platform === 'win32') process.exit(1);
    try { fs.unlinkSync(address); } catch { /* gone */ }       // a socket file left by a host that died
    server.listen(address);
  });
});
server.listen(address, () => watchIdle());
process.on('SIGTERM', shutdown);
process.on('uncaughtException', e => { try { fs.appendFileSync(path.join(path.dirname(process.argv[1]), 'ptyhost.log'), new Date().toISOString() + ' ' + (e && e.stack || e) + '\n'); } catch { /* nowhere to write */ } });
