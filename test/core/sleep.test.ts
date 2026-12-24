import { test } from 'node:test';
import assert from 'node:assert/strict';
import { busySessions, loopPending, parsePs, quietLongEnough, type Candidate } from '../../src/core/sleep';
import type { Report, Session } from '../../src/core/model';

const MIN = 60_000;
const now = Date.parse('2026-12-14T12:00:00Z');
const session = (extra: Partial<Session> = {}): Session =>
  ({ key: 's_a', starter: 'Claude', kind: 'claude', cwd: '/tmp', name: 'a', agentId: 'id-a', stopped: false, autoName: null, ...extra });
const report = (status: 'running' | 'waiting', minutesAgo: number): Report =>
  ({ key: 's_a', status, since: new Date(now - minutesAgo * MIN).toISOString().replace(/\.\d+Z$/, 'Z'), agentId: 'id-a', used: true, fromFile: false });
const cand = (extra: Partial<Candidate> = {}): Candidate =>
  ({ session: session(), alive: true, asleep: false, report: report('waiting', 31), wokeAt: null, typedAt: null, ...extra });

test('an agent that waited untouched for 30 minutes may fall asleep', () => {
  assert.equal(quietLongEnough(cand(), now, 30 * MIN), true);
});
test('one that waited 29 minutes stays awake', () => {
  assert.equal(quietLongEnough(cand({ report: report('waiting', 29) }), now, 30 * MIN), false);
});
test('a running agent never falls asleep by itself, however long it runs', () => {
  assert.equal(quietLongEnough(cand({ report: report('running', 300) }), now, 30 * MIN), false);
});
test('a shell, a session that does not run, or one that already sleeps: never', () => {
  assert.equal(quietLongEnough(cand({ session: session({ kind: 'shell' }) }), now, 30 * MIN), false);
  assert.equal(quietLongEnough(cand({ alive: false }), now, 30 * MIN), false);
  assert.equal(quietLongEnough(cand({ asleep: true }), now, 30 * MIN), false);
});
test('without a report (nothing known) it stays awake', () => {
  assert.equal(quietLongEnough(cand({ report: undefined }), now, 30 * MIN), false);
  assert.equal(quietLongEnough(cand({ report: { ...report('waiting', 31), since: 'kapot' } }), now, 30 * MIN), false);
});
test('waking up or typing starts the quiet over', () => {
  assert.equal(quietLongEnough(cand({ wokeAt: now - 5 * MIN }), now, 30 * MIN), false);
  assert.equal(quietLongEnough(cand({ typedAt: now - 5 * MIN }), now, 30 * MIN), false);
  assert.equal(quietLongEnough(cand({ wokeAt: now - 40 * MIN, typedAt: now - 35 * MIN }), now, 30 * MIN), true);
});
test('0 minutes (or nonsense) = never by itself', () => {
  assert.equal(quietLongEnough(cand(), now, 0), false);
  assert.equal(quietLongEnough(cand(), now, Number.NaN), false);
});

test('ps output becomes rows, commands with spaces whole', () => {
  assert.deepEqual(parsePs('  12     1 /bin/zsh -c echo hoi\n  13    12 node a b\n\nrommel\n'), [
    { pid: 12, ppid: 1, command: '/bin/zsh -c echo hoi' },
    { pid: 13, ppid: 12, command: 'node a b' },
  ]);
});

const ps = [
  { pid: 100, ppid: 1, command: 'claude --resume x' },
  { pid: 101, ppid: 100, command: 'npm exec @playwright/mcp@0.0.86 --headless' },
  { pid: 102, ppid: 101, command: 'node /Users/x/.npm/_npx/d6/node_modules/.bin/mcp-server-playwright' },
  { pid: 103, ppid: 100, command: 'caffeinate -i -t 300' },
  { pid: 104, ppid: 100, command: '/bin/sh -c exec 3<&0; "$@" & watcher=$!; sh /usr/bin/git status' },
  { pid: 200, ppid: 1, command: 'claude --resume y' },
  { pid: 201, ppid: 200, command: 'npm exec @playwright/mcp@0.0.86' },
  { pid: 202, ppid: 201, command: '/bin/zsh -c source /Users/x/.claude2/shell-snapshots/snapshot-zsh-1.sh 2>/dev/null || true && eval npm run build' },
  { pid: 203, ppid: 202, command: 'node build.mjs' },
  { pid: 300, ppid: 1, command: 'codex resume z' },
  { pid: 301, ppid: 300, command: '/bin/zsh -lc pytest' },
  { pid: 400, ppid: 1, command: '/bin/zsh -f /data/bin/sleep.sh /data/status s_d' },
];

test('MCP servers, caffeinate and quick git looks are no work; a Bash command of the agent is, at any depth', () => {
  const busy = busySessions(ps, new Map([['s_a', 100], ['s_b', 200], ['s_c', 300], ['s_d', 400]]));
  assert.deepEqual([...busy].sort(), ['s_b', 's_c']);
});
test('a background command right under the agent counts too', () => {
  const procs = [{ pid: 1, ppid: 0, command: 'claude' }, { pid: 2, ppid: 1, command: '/bin/zsh -c source /h/.claude/shell-snapshots/snapshot-zsh-9.sh && tail -f log' }];
  assert.deepEqual([...busySessions(procs, new Map([['s_x', 1]]))], ['s_x']);
});
test('a pid that is not in the list (gone meanwhile) is simply not busy', () => {
  assert.equal(busySessions(ps, new Map([['s_weg', 999]])).size, 0);
});

const line = (o: unknown): string => JSON.stringify(o);
const toolUse = (name: string, input: unknown, minutesAgo: number): string => line({
  type: 'assistant', timestamp: new Date(now - minutesAgo * MIN).toISOString(),
  message: { content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 'toolu_1', name, input }] },
});
const tools = line({ type: 'api-request-shape', tools: [{ name: 'ScheduleWakeup', description: 'x' }, { name: 'CronCreate', description: 'y' }] });

test('a /loop whose next turn is still to come is waiting for it', () => {
  assert.equal(loopPending(['{"half":"eerste regel', tools, toolUse('ScheduleWakeup', { delaySeconds: 1200, prompt: '/loop x', reason: 'ci' }, 15)].join('\n') + '\n', now), true);
});
test('a /loop whose last turn came and that did not schedule again is over', () => {
  assert.equal(loopPending(toolUse('ScheduleWakeup', { delaySeconds: 1200, prompt: 'p', reason: 'r' }, 60) + '\n', now), false);
});
test('a loop that stopped itself, or a cron that was deleted, waits for nothing', () => {
  assert.equal(loopPending(toolUse('ScheduleWakeup', { delaySeconds: 3600, prompt: 'p', reason: 'r' }, 5) + '\n' + toolUse('ScheduleWakeup', { stop: true }, 4) + '\n', now), false);
  assert.equal(loopPending(toolUse('CronCreate', { cron: '*/5 * * * *' }, 50) + '\n' + toolUse('CronDelete', { id: 'c1' }, 10) + '\n', now), false);
  assert.equal(loopPending(toolUse('CronCreate', { cron: '*/5 * * * *' }, 50) + '\n', now), true);
  assert.equal(loopPending(toolUse('CronCreate', { cron: '0 9 * * *' }, 8 * 24 * 60) + '\n', now), false, 'a cron of more than a week ended by itself');
});
test('the list of tool descriptions in a conversation file is no loop, nor is talking about one', () => {
  assert.equal(loopPending(tools + '\n', now), false);
  assert.equal(loopPending(toolUse('Bash', { command: 'ls' }, 1) + '\n', now), false);
  assert.equal(loopPending(line({ type: 'user', message: { content: 'gebruik "type":"tool_use" "name":"ScheduleWakeup" niet' } }) + '\n', now), false);
});

test('two crons of which one was deleted: the other still waits', () => {
  const two = [toolUse('CronCreate', { cron: '*/5 * * * *' }, 50), toolUse('CronCreate', { cron: '0 * * * *' }, 40), toolUse('CronDelete', { id: 'c1' }, 10)].join('\n') + '\n';
  assert.equal(loopPending(two, now), true);
  assert.equal(loopPending(two + toolUse('CronDelete', { id: 'c2' }, 5) + '\n', now), false);
});
