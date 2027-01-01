import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { openDb, ensureCategories, resetDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { runMonitorJob } from '../src/monitor-cron.js';

// The SEO monitor's "run now" fallback (POST /api/admin/monitor/run). The point of the route is that
// a missed daily run can be repeated without a laptop and without pasting a token, so the two things
// worth testing are that only an admin can reach it and that it starts the job through the same path
// the scheduler uses.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let server;
let base;
let db;
// Every child process the route asked for, so the test can prove a real job would have started.
const spawned = [];

function fakeSpawn(cmd, args, opts) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  spawned.push({ cmd, args, env: (opts && opts.env) || {} });
  setImmediate(() => {
    child.stdout.emit('data', 'fake monitor output');
    child.emit('close', 0);
  });
  return child;
}

const call = (method, url, { body, cookie } = {}) =>
  fetch(base + url, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

async function register(email, handle) {
  const res = await call('POST', '/api/auth/register', { body: { email, handle, password: 'password123' } });
  assert.equal(res.status, 200, 'the test user registers');
  return res.headers.get('set-cookie').split(';')[0];
}

before(async () => {
  db = await openDb(process.env.TEST_DATABASE_URL || null);
  if (process.env.TEST_DATABASE_URL) await resetDb(db);
  await ensureCategories(db);
  const app = createApp({ db, publicDir: path.join(root, 'public'), rateLimits: false, monitorSpawn: fakeSpawn });
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.close();
  await db.close();
});

test('monitor run: a signed-out caller is refused', async () => {
  const res = await call('POST', '/api/admin/monitor/run', { body: { job: 'ga4' } });
  assert.equal(res.status, 401);
  assert.equal(spawned.length, 0, 'nothing was started');
});

test('monitor run: an ordinary member is refused', async () => {
  const cookie = await register('monitor-member@t.test', 'monmember');
  const res = await call('POST', '/api/admin/monitor/run', { body: { job: 'ga4' }, cookie });
  assert.equal(res.status, 403);
  assert.equal(spawned.length, 0, 'nothing was started');
});

test('monitor run: an admin starts a named job, and only once per five minutes', async () => {
  await register('monitor-admin@t.test', 'monadmin');
  await db.run("UPDATE users SET role = 'admin' WHERE email = 'monitor-admin@t.test'");
  const login = await call('POST', '/api/auth/login', { body: { login: 'monitor-admin@t.test', password: 'password123' } });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];

  const bad = await call('POST', '/api/admin/monitor/run', { body: { job: 'nope' }, cookie });
  assert.equal(bad.status, 400, 'an unknown job name is refused');
  assert.equal(spawned.length, 0);

  const ok = await call('POST', '/api/admin/monitor/run', { body: { job: 'ga4' }, cookie });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.deepEqual({ started: body.started, job: body.job }, { started: true, job: 'ga4' });
  assert.equal(spawned.length, 1, 'one child process was spawned');
  assert.match(spawned[0].args.at(-1), /^ga4$/, 'the job name is the last argument');
  assert.match(spawned[0].args[0], /scripts[\\/]seo-monitor\.mjs$/, 'it runs the monitor script');

  // A second start straight after is refused: two runs would race over the same sheet rows.
  const again = await call('POST', '/api/admin/monitor/run', { body: { job: 'gsc' }, cookie });
  assert.equal(again.status, 429);
  assert.equal(spawned.length, 1, 'still only one job');
});

test('monitor run: a job that is already running is not started twice', async () => {
  // A child that never closes, so the job stays "running" for the length of this test.
  const stuck = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    return child;
  };
  const first = await runMonitorJob({ name: 'crawl', spawnFn: stuck, log: () => {} });
  const second = await runMonitorJob({ name: 'crawl', spawnFn: stuck, log: () => {} });
  assert.equal(first.started, true);
  assert.equal(second.started, false);
  assert.match(second.message, /already running/);
});

test('monitor run: an unknown job name is rejected before anything spawns', async () => {
  await assert.rejects(() => runMonitorJob({ name: 'nonsense', spawnFn: () => assert.fail('must not spawn'), log: () => {} }), /unknown monitor job/);
});
