process.env.TZ = 'Europe/Amsterdam';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { Todoist, demoSource, readToken } from '../../src/core/todoist';

const TOKEN = 'geheim-token-123';
const NOW = new Date('2026-11-24T14:00:00+01:00');

type Call = { url: URL; method: string; auth: string | null; body: string | null };
function fake(handler: (url: URL, n: number) => { status?: number; body?: unknown } | Error) {
  const calls: Call[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ url, method, auth: new Headers(init?.headers).get('authorization'), body: typeof init?.body === 'string' ? init.body : null });
    assert.ok(method === 'GET' || url.pathname.endsWith('/close') || url.pathname.endsWith('/tasks'), 'the extension only reads Todoist; its writes are ticking a task off and making one');
    const out = handler(url, calls.length);
    if (out instanceof Error) throw out;
    return new Response(out.status === 204 ? null : JSON.stringify(out.body ?? {}), { status: out.status ?? 200 });
  }) as typeof fetch;
  return { fetchFn, calls };
}
const task = (id: string, date: string, extra: Record<string, unknown> = {}) =>
  ({ id, content: `taak ${id}`, due: { date }, day_order: -1, child_order: 0, priority: 1, ...extra });
const isTasks = (url: URL): boolean => url.pathname.endsWith('/tasks/filter');

test('today() asks for the same list as Vandaag, with the token as bearer', async () => {
  const { fetchFn, calls } = fake(url => (isTasks(url) ? { body: { results: [task('a', '2026-11-24')] } } : { body: { items: [] } }));
  const out = await new Todoist(TOKEN, fetchFn, () => NOW).today();
  assert.equal(out.ok, true);
  const first = calls.find(c => isTasks(c.url))!;
  assert.equal(first.url.origin + first.url.pathname, 'https://api.todoist.com/api/v1/tasks/filter');
  assert.equal(first.url.searchParams.get('query'), '(today | overdue) & (!assigned | assigned to: me)');
  assert.equal(first.url.searchParams.get('limit'), '200');
  assert.equal(first.auth, `Bearer ${TOKEN}`);
});

test('today() pages through the cursor and stops on a repeated one', async () => {
  const { fetchFn, calls } = fake(url => {
    if (!isTasks(url)) return { body: { items: [] } };
    const cursor = url.searchParams.get('cursor');
    if (!cursor) return { body: { results: [task('a', '2026-11-24')], next_cursor: 'c1' } };
    if (cursor === 'c1') return { body: { results: [task('b', '2026-11-24')], next_cursor: 'c2' } };
    return { body: { results: [task('c', '2026-11-24'), task('a', '2026-11-24')], next_cursor: 'c2' } };
  });
  const out = await new Todoist(TOKEN, fetchFn, () => NOW).today();
  assert.ok(out.ok);
  assert.deepEqual(out.tasks.map(t => t.id), ['a', 'b', 'c']);
  assert.equal(calls.filter(c => isTasks(c.url)).length, 3);
});

test('overdue tasks come before today\'s, each in Todoist\'s order', async () => {
  const results = [
    task('today-free-p1', '2026-11-24', { priority: 4, child_order: 9 }),
    task('today-hand-2', '2026-11-24', { day_order: 2 }),
    task('over-new', '2026-11-23', { priority: 4 }),
    task('today-free-p4', '2026-11-24', { priority: 1, child_order: 1 }),
    task('today-hand-1', '2026-11-24', { day_order: 1 }),
    task('over-old-p4', '2026-11-20', { priority: 1 }),
    task('over-old-p1', '2026-11-20', { priority: 4 }),
  ];
  const { fetchFn } = fake(url => (isTasks(url) ? { body: { results } } : { body: { items: [] } }));
  const out = await new Todoist(TOKEN, fetchFn, () => NOW).today();
  assert.ok(out.ok);
  assert.deepEqual(out.tasks.map(t => t.id),
    ['over-old-p1', 'over-old-p4', 'over-new', 'today-hand-1', 'today-hand-2', 'today-free-p1', 'today-free-p4']);
  assert.equal(out.tasks[0].title, 'taak over-old-p1');
});

test('a due time in another zone counts on its local day', async () => {
  const results = [task('late', '2026-11-23T23:30:00Z'), task('yesterday', '2026-11-23')];
  const { fetchFn } = fake(url => (isTasks(url) ? { body: { results } } : { body: { items: [] } }));
  const out = await new Todoist(TOKEN, fetchFn, () => NOW).today();
  assert.ok(out.ok);
  assert.deepEqual(out.tasks.map(t => t.id), ['yesterday', 'late']);   // 23:30Z is 00:30 on the 24th in Amsterdam
});

test('a task without a due date or with a broken shape is skipped, the rest loads', async () => {
  const results = [{ id: 'zonder', content: 'geen datum' }, null, task('goed', '2026-11-24')];
  const { fetchFn } = fake(url => (isTasks(url) ? { body: { results } } : { body: { items: [] } }));
  const out = await new Todoist(TOKEN, fetchFn, () => NOW).today();
  assert.ok(out.ok);
  assert.deepEqual(out.tasks.map(t => t.id), ['goed']);
});

test('what was ticked off today comes from the completed list since local midnight', async () => {
  const { fetchFn, calls } = fake(url => (isTasks(url) ? { body: { results: [] } } : { body: { items: [{ id: 't5', completed_at: '2026-11-24T10:00:00Z' }, { id: 't6' }] } }));
  const out = await new Todoist(TOKEN, fetchFn, () => NOW).today();
  assert.ok(out.ok);
  assert.deepEqual([...out.tickedOffToday].sort(), ['t5', 't6']);
  const done = calls.find(c => c.url.pathname.endsWith('/tasks/completed/by_completion_date'))!;
  assert.equal(new Date(done.url.searchParams.get('since')!).toISOString(), '2026-11-23T23:00:00.000Z');
  assert.equal(new Date(done.url.searchParams.get('until')!).toISOString(), NOW.toISOString());
});

test('a failing completed list does not hide today\'s tasks', async () => {
  const { fetchFn } = fake(url => (isTasks(url) ? { body: { results: [task('a', '2026-11-24')] } } : { status: 500 }));
  const out = await new Todoist(TOKEN, fetchFn, () => NOW).today();
  assert.ok(out.ok);
  assert.deepEqual(out.tasks.map(t => t.id), ['a']);
  assert.equal(out.tickedOffToday.size, 0);
});

test('a 401 or 403 gives unauthorized', async () => {
  for (const status of [401, 403]) {
    const { fetchFn } = fake(() => ({ status }));
    assert.deepEqual(await new Todoist(TOKEN, fetchFn, () => NOW).today(), { ok: false, reason: 'unauthorized' });
  }
});

test('a network error or a server error gives offline, and never throws', async () => {
  const down = fake(() => new Error(`connect ECONNREFUSED — Bearer ${TOKEN}`));
  assert.deepEqual(await new Todoist(TOKEN, down.fetchFn, () => NOW).today(), { ok: false, reason: 'offline' });
  const broken = fake(() => ({ status: 502 }));
  assert.deepEqual(await new Todoist(TOKEN, broken.fetchFn, () => NOW).today(), { ok: false, reason: 'offline' });
});

test('the token is read from the same keychain entry as Vandaag', async () => {
  const seen: string[][] = [];
  const token = await readToken(async (file, args) => { seen.push([file, ...args]); return '  abc123\n'; });
  assert.equal(token, 'abc123');
  assert.deepEqual(seen, [['/usr/bin/security', 'find-generic-password', '-s', 'com.samyfarahat.vandaag', '-a', 'todoist-token', '-w']]);
});

test('no keychain entry gives null', async () => {
  assert.equal(await readToken(async () => { throw new Error('could not be found'); }), null);
  assert.equal(await readToken(async () => '\n'), null);
});

test('the demo source gives the tasks of sketch v7 without any network', async () => {
  const out = await demoSource(path.resolve(__dirname, '../../../test/fixtures/tasks.json')).today();
  assert.ok(out.ok);
  assert.deepEqual(out.tasks.map(t => t.title),
    ['Pizzeria webwinkel testen', 'Flyer IJssalon afronden', 'Onderzoeksvoorstel nakijken', 'Offerte Pizzeria Roma sturen']);
  assert.deepEqual([...out.tickedOffToday], ['t5']);
});

test('close() ticks one task off with a POST and the token; a refusal or a dead line is a reason, never an exception', async () => {
  const { fetchFn, calls } = fake(() => ({ status: 204 }));
  assert.deepEqual(await new Todoist(TOKEN, fetchFn, () => NOW).close('a/1'), { ok: true });
  assert.equal(calls.length, 1);
  assert.ok(String(calls[0].url).endsWith('/api/v1/tasks/a%2F1/close'));
  assert.equal(calls[0].auth, `Bearer ${TOKEN}`);
  const refused = fake(() => ({ status: 401 }));
  assert.deepEqual(await new Todoist(TOKEN, refused.fetchFn, () => NOW).close('a'), { ok: false, reason: 'unauthorized' });
  const dead = (async () => { throw new Error('offline'); }) as typeof fetch;
  assert.deepEqual(await new Todoist(TOKEN, dead, () => NOW).close('a'), { ok: false, reason: 'offline' });
});

test('add() makes a task that is due today; a refusal or a dead line is a reason', async () => {
  const { fetchFn, calls } = fake(() => ({ body: { id: 'nieuw' } }));
  assert.deepEqual(await new Todoist(TOKEN, fetchFn, () => NOW).add('Bel de drukker'), { ok: true });
  assert.ok(String(calls[0].url).endsWith('/api/v1/tasks'));
  assert.equal(calls[0].auth, `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(calls[0].body ?? ''), { content: 'Bel de drukker', due_string: 'today' });
  const refused = fake(() => ({ status: 403 }));
  assert.deepEqual(await new Todoist(TOKEN, refused.fetchFn, () => NOW).add('x'), { ok: false, reason: 'unauthorized' });
  const broken = fake(() => ({ status: 500 }));
  assert.deepEqual(await new Todoist(TOKEN, broken.fetchFn, () => NOW).add('x'), { ok: false, reason: 'offline' });
});

test('open() reads every open task (all pages), today\'s or not, with or without a date', async () => {
  const { fetchFn, calls } = fake(url => {
    if (!url.pathname.endsWith('/tasks')) return { body: {} };
    return url.searchParams.get('cursor') === 'p2'
      ? { body: { results: [{ id: 'c', content: 'Later deze week', due: { date: '2026-11-28' } }] } }
      : { body: { results: [{ id: 'a', content: 'Zonder datum', description: ' uitleg ' }, { id: 'b', content: 'Vandaag', due: { date: '2026-11-24' } }, { nope: 1 }], next_cursor: 'p2' } };
  });
  const out = await new Todoist(TOKEN, fetchFn, () => NOW).open();
  assert.deepEqual(out, { ok: true, tasks: [{ id: 'a', title: 'Zonder datum', description: 'uitleg' }, { id: 'b', title: 'Vandaag' }, { id: 'c', title: 'Later deze week' }] });
  assert.ok(calls.every(c => c.method === 'GET' && c.auth === `Bearer ${TOKEN}`));
  assert.equal(calls[0].url.searchParams.get('limit'), '200');
});

test('open(): a refusal is unauthorized, a dead line offline, never an exception', async () => {
  assert.deepEqual(await new Todoist(TOKEN, fake(() => ({ status: 401 })).fetchFn).open(), { ok: false, reason: 'unauthorized' });
  assert.deepEqual(await new Todoist(TOKEN, fake(() => new Error('net')).fetchFn).open(), { ok: false, reason: 'offline' });
  assert.deepEqual(await new Todoist(TOKEN, fake(() => ({ status: 500 })).fetchFn).open(), { ok: false, reason: 'offline' });
});
