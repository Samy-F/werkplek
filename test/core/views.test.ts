import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pty, Views } from '../../src/core/views';

class FakePty implements Pty {
  written: string[] = [];
  size: [number, number] = [0, 0];
  killed = false;
  private data: ((d: string) => void)[] = [];
  private exit: ((e: { exitCode: number }) => void)[] = [];
  onData(cb: (d: string) => void) { this.data.push(cb); return { dispose: () => { this.data = this.data.filter(x => x !== cb); } }; }
  onExit(cb: (e: { exitCode: number }) => void) { this.exit.push(cb); return { dispose: () => { this.exit = this.exit.filter(x => x !== cb); } }; }
  write(d: string) { this.written.push(d); }
  resize(c: number, r: number) { this.size = [c, r]; }
  kill() { this.killed = true; }
  emit(d: string) { for (const cb of this.data) cb(d); }
  end() { for (const cb of this.exit) cb({ exitCode: 0 }); }
}

function setup() {
  const ptys: { file: string; args: string[]; opts: { cols: number; rows: number; env: Record<string, string> }; pty: FakePty }[] = [];
  const sent: [string, string][] = [];
  const ended: [string, string][] = [];
  const views = new Views({
    spawn: (file, args, opts) => { const pty = new FakePty(); ptys.push({ file, args, opts, pty }); return pty; },
    attach: key => ({ file: '/bin/tmux', args: ['attach', '-t', `=${key}`] }),
    send: (id, d) => sent.push([id, d]), ended: (id, key) => ended.push([id, key]), flushMs: 1,
  });
  return { views, ptys, sent, ended };
}
const tick = (ms = 5): Promise<void> => new Promise(r => setTimeout(r, ms));

test('a view attaches to its session at the size of its terminal, with a clean environment', () => {
  const { views, ptys } = setup();
  views.attach('v1', 's_a', 120, 40);
  assert.equal(ptys.length, 1);
  assert.deepEqual(ptys[0].args, ['attach', '-t', '=s_a']);
  assert.deepEqual([ptys[0].opts.cols, ptys[0].opts.rows], [120, 40]);
  assert.equal(ptys[0].opts.env.COLORTERM, 'truecolor');
  assert.equal(ptys[0].opts.env.CLAUDE_CONFIG_DIR, undefined);
  assert.deepEqual([...views.keys()], ['s_a']);
});

test('output is gathered into one message; typing and resizing go to the session', async () => {
  const { views, ptys, sent } = setup();
  views.attach('v1', 's_a', 80, 24);
  ptys[0].pty.emit('a'); ptys[0].pty.emit('b'); ptys[0].pty.emit('c');
  await tick();
  assert.deepEqual(sent, [['v1', 'abc']]);
  views.input('v1', 'ls\r');
  views.resize('v1', 100.7, 1);
  assert.deepEqual(ptys[0].pty.written, ['ls\r']);
  assert.deepEqual(ptys[0].pty.size, [100, 2]);
});

test('closing a view stops nothing but the view; a view that ends by itself is reported once', async () => {
  const { views, ptys, ended } = setup();
  views.attach('v1', 's_a', 80, 24);
  views.attach('v2', 's_b', 80, 24);
  views.detach('v1');
  assert.equal(ptys[0].pty.killed, true);
  ptys[0].pty.end();
  assert.deepEqual(ended, [], 'a view we closed ourselves is not reported');
  ptys[1].pty.end();
  assert.deepEqual(ended, [['v2', 's_b']]);
  assert.equal(views.keys().size, 0);
});

test('a second attach with the same id replaces the first view', () => {
  const { views, ptys } = setup();
  views.attach('v1', 's_a', 80, 24);
  views.attach('v1', 's_b', 80, 24);
  assert.equal(ptys[0].pty.killed, true);
  assert.deepEqual([...views.keys()], ['s_b']);
  views.detachSession('s_b');
  assert.equal(ptys[1].pty.killed, true);
});
