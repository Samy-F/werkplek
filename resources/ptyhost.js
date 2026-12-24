// Werkplek pty host: keeps the sessions alive where there is no tmux (Windows).
// Run by the extension as `<editor> ptyhost.js <address> <appRoot>` with ELECTRON_RUN_AS_NODE=1, detached:
// closing or reloading the editor stops nothing. One host per user; every editor window talks to it.
//
// Protocol: newline-delimited JSON over a named pipe (Windows) or a unix socket.
//   request/answer:  {op:'ping'} -> {ok:true, version, pid, sessions:n}
//                    {op:'list'} -> {ok:true, sessions:[{key, created, pid, asleep}]}
//                    {op:'start', key, cwd, file, args, env, cols, rows} -> {ok:true} | {ok:false, error}
//                    {op:'respawn', key, cwd, file, args, env} -> {ok:true} | {ok:false, error}     another program in the same session; its views stay
//                    {op:'sleep', key, cwd, env, statusDir} -> {ok:true} | {ok:false, error}        the program stops, the session waits for Enter
//                    {op:'capture', key} -> {ok:true, text}                                         what the screen shows now
//                    {op:'press', key, keys:['Up','Enter']} -> {ok:true}
//                    {op:'write', key, data} -> {ok:true}
//                    {op:'stop', key} -> {ok:true}
//                    {op:'viewers', key} -> {ok:true, n}
//                    {op:'shutdown', force} -> {ok:true} | {ok:false}                               only without sessions, unless forced
//   view (stays open): {op:'attach', key, cols, rows} -> {d:'output'}... and {exit:code} at the end
//                      the view sends {i:'input'} and {r:[cols, rows]}; closing the connection detaches.
'use strict';
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const VERSION = 2;
const KEEP = 256 * 1024;            // output kept per session, replayed to a view that attaches
const IDLE_MS = 10 * 60 * 1000;     // a host without sessions goes after this long
const WIN = process.platform === 'win32';

// ---------------------------------------------------------------- what needs no pty (also used by the tests)

/** Single-quoted for the shell of this system: nothing inside is expanded. The same rules as shellQuote in src/core/starters.ts. */
function quote(value, win = WIN) {
  if (win) return "'" + value.replace(/["\u201c\u201d]/g, '\u201d').replace(/['\u2018\u2019\u201a\u201b]/g, "''") + "'";
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/** The program that runs a command line. The same as shellFor in src/core/ptyhost.ts. */
function shellFor(command, win = WIN) {
  if (win) {
    const base = ['-NoLogo', '-ExecutionPolicy', 'Bypass'];
    if (!command) return { file: 'powershell.exe', args: base };
    return { file: 'powershell.exe', args: [...base, '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')] };
  }
  return { file: '/bin/zsh', args: command ? ['-ilc', command] : ['-il'] };
}

const PLAIN_KEYS = { Enter: '\r', Escape: '\x1b', Tab: '\t', Space: ' ', BSpace: '\x7f' };
const ARROWS = { Up: 'A', Down: 'B', Right: 'C', Left: 'D' };
/** What a key (by its tmux name) is on the wire; arrows depend on the mode the program asked for. */
function keySeq(name, appCursor) {
  if (Object.prototype.hasOwnProperty.call(PLAIN_KEYS, name)) return PLAIN_KEYS[name];
  if (Object.prototype.hasOwnProperty.call(ARROWS, name)) return (appCursor ? '\x1bO' : '\x1b[') + ARROWS[name];
  return typeof name === 'string' && Array.from(name).length === 1 ? name : '';
}

/**
 * What the owner types in a session that sleeps: `z.line` grows, the echo goes to its views. Enter ends the
 * message; text that follows at once (a paste of several lines) belongs to the same message.
 * `z.pendingEnter` is true when the last key was Enter.
 */
function sleepFeed(z, data) {
  let echo = '';
  // Keys that are no text (arrows, focus reports, mouse, paste brackets) are dropped.
  const text = String(data).replace(/\x1b\[[0-9;?<>=!]*[ -/]*[@-~]/g, '').replace(/\x1bO./g, '').replace(/\x1b/g, '').replace(/\r\n/g, '\r');
  for (const ch of text) {
    if (ch === '\r' || ch === '\n') {
      if (z.pendingEnter) z.line += '\n';
      z.pendingEnter = true;
      continue;
    }
    if (z.pendingEnter) { z.line += '\n'; z.pendingEnter = false; echo += '\r\n  '; }
    if (ch === '\x7f' || ch === '\b') {
      const chars = Array.from(z.line);
      const last = chars.pop();
      if (last !== undefined && last !== '\n') { z.line = chars.join(''); echo += '\b \b'; }
      continue;
    }
    if (ch < ' ' && ch !== '\t') continue;
    z.line += ch;
    echo += ch;
  }
  return echo;
}

/** The command that wakes a session: its resume command, with what was typed as the first message. */
function wakeCommand(cmd, line, win = WIN) {
  const text = String(line).replace(/\s+$/, '');
  if (!text.trim()) return cmd;
  // A message that begins with a dash is no option for the agent.
  return cmd + ' ' + quote(text.startsWith('-') ? ' ' + text : text, win);
}

/** The last lines of raw output without its escape codes: what a screen is read from when there is no terminal to ask. */
function plainTail(buf, lines = 50) {
  const text = String(buf).slice(-16384)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?<>=!]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][A-Za-z0-9]/g, '').replace(/\x1b./g, '').replace(/\r/g, '');
  return text.split('\n').slice(-lines).join('\n');
}

if (require.main !== module) { module.exports = { VERSION, quote, shellFor, keySeq, sleepFeed, wakeCommand, plainTail }; return; }

// ---------------------------------------------------------------- the host

const [address, appRoot] = process.argv.slice(2);
if (!address || !appRoot) { console.error('gebruik: ptyhost.js <adres> <appRoot>'); process.exit(2); }

/** A module as the editor itself ships it (no copy of our own, no native build). */
function fromEditor(name) {
  const tries = [path.join(appRoot, 'node_modules.asar', name), path.join(appRoot, 'node_modules', name), name];
  let last;
  for (const t of tries) { try { return require(t); } catch (e) { last = e; } }
  throw new Error(name + ' niet gevonden in ' + appRoot + ': ' + (last && last.message));
}
const pty = fromEditor('node-pty');
/** A terminal without a screen: it knows what each session shows (for `capture`). Without it the raw output is read. */
let Headless = null;
try { Headless = fromEditor('@xterm/headless').Terminal || null; } catch { Headless = null; }

/** key -> { proc|null, created, buf, views:Set<socket>, size:[c,r], term|null, sleep|null } */
const sessions = new Map();
let idleTimer = null;

const send = (sock, obj) => { try { if (!sock.destroyed) sock.write(JSON.stringify(obj) + '\n'); } catch { /* gone */ } };
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, Math.floor(Number.isFinite(Number(n)) ? Number(n) : lo)));
const isDir = dir => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } };

function watchIdle() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  if (!sessions.size) idleTimer = setTimeout(() => { if (!sessions.size) shutdown(); }, IDLE_MS);
}

function record(cols, rows) {
  const c = clamp(cols || 200, 2, 1000), r = clamp(rows || 50, 2, 500);
  let term = null;
  if (Headless) { try { term = new Headless({ cols: c, rows: r, scrollback: 200, allowProposedApi: true }); } catch { term = null; } }
  return { proc: null, created: Math.floor(Date.now() / 1000), buf: '', views: new Set(), size: [c, r], term, sleep: null };
}

/** Output of a session: kept for a view that attaches later, drawn on its own screen, and sent to every view. */
function output(s, d) {
  s.buf += d;
  if (s.buf.length > KEEP * 1.5) {
    // Cut on a line start, so a replay never begins halfway an escape sequence.
    const from = s.buf.length - KEEP;
    const nl = s.buf.indexOf('\n', from);
    s.buf = s.buf.slice(nl >= 0 ? nl + 1 : from);
  }
  if (s.term) { try { s.term.write(d); } catch { /* a screen that cannot draw is not asked */ } }
  for (const v of s.views) send(v, { d });
}

/** The session is over: its views hear it and close. */
function drop(key, s, code) {
  if (sessions.get(key) !== s) return;
  sessions.delete(key);
  if (s.sleep && s.sleep.timer) clearTimeout(s.sleep.timer);
  s.sleep = null;
  for (const v of s.views) { send(v, { exit: code }); try { v.end(); } catch { /* gone */ } }
  try { if (s.term) s.term.dispose(); } catch { /* gone */ }
  watchIdle();
}

function kill(proc) { try { if (proc) proc.kill(); } catch { /* gone */ } }

/** Runs a program in a session. A program that was replaced meanwhile (respawn, sleep) no longer speaks for it. */
function run(key, s, file, args, cwd, env) {
  const proc = pty.spawn(file, args || [], { name: 'xterm-256color', cols: s.size[0], rows: s.size[1], cwd, env: env || process.env, useConpty: true });
  s.proc = proc;
  proc.onData(d => { if (s.proc === proc) output(s, d); });
  proc.onExit(e => { if (s.proc === proc) { s.proc = null; drop(key, s, e.exitCode); } });
}

function start(m) {
  if (sessions.has(m.key)) return { ok: true };       // another window was first
  if (!isDir(m.cwd)) return { ok: false, error: 'Map bestaat niet meer: ' + m.cwd };
  const s = record(m.cols, m.rows);
  try { run(m.key, s, m.file, m.args, m.cwd, m.env); } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  sessions.set(m.key, s);
  watchIdle();
  return { ok: true };
}

/** Another program takes the place of what the session runs: that one ends, the session and its views stay. */
function respawn(m) {
  const s = sessions.get(m.key);
  if (!s) return { ok: false, error: 'De sessie is er niet meer.' };
  if (!isDir(m.cwd)) return { ok: false, error: 'Map bestaat niet meer: ' + m.cwd };
  const old = s.proc;
  s.proc = null;
  if (s.sleep && s.sleep.timer) clearTimeout(s.sleep.timer);
  s.sleep = null;
  kill(old);
  try { run(m.key, s, m.file, m.args, m.cwd, m.env); } catch (e) { drop(m.key, s, 1); return { ok: false, error: String(e && e.message || e) }; }
  return { ok: true };
}

// What an agent switched on goes off: the other screen buffer, a hidden cursor, bracketed paste, the mouse, keyboard protocols.
const PLAIN_SCREEN = '\x1b[?1049l\x1b[?25h\x1b[?2004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[<u\x1b[>4;0m\x1b[0m\x1b[2J\x1b[H';

/**
 * The session falls asleep (or starts asleep): its program stops and holds no memory, its place and its views
 * stay. <statusDir>/<key>.sleep holds the command that wakes it (written by the extension); Enter in a view
 * runs it, with what was typed as the first message. What resources/sleep.sh does under tmux.
 */
function sleep(m) {
  let s = sessions.get(m.key);
  if (!s) {
    if (!isDir(m.cwd)) return { ok: false, error: 'Map bestaat niet meer: ' + m.cwd };
    s = record(m.cols, m.rows);
    sessions.set(m.key, s);
  }
  const old = s.proc;
  s.proc = null;
  kill(old);
  if (s.sleep && s.sleep.timer) clearTimeout(s.sleep.timer);
  let cmd = '';
  try { cmd = fs.readFileSync(path.join(m.statusDir, m.key + '.sleep'), 'utf8'); } catch { cmd = ''; }
  s.sleep = { cwd: m.cwd, env: m.env, statusDir: m.statusDir, cmd, line: '', pendingEnter: false, timer: null };
  s.buf = '';
  const now = new Date();
  const since = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
  output(s, PLAIN_SCREEN + (cmd
    ? '\r\n  \x1b[2m\ud83d\udca4 Slaapt sinds ' + since + ' en gebruikt geen geheugen.\x1b[0m\r\n  Typ je bericht en druk op Enter om verder te gaan. Alleen Enter maakt hem wakker zonder bericht.\r\n\r\n\u203a '
    : '\r\n\r\n  Deze sessie slaapt, maar weet niet meer hoe hij verder moet.\r\n  Sluit hem en open de taak opnieuw.\r\n'));
  watchIdle();
  return { ok: true };
}

function wake(key, s) {
  const z = s.sleep;
  if (!z || sessions.get(key) !== s) return;
  s.sleep = null;
  try { fs.unlinkSync(path.join(z.statusDir, key + '.sleep')); } catch { /* gone */ }
  try { fs.writeFileSync(path.join(z.statusDir, key + '.woke'), ''); } catch { /* the extension counts from its last report */ }
  output(s, '\r\n  Wordt wakker\u2026\r\n');
  const sh = shellFor(wakeCommand(z.cmd, z.line));
  try { run(key, s, sh.file, sh.args, z.cwd, z.env); }
  catch (e) { output(s, '\r\n  ' + String(e && e.message || e) + '\r\n'); drop(key, s, 1); }
}

/** Keys for a session: to its program, or to the line of a session that sleeps. */
function input(key, s, data) {
  if (s.sleep) {
    const z = s.sleep;
    if (!z.cmd) return;
    const echo = sleepFeed(z, data);
    if (echo) output(s, echo);
    if (z.timer) { clearTimeout(z.timer); z.timer = null; }
    // A paste of several lines comes in one go: only an Enter that nothing follows ends the message.
    if (z.pendingEnter) z.timer = setTimeout(() => wake(key, s), 60);
    return;
  }
  try { if (s.proc) s.proc.write(data); } catch { /* ended */ }
}

/** The size a view wants: remembered, so the redraw of an attach never puts an older size back. */
function resize(s, cols, rows) {
  s.want = [clamp(cols, 2, 1000), clamp(rows, 2, 500)];
  setSize(s, s.want[0], s.want[1]);
}
function setSize(s, cols, rows) {
  const c = clamp(cols, 2, 1000), r = clamp(rows, 2, 500);
  s.size = [c, r];
  try { if (s.proc) s.proc.resize(c, r); } catch { /* it just ended */ }
  try { if (s.term) s.term.resize(c, r); } catch { /* gone */ }
}

/** What the session's screen shows now, as lines of text. */
function capture(s, done) {
  if (!s.term) { done(plainTail(s.buf)); return; }
  const read = () => {
    try {
      const b = s.term.buffer.active;
      const lines = [];
      for (let y = 0; y < s.term.rows; y++) { const line = b.getLine(b.baseY + y); lines.push(line ? line.translateToString(true) : ''); }
      done(lines.join('\n'));
    } catch { done(plainTail(s.buf)); }
  };
  // Output that is still being drawn comes first.
  try { s.term.write('', read); } catch { read(); }
}

/** Presses keys one after the other, each as a keystroke of its own (a program may read one key per read). */
function press(key, s, keys, done) {
  const list = (Array.isArray(keys) ? keys : []).slice(0, 64);
  const next = i => {
    if (i >= list.length || sessions.get(key) !== s) { done(); return; }
    const appCursor = !!(s.term && s.term.modes && s.term.modes.applicationCursorKeysMode);
    const seq = keySeq(list[i], appCursor);
    if (seq) input(key, s, seq);
    setTimeout(() => next(i + 1), 40);
  };
  next(0);
}

function stop(key) {
  const s = sessions.get(key);
  if (!s) return;
  const old = s.proc;
  s.proc = null;
  kill(old);
  // ConPTY can keep a child alive for a moment; the record goes now, the exit event finds nothing.
  drop(key, s, 0);
}

function attach(sock, m) {
  const s = sessions.get(m.key);
  if (!s) { send(sock, { exit: 0 }); sock.end(); return null; }
  s.views.add(sock);
  if (s.buf) send(sock, { d: s.buf });
  // A redraw: a full-screen program (Claude Code) paints itself again on a change of size.
  const cols = clamp(m.cols, 2, 1000), rows = clamp(m.rows, 2, 500);
  s.want = [cols, rows];
  if (s.proc) {
    setSize(s, cols, Math.max(2, rows - 1));
    setTimeout(() => { if (sessions.get(m.key) === s) setSize(s, s.want[0], s.want[1]); }, 60);
  } else setSize(s, cols, rows);
  sock.on('close', () => s.views.delete(sock));
  return s;
}

function handle(sock) {
  let rest = '';
  let view = null;
  let viewKey = '';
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
      if (!m || typeof m !== 'object') continue;
      if (view) {
        if (sessions.get(viewKey) !== view) continue;       // the session ended: the view closes by itself
        if (typeof m.i === 'string') input(viewKey, view, m.i);
        else if (Array.isArray(m.r)) resize(view, m.r[0], m.r[1]);
        continue;
      }
      const s = typeof m.key === 'string' ? sessions.get(m.key) : undefined;
      const answer = obj => { send(sock, obj); sock.end(); };
      switch (m.op) {
        case 'ping': answer({ ok: true, version: VERSION, pid: process.pid, sessions: sessions.size }); break;
        case 'list': answer({ ok: true, sessions: [...sessions].map(([key, x]) => ({ key, created: x.created, pid: x.proc ? x.proc.pid : 0, asleep: !!x.sleep })) }); break;
        case 'start': answer(start(m)); break;
        case 'respawn': answer(respawn(m)); break;
        case 'sleep': answer(sleep(m)); break;
        case 'capture': if (s) capture(s, text => answer({ ok: true, text })); else answer({ ok: true, text: '' }); break;
        case 'press': if (s) press(m.key, s, m.keys, () => answer({ ok: true })); else answer({ ok: true }); break;
        case 'write': if (s && typeof m.data === 'string') input(m.key, s, m.data); answer({ ok: true }); break;
        case 'stop': stop(m.key); answer({ ok: true }); break;
        case 'viewers': answer({ ok: true, n: s ? s.views.size : 0 }); break;
        case 'shutdown':
          if (sessions.size && !m.force) answer({ ok: false, error: 'Er lopen nog sessies.' });
          else { send(sock, { ok: true }); sock.end(); setTimeout(shutdown, 50); }
          break;
        case 'attach': view = attach(sock, m); viewKey = m.key; break;
        default: answer({ ok: false, error: 'onbekend: ' + m.op });
      }
    }
  });
}

const server = net.createServer(handle);
function shutdown() {
  for (const key of [...sessions.keys()]) stop(key);
  server.close();
  if (!WIN) { try { fs.unlinkSync(address); } catch { /* gone */ } }
  process.exit(0);
}
server.on('error', e => {
  if (e.code !== 'EADDRINUSE') { console.error(e); process.exit(1); }
  // Another host may be listening already: then this one is not needed.
  const probe = net.connect(address, () => { probe.destroy(); process.exit(0); });
  probe.on('error', () => {
    if (WIN) process.exit(1);
    try { fs.unlinkSync(address); } catch { /* gone */ }       // a socket file left by a host that died
    server.listen(address);
  });
});
server.listen(address, () => watchIdle());
process.on('SIGTERM', shutdown);
process.on('uncaughtException', e => { try { fs.appendFileSync(path.join(path.dirname(process.argv[1]), 'ptyhost.log'), new Date().toISOString() + ' ' + (e && e.stack || e) + '\n'); } catch { /* nowhere to write */ } });
