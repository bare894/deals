import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, ensureCategories, resetDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { emailFromIdToken, monitorSheetId } from '../src/google-consent.js';
import { createSession } from '../src/auth.js';
import { monitorRefreshToken } from '../src/monitor-cron.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let server;
let base;
let db;
// What the fake Google endpoints answer for the next consent.
let tokenReply;
let sheetStatus;

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const b64url = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
// An id_token is only read for its claims: Google signs it, we never verify it here.
const idToken = (email) => `${b64url({ alg: 'RS256' })}.${b64url({ email, email_verified: true })}.sig`;

async function fakeFetch(url) {
  const u = String(url);
  if (u.startsWith('https://oauth2.googleapis.com/token')) return json(tokenReply.body, tokenReply.status);
  if (u.startsWith('https://sheets.googleapis.com/')) return json(sheetStatus === 200 ? { values: [['key', 'value']] } : { error: { code: sheetStatus } }, sheetStatus);
  if (u.startsWith('https://openidconnect.googleapis.com/v1/userinfo')) return json({ email: 'fallback@t.test' });
  return json({ error: 'unexpected' }, 400);
}

before(async () => {
  db = await openDb(process.env.TEST_DATABASE_URL || null);
  if (process.env.TEST_DATABASE_URL) await resetDb(db);
  await ensureCategories(db);
  const app = createApp({
    db,
    publicDir: path.join(root, 'public'),
    rateLimits: false,
    oauth: { google: { clientId: 'gid', clientSecret: 'gsecret' } },
    consentFetch: fakeFetch,
  });
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.close();
  await db.close();
});

const consent = (query) => fetch(`${base}/oauth-callback${query}`);
const stored = () => db.get('SELECT refresh_token, account_email, scopes FROM seo_monitor_cred WHERE id = 1');

test('id_token email is read, and the monitor sheet id comes from the monitor config', () => {
  assert.equal(emailFromIdToken(idToken('owner@t.test')), 'owner@t.test');
  assert.equal(emailFromIdToken('not-a-jwt'), null);
  assert.equal(emailFromIdToken(''), null);
  assert.match(monitorSheetId(), /^[A-Za-z0-9_-]{20,}$/);
});

test('a consent on the right account stores the token and names the account', async () => {
  tokenReply = { status: 200, body: { access_token: 'at', refresh_token: 'rt-first', id_token: idToken('owner@t.test'), scope: 'a b' } };
  sheetStatus = 200;
  const res = await consent('?code=good-code');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /SEO monitor connected/);
  assert.match(html, /owner@t\.test/);
  assert.doesNotMatch(html, /rt-first/); // the token itself is never put on the page
  const row = await stored();
  assert.equal(row.refresh_token, 'rt-first');
  assert.equal(row.account_email, 'owner@t.test');
  // The scheduler prefers the stored token over the env var.
  assert.equal(await monitorRefreshToken(db, { GOOGLE_REFRESH_TOKEN: 'env-token' }), 'rt-first');
});

test('a consent on an account that cannot open the sheet is refused and changes nothing', async () => {
  tokenReply = { status: 200, body: { access_token: 'at', refresh_token: 'rt-wrong', id_token: idToken('someone.else@t.test') } };
  sheetStatus = 403;
  const res = await consent('?code=wrong-account-code');
  assert.equal(res.status, 403);
  const html = await res.text();
  assert.match(html, /Wrong Google account/);
  assert.match(html, /someone\.else@t\.test/);
  assert.match(html, /Nothing was saved/);
  assert.equal((await stored()).refresh_token, 'rt-first'); // the working token is untouched
});

test('a failed exchange stores nothing and says so', async () => {
  tokenReply = { status: 400, body: { error: 'invalid_grant', error_description: 'Bad Request' } };
  sheetStatus = 200;
  const res = await consent('?code=expired-code');
  assert.equal(res.status, 400);
  const html = await res.text();
  assert.match(html, /Could not connect/);
  assert.match(html, /invalid_grant/);
  assert.equal((await stored()).refresh_token, 'rt-first');
});

test('a link with no code explains itself and stores nothing', async () => {
  const res = await consent('');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /No code in this link/);
  const cancelled = await consent('?error=access_denied');
  assert.match(await cancelled.text(), /access_denied/);
  assert.equal((await stored()).refresh_token, 'rt-first');
});

test('a new consent replaces the stored token', async () => {
  tokenReply = { status: 200, body: { access_token: 'at', refresh_token: 'rt-second', id_token: idToken('owner@t.test') } };
  sheetStatus = 200;
  const res = await consent('?code=fresh-code');
  assert.equal(res.status, 200);
  assert.equal((await stored()).refresh_token, 'rt-second');
  assert.equal(await monitorRefreshToken(db, { GOOGLE_REFRESH_TOKEN: 'env-token' }), 'rt-second');
});

test('without a stored token the scheduler falls back to the env var', async () => {
  await db.run('DELETE FROM seo_monitor_cred');
  assert.equal(await monitorRefreshToken(db, { GOOGLE_REFRESH_TOKEN: 'env-token' }), 'env-token');
  assert.equal(await monitorRefreshToken(null, { GOOGLE_REFRESH_TOKEN: 'env-token' }), 'env-token');
  assert.equal(await monitorRefreshToken(null, {}), '');
});

test('the short link builds Google\'s consent URL from the client this server holds', async () => {
  const res = await fetch(`${base}/connect-monitor?as=owner%40t.test`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  const to = new URL(res.headers.get('location'));
  assert.equal(to.origin, 'https://accounts.google.com');
  assert.equal(to.searchParams.get('client_id'), 'gid'); // the configured client, not one from the message
  assert.equal(to.searchParams.get('redirect_uri'), `${base}/oauth-callback`);
  assert.equal(to.searchParams.get('access_type'), 'offline');
  assert.equal(to.searchParams.get('prompt'), 'consent');
  assert.equal(to.searchParams.get('login_hint'), 'owner@t.test');
  const scopes = String(to.searchParams.get('scope')).split(' ');
  for (const s of ['openid', 'email', 'https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/analytics.readonly', 'https://www.googleapis.com/auth/webmasters.readonly']) {
    assert.ok(scopes.includes(s), `missing scope ${s}`);
  }
});

test('the short link ignores anything that is not an email address in ?as=', async () => {
  const res = await fetch(`${base}/connect-monitor?as=%3Cscript%3E`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.equal(new URL(res.headers.get('location')).searchParams.get('login_hint'), null);
  const plain = await fetch(`${base}/connect-monitor`, { redirect: 'manual' });
  assert.equal(plain.status, 302);
});

test('every visit to the link and the callback leaves one line saying what happened', async () => {
  const events = () => db.all('SELECT outcome, account_email, detail FROM google_consent_log ORDER BY id');
  await db.run('DELETE FROM google_consent_log');

  await fetch(`${base}/connect-monitor?as=owner%40t.test`, { redirect: 'manual' });
  let rows = await events();
  assert.deepEqual(rows.map((r) => r.outcome), ['link_opened']);
  assert.equal(rows[0].account_email, 'owner@t.test');

  await consent('');
  tokenReply = { status: 400, body: { error: 'invalid_grant' } };
  await consent('?code=bad');
  tokenReply = { status: 200, body: { access_token: 'at', refresh_token: 'rt-log', id_token: idToken('someone.else@t.test') } };
  sheetStatus = 403;
  await consent('?code=wrong');
  tokenReply = { status: 200, body: { access_token: 'at', refresh_token: 'rt-log2', id_token: idToken('owner@t.test') } };
  sheetStatus = 200;
  await consent('?code=good');

  rows = await events();
  assert.deepEqual(rows.map((r) => r.outcome), ['link_opened', 'no_code', 'exchange_failed', 'wrong_account', 'connected']);
  assert.equal(rows[2].detail, 'invalid_grant');
  assert.equal(rows[3].account_email, 'someone.else@t.test');
  assert.equal(rows[4].account_email, 'owner@t.test');
});

test('an admin can read the connection and the log', async () => {
  const admin = await db.get("INSERT INTO users (email, handle, password_hash, role, created_at) VALUES (?, ?, '', 'admin', ?) RETURNING id", 'boss@t.test', 'boss', Date.now());
  const { token } = await createSession(db, admin.id);
  const res = await fetch(`${base}/api/admin/google-consent`, { headers: { cookie: `sid=${token}` } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.connected.account, 'owner@t.test');
  assert.ok(body.events.length >= 5);
  assert.equal(body.events[0].outcome, 'connected');
  await db.run('DELETE FROM users WHERE id = ?', admin.id);
});
