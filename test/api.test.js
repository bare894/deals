import { generateKeyPairSync } from 'node:crypto';
import { createPush } from '../src/push.js';
import { createRepo } from '../src/repo.js';
import { runAlertJob, prunePageViews, matchesPhrase, phraseWords } from '../src/alerts.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, ensureCategories, resetDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let server;
let base;
let db;

const sentMail = [];
before(async () => {
  // In-memory Postgres (PGlite) by default; TEST_DATABASE_URL runs against a real server (wiped first).
  db = await openDb(process.env.TEST_DATABASE_URL || null);
  if (process.env.TEST_DATABASE_URL) await resetDb(db);
  await ensureCategories(db);
  const pw = hashPassword('password123');
  const add = (handle, role) =>
    db.run('INSERT INTO users (email, handle, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)', `${handle}@t.test`, handle, pw, role, Date.now());
  await add('admin', 'admin');
  await add('mod', 'moderator');
  await add('poster', 'user');
  await add('voter', 'user');
  await add('troll', 'user');
  for (const handle of ['exp1', 'exp2', 'exp3', 'exp4']) await add(handle, 'user');
  const app = createApp({
    db,
    publicDir: path.join(root, 'public'),
    rateLimits: false,
    approvedStores: null, // the suite posts from stand-in shops; the store allowlist has its own test
    // amzn.in/d/… stands in for an Amazon short link that leads to a product page with the poster's tag.
    resolveUrl: async (u) => (new URL(u).hostname === 'amzn.in' ? new URL('https://www.amazon.in/Glimbo-Toaster/dp/B0SHORT123?tag=poster-21') : u),
    amazonTag: 'test-21',
    mailer: { configured: true, send: async (m) => void sentMail.push(m) },
    signupNotifyEmail: 'owner@t.test',
    priceDropDelayMs: 10,
    scraper: async () => ({ ok: true, reason: null, fields: { title: 'Scraped Title', imageUrl: 'https://cdn.x.com/i.jpg', price: 10, fullPrice: 20, store: 'Shop' } }),
  });
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.close();
  await db.close();
});

function client() {
  let cookie = '';
  const call = async (method, p, body, headers = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: res.status, data };
  };
  return {
    get: (p) => call('GET', p),
    post: (p, b = {}, h) => call('POST', p, b, h),
    patch: (p, b = {}) => call('PATCH', p, b),
    put: (p, b = {}) => call('PUT', p, b),
    del: (p, b = {}) => call('DELETE', p, b),
    raw: call,
    login: async (login) => {
      const r = await call('POST', '/api/auth/login', { login, password: 'password123' });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      return r.data.user;
    },
  };
}

const dealBody = (url, extra = {}) => ({ url, title: 'Test Deal Widget', categoryId: 1, price: '19.99', fullPrice: '39.99', store: 'Shop', details: 'Use code X', ...extra });

test('end-to-end: auth, submit, dedup, vote, comment, bookmark, moderation', async (t) => {
  const anon = client();
  const poster = client();
  const voter = client();
  const mod = client();
  const admin = client();
  const troll = client();
  const posterUser = await poster.login('poster');
  await voter.login('voter');
  await mod.login('mod');
  await admin.login('admin@t.test');
  const trollUser = await troll.login('troll');

  let dealId;
  await t.test('submit requires sign-in', async () => {
    assert.equal((await anon.post('/api/deals', dealBody('https://shop.com/p/1'))).status, 401);
  });

  await t.test('submit + prefill', async () => {
    const pre = await poster.post('/api/deals/prefill', { url: 'https://shop.com/p/1?utm_source=x' });
    assert.equal(pre.status, 200);
    assert.equal(pre.data.fields.title, 'Scraped Title');
    // Browser extension: the page snapshot is read first; the server only fetches to fill gaps (here: image).
    const snap = '<meta property="og:title" content="Snapshot Title"><meta property="product:price:amount" content="499"><span>M.R.P.: ₹999</span>';
    const fromExt = await poster.post('/api/deals/prefill', { url: 'https://shop.com/p/ext', html: snap });
    assert.equal(fromExt.status, 200);
    assert.deepEqual([fromExt.data.fields.title, fromExt.data.fields.price, fromExt.data.fields.fullPrice], ['Snapshot Title', 499, 999]);
    assert.equal(fromExt.data.fields.imageUrl, 'https://cdn.x.com/i.jpg'); // gap filled from the fetched page
    const r = await poster.post('/api/deals', dealBody('https://shop.com/p/1?utm_source=x'));
    assert.equal(r.status, 200, JSON.stringify(r.data));
    dealId = r.data.deal.id;
    assert.equal(r.data.deal.discountPct, 50);
    assert.equal(r.data.deal.price, 19.99);
    // Rupee input formats, including lakh grouping.
    const inr = await poster.post('/api/deals', dealBody('https://shop.com/inr', { price: '₹1,29,999', fullPrice: 'Rs. 1,49,900' }));
    assert.equal(inr.status, 200, JSON.stringify(inr.data));
    assert.deepEqual([inr.data.deal.price, inr.data.deal.fullPrice], [129999, 149900]);
  });

  await t.test('validation errors', async () => {
    assert.equal((await poster.post('/api/deals', dealBody('https://shop.com/v', { categoryId: 999 }))).status, 400);
    assert.equal((await poster.post('/api/deals', dealBody('https://shop.com/v', { price: '-1' }))).status, 400);
    assert.equal((await poster.post('/api/deals', dealBody('https://shop.com/v', { fullPrice: '5' }))).status, 400);
    assert.equal((await poster.post('/api/deals', dealBody('javascript:alert(1)'))).status, 400);
    assert.equal((await poster.post('/api/deals', dealBody('https://shop.com/v', { imageUrl: 'javascript:alert(1)' }))).status, 400);
  });

  await t.test('duplicate URL (with tracking noise) is blocked with a link to the existing deal', async () => {
    for (const url of ['http://www.shop.com/p/1/', 'https://shop.com/p/1?ref=abc&gclid=1#x']) {
      const r = await voter.post('/api/deals', dealBody(url));
      assert.equal(r.status, 409);
      assert.equal(r.data.duplicate.id, dealId);
      assert.equal((await voter.post('/api/deals/prefill', { url })).status, 409);
    }
  });

  await t.test('concurrent duplicate submits: exactly one wins (DB unique index)', async () => {
    const results = await Promise.all([poster.post('/api/deals', dealBody('https://race.com/x')), voter.post('/api/deals', dealBody('https://race.com/x'))]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  });

  await t.test('listing + detail are public', async () => {
    const list = await anon.get('/api/deals');
    assert.ok(list.data.items.some((d) => d.id === dealId));
    const detail = await anon.get(`/api/deals/${dealId}`);
    assert.equal(detail.data.deal.details, 'Use code X');
    assert.equal(detail.data.deal.canEdit, false);
    const home = await anon.get('/api/home');
    assert.equal(home.data.forYouPersonalized, false);
    assert.ok(Array.isArray(home.data.latest));
  });

  await t.test('voting rules', async () => {
    assert.equal((await anon.post(`/api/deals/${dealId}/vote`, { value: 1 })).status, 401);
    assert.equal((await poster.post(`/api/deals/${dealId}/vote`, { value: 1 })).status, 403, 'self-vote blocked');
    let r = await voter.post(`/api/deals/${dealId}/vote`, { value: 1 });
    assert.deepEqual([r.data.myVote, r.data.score], [1, 1]);
    r = await voter.post(`/api/deals/${dealId}/vote`, { value: 1 });
    assert.equal(r.data.score, 1, 'idempotent');
    r = await voter.post(`/api/deals/${dealId}/vote`, { value: -1 });
    assert.deepEqual([r.data.score, r.data.upvotes, r.data.downvotes], [-1, 0, 1]);
    r = await voter.post(`/api/deals/${dealId}/vote`, { value: 0 });
    assert.equal(r.data.score, 0);
    await voter.post(`/api/deals/${dealId}/vote`, { value: 1 });
    assert.equal((await voter.get(`/api/deals/${dealId}`)).data.deal.myVote, 1);
    assert.equal((await voter.post(`/api/deals/${dealId}/vote`, { value: 5 })).status, 400);
  });

  await t.test('downvote reasons and the expiry workflow', async () => {
    const adminUser = client();
    await adminUser.login('mod');
    const queue = async (status = '') => (await adminUser.get(`/api/admin/expiry${status}`)).data.items.map((x) => x.id);
    const others = [];
    for (const handle of ['exp1', 'exp2', 'exp3', 'exp4']) {
      const c = client();
      await c.login(handle);
      others.push(c);
    }
    assert.equal((await voter.post(`/api/deals/${dealId}/vote`, { value: -1, reason: 'bogus' })).status, 400);
    let r = await voter.post(`/api/deals/${dealId}/vote`, { value: -1, reason: 'price_high' });
    assert.deepEqual([r.data.score, r.data.expired], [-1, false]);
    assert.equal((await voter.get(`/api/deals/${dealId}`)).data.deal.priceHighVotes, 1);
    assert.deepEqual(await queue(), [], 'price votes are not reviewed');
    // One "Deal expired" vote: moderators review it, the deal stays live.
    r = await voter.post(`/api/deals/${dealId}/vote`, { value: -1, reason: 'expired' });
    assert.deepEqual([r.data.score, r.data.downvotes, r.data.expired], [-1, 1, false]);
    assert.deepEqual(await queue(), [dealId]);
    assert.equal((await adminUser.get('/api/admin/summary')).data.expiryReviews, 1);
    assert.equal((await voter.get('/api/admin/expiry')).status, 403);
    assert.equal((await anon.get(`/api/deals/${dealId}`)).data.deal.expired, false);
    r = await voter.post(`/api/deals/${dealId}/vote`, { value: 0 });
    assert.deepEqual(await queue(), [], 'taking the vote back leaves the queue');
    // A moderator says it's still live: the votes stop counting.
    await voter.post(`/api/deals/${dealId}/vote`, { value: -1, reason: 'expired' });
    assert.equal((await voter.post(`/api/deals/${dealId}/expired`, { expired: true })).status, 403);
    assert.equal((await adminUser.post(`/api/deals/${dealId}/expired`, { expired: false })).status, 200);
    assert.deepEqual(await queue(), []);
    await voter.post(`/api/deals/${dealId}/vote`, { value: 0 });
    // A moderator confirms it: expired, in the Expired list, off the home page and out of All deals
    // (every sort, and search), but its own page still opens and says so.
    await voter.post(`/api/deals/${dealId}/vote`, { value: -1, reason: 'expired' });
    assert.equal((await adminUser.post(`/api/deals/${dealId}/expired`, { expired: true })).status, 200);
    assert.deepEqual([await queue(), await queue('?status=expired')], [[], [dealId]]);
    const onHome = async () => (await anon.get('/api/home')).data.latest.some((x) => x.id === dealId);
    assert.equal(await onHome(), false);
    for (const qs of ['', '?sort=hot', `?q=${encodeURIComponent((await anon.get(`/api/deals/${dealId}`)).data.deal.title)}`]) {
      assert.equal((await anon.get(`/api/deals${qs}`)).data.items.some((x) => x.id === dealId), false, `listed in /api/deals${qs}`);
    }
    assert.equal((await anon.get(`/api/deals/${dealId}`)).data.deal.expired, true);
    assert.equal((await voter.post(`/api/deals/${dealId}/vote`, { value: 0 })).data.expired, true, 'the decision outlasts the vote');
    await adminUser.post(`/api/deals/${dealId}/expired`, { expired: false });
    // Five different people: expired automatically, shown in the Expired list.
    await voter.post(`/api/deals/${dealId}/vote`, { value: -1, reason: 'expired' });
    for (const [i, c] of others.slice(0, 3).entries()) assert.equal((await c.post(`/api/deals/${dealId}/vote`, { value: -1, reason: 'expired' })).data.expired, false, `vote ${i + 2}`);
    assert.equal((await others[3].post(`/api/deals/${dealId}/vote`, { value: -1, reason: 'expired' })).data.expired, true);
    assert.deepEqual([await queue(), await queue('?status=expired')], [[], [dealId]]);
    let item = (await adminUser.get('/api/admin/expiry?status=expired')).data.items[0];
    assert.deepEqual([item.expiredVotes, item.expiredBy], [5, null]);
    assert.ok(item.offers[0].url);
    // The poster can't overrule the community; a moderator can.
    assert.equal((await poster.post(`/api/deals/${dealId}/expired`, { expired: false })).status, 403);
    assert.equal((await poster.get(`/api/deals/${dealId}`)).data.deal.canRestoreExpired, false);
    assert.equal((await adminUser.post(`/api/deals/${dealId}/expired`, { expired: false })).status, 200);
    for (const c of others) await c.post(`/api/deals/${dealId}/vote`, { value: 0 });
    // The poster can mark their own deal and undo that, which leaves pending votes for review.
    await voter.post(`/api/deals/${dealId}/vote`, { value: -1, reason: 'expired' });
    assert.equal((await poster.post(`/api/deals/${dealId}/expired`, { expired: true })).status, 200);
    item = (await adminUser.get('/api/admin/expiry?status=expired')).data.items[0];
    assert.equal(item.expiredByPoster, true);
    assert.equal((await poster.post(`/api/deals/${dealId}/expired`, { expired: false })).data.expired, false);
    assert.deepEqual(await queue(), [dealId]);
    await adminUser.post(`/api/deals/${dealId}/expired`, { expired: false });
    await voter.post(`/api/deals/${dealId}/vote`, { value: 1 });
  });

  await t.test('comments: public read, signed-in write', async () => {
    assert.equal((await anon.post(`/api/deals/${dealId}/comments`, { body: 'hi' })).status, 401);
    const c = await troll.post(`/api/deals/${dealId}/comments`, { body: '<script>alert(1)</script> buy elsewhere' });
    assert.equal(c.status, 200);
    const list = await anon.get(`/api/deals/${dealId}/comments`);
    assert.equal(list.data.comments.length, 1);
    assert.equal((await voter.post(`/api/comments/${c.data.comment.id}/report`, { reason: 'spam' })).status, 200);
    assert.equal((await voter.post(`/api/comments/${c.data.comment.id}/report`, { reason: 'bogus' })).status, 400);
  });

  await t.test('only the poster can edit', async () => {
    assert.equal((await voter.patch(`/api/deals/${dealId}`, dealBody('https://shop.com/p/1'))).status, 403);
    // A moderator can't edit it, an admin can: only the description changes, the title and price stay.
    assert.equal((await mod.patch(`/api/deals/${dealId}`, { details: 'x' })).status, 403);
    const before = (await anon.get(`/api/deals/${dealId}`)).data.deal;
    const byAdmin = await admin.patch(`/api/deals/${dealId}`, { details: 'A longer description for search engines.' });
    assert.equal(byAdmin.status, 200, JSON.stringify(byAdmin.data));
    assert.deepEqual([byAdmin.data.deal.details, byAdmin.data.deal.title, byAdmin.data.deal.price], ['A longer description for search engines.', before.title, before.price]);
    // An admin's price edit lands on the deal's best listing. Deals ops corrects stale prices on listings
    // other people posted (25 Dec), and that edit used to vanish while the API still answered 200.
    const adminPriced = await admin.patch(`/api/deals/${dealId}`, { price: '1', details: 'A longer description for search engines.' });
    assert.equal(adminPriced.status, 200);
    assert.equal(adminPriced.data.deal.price, 1, "an admin can correct a price somebody else posted");
    const r = await poster.patch(`/api/deals/${dealId}`, dealBody('https://shop.com/p/1', { title: 'Edited title' }));
    assert.equal(r.status, 200);
    assert.equal(r.data.deal.title, 'Edited title');
    // Editing the price, MRP and store updates the poster's store listing and the deal's best price.
    const priced = await poster.patch(`/api/deals/${dealId}`, dealBody('https://shop.com/p/1', { title: 'Edited title', price: '14.50', fullPrice: '29.00' }));
    assert.equal(priced.status, 200);
    assert.equal(priced.data.deal.price, 14.5);
    assert.equal(priced.data.deal.fullPrice, 29);
    assert.equal(priced.data.deal.discountPct, 50);
    assert.equal((await anon.get(`/api/deals/${dealId}`)).data.deal.price, 14.5);
    assert.equal((await poster.patch(`/api/deals/${dealId}`, dealBody('https://shop.com/p/1', { price: '40', fullPrice: '30' }))).status, 400, 'MRP below price is refused');
  });

  await t.test('bookmarks + for-you personalization', async () => {
    assert.equal((await voter.put(`/api/deals/${dealId}/bookmark`)).status, 200);
    assert.equal((await voter.get('/api/me/bookmarks')).data.items.length, 1);
    assert.equal((await voter.get('/api/home')).data.forYouPersonalized, true);
  });

  await t.test('role enforcement is server-side', async () => {
    for (const [method, p] of [['GET', '/api/admin/reports'], ['POST', `/api/admin/deals/${dealId}/remove`], ['GET', '/api/admin/audit']]) {
      assert.equal((await voter.raw(method, p, method === 'GET' ? undefined : { reason: 'x' })).status, 403, p);
    }
    assert.equal((await anon.get('/api/admin/reports')).status, 401);
    // Moderators can't manage users or categories (Admin only).
    assert.equal((await mod.get('/api/admin/users')).status, 403);
    assert.equal((await mod.post(`/api/admin/users/${trollUser.id}/role`, { role: 'moderator' })).status, 403);
    assert.equal((await mod.post('/api/admin/categories', { name: 'Pets' })).status, 403);
  });

  await t.test('moderator flow: report queue, remove deal, audit', async () => {
    assert.equal((await troll.post(`/api/deals/${dealId}/report`, { reason: 'expired', note: 'gone' })).status, 200);
    const q = await mod.get('/api/admin/reports');
    assert.ok(q.data.items.some((i) => i.targetType === 'deal' && i.targetId === dealId));
    assert.equal((await mod.post(`/api/admin/deals/${dealId}/remove`, {})).status, 400, 'reason required');
    assert.equal((await mod.post(`/api/admin/deals/${dealId}/remove`, { reason: 'expired' })).status, 200);
    assert.equal((await anon.get(`/api/deals/${dealId}`)).status, 404);
    assert.equal((await mod.get(`/api/deals/${dealId}`)).status, 200, 'mods can still view removed deals');
    assert.ok(!(await anon.get('/api/deals')).data.items.some((d) => d.id === dealId));
    const q2 = await mod.get('/api/admin/reports');
    assert.ok(!q2.data.items.some((i) => i.targetType === 'deal' && i.targetId === dealId), 'reports resolved');
    // Wishlist keeps it as "No longer available".
    const saved = (await voter.get('/api/me/bookmarks')).data.items;
    assert.equal(saved[0].status, 'removed');
    // Votes on removed deal rejected.
    assert.equal((await voter.post(`/api/deals/${dealId}/vote`, { value: -1 })).status, 404);
    const audit = await mod.get('/api/admin/audit');
    assert.equal(audit.data.scope, 'own');
    assert.equal(audit.data.items[0].action, 'remove');
  });

  await t.test('removed URL becomes re-postable; restoring the original then conflicts', async () => {
    const r = await voter.post('/api/deals', dealBody('https://shop.com/p/1'));
    assert.equal(r.status, 200);
    const restore = await mod.post(`/api/admin/deals/${dealId}/restore`, {});
    assert.equal(restore.status, 409);
  });

  await t.test('change password: needs the current one, signs out other sessions', async () => {
    const me = client();
    assert.equal((await me.post('/api/auth/register', { email: 'pw@t.test', handle: 'pwuser', password: 'oldpassword1' })).status, 200);
    const other = client();
    assert.equal((await other.post('/api/auth/login', { login: 'pwuser', password: 'oldpassword1' })).status, 200);
    assert.equal((await me.post('/api/me/password', { current: 'wrong', password: 'newpassword1' })).status, 401);
    assert.equal((await me.post('/api/me/password', { current: 'oldpassword1', password: 'short' })).status, 400);
    assert.equal((await me.post('/api/me/password', { current: 'oldpassword1', password: 'newpassword1' })).status, 200);
    assert.equal((await me.get('/api/me/bookmarks')).status, 200, 'this session stays signed in');
    assert.equal((await other.get('/api/me/bookmarks')).status, 401, 'other sessions are signed out');
    assert.equal((await client().post('/api/auth/login', { login: 'pwuser', password: 'oldpassword1' })).status, 401);
    assert.equal((await client().post('/api/auth/login', { login: 'pwuser', password: 'newpassword1' })).status, 200);
  });

  await t.test('similar deals: same category, most shared title words first, at most 10', async () => {
    const mk = async (url, title) => (await poster.post('/api/deals', dealBody(url, { title, confirmNew: true }))).data.deal.id;
    const base = await mk('https://shop.com/sim-1', 'Zorbix Turbo Blender 600W');
    const close = await mk('https://shop.com/sim-2', 'Zorbix Turbo Blender 750W Pro');
    await mk('https://shop.com/sim-3', 'Generic Steel Spoon');
    const { items } = (await anon.get(`/api/deals/${base}/similar`)).data;
    assert.equal(items[0].id, close);
    assert.ok(items.length <= 10);
    assert.ok(!items.some((x) => x.id === base));
  });

  await t.test('forgot password: emailed one-time link sets a new password and signs out everywhere', async () => {
    const me = client();
    assert.equal((await me.post('/api/auth/register', { email: 'forgot@t.test', handle: 'forgetful', password: 'oldpassword1' })).status, 200);
    sentMail.length = 0;
    const unknown = await client().post('/api/auth/forgot', { email: 'nobody@t.test' });
    assert.equal(unknown.status, 200, 'same answer for unknown emails');
    assert.equal(sentMail.length, 0);
    assert.equal((await client().post('/api/auth/forgot', { email: 'Forgot@T.test' })).status, 200);
    assert.equal(sentMail.length, 1);
    assert.equal(sentMail[0].to, 'forgot@t.test');
    const token = sentMail[0].text.match(/reset-password\?token=([\w-]+)/)[1];
    assert.equal((await client().post('/api/auth/reset', { token: 'bogus', password: 'newpassword1' })).status, 400);
    assert.equal((await client().post('/api/auth/reset', { token, password: 'short' })).status, 400);
    assert.equal((await client().post('/api/auth/reset', { token, password: 'newpassword1' })).status, 200);
    assert.equal((await client().post('/api/auth/reset', { token, password: 'another12345' })).status, 400, 'links work once');
    assert.equal((await me.get('/api/me/bookmarks')).status, 401, 'signed out everywhere');
    assert.equal((await client().post('/api/auth/login', { login: 'forgetful', password: 'newpassword1' })).status, 200);
    assert.equal((await client().post('/api/auth/login', { login: 'forgetful', password: 'oldpassword1' })).status, 401);
  });

  await t.test('page views are logged for signed-in users and steer For You', async () => {
    const mk = async (url, title) => (await poster.post('/api/deals', dealBody(url, { title, confirmNew: true }))).data.deal.id;
    const seen = await mk('https://shop.com/pv-1', 'Qwopper Espresso Machine 15 Bar');
    const like = await mk('https://shop.com/pv-2', 'Qwopper Espresso Grinder Pro');
    const viewer = client();
    assert.equal((await viewer.post('/api/auth/register', { email: 'pv@t.test', handle: 'pageviewer', password: 'password123' })).status, 200);
    assert.equal((await anon.post('/api/pageview', { path: `/deals/${seen}` })).status, 200, 'signed-out visits are ignored');
    assert.equal((await viewer.post('/api/pageview', { path: `/deals/${seen}/qwopper-espresso-machine-15-bar` })).status, 200);
    assert.equal((await viewer.post('/api/pageview', { path: '/c/electronics' })).status, 200);
    assert.equal((await viewer.post('/api/pageview', { path: '/admin/deals' })).status, 200);
    const u = await db.get("SELECT id FROM users WHERE handle = 'pageviewer'");
    const rows = await db.all('SELECT path, deal_id, category_id FROM page_views WHERE user_id = ? ORDER BY id', u.id);
    assert.deepEqual(rows.map((r) => r.path), [`/deals/${seen}/qwopper-espresso-machine-15-bar`, '/c/electronics'], 'admin pages are not logged');
    assert.equal(rows[0].deal_id, seen);
    assert.ok(rows[1].category_id);
    const home = (await viewer.get('/api/home')).data;
    assert.equal(home.forYouPersonalized, true);
    assert.equal(home.forYou[0].id, like, 'a deal like the one they viewed comes first');
  });

  await t.test('deal alerts: a new deal that matches an app user\'s views is pushed to their device', async () => {
    const viewer = client();
    assert.equal((await viewer.post('/api/auth/login', { login: 'pageviewer', password: 'password123' })).status, 200);
    assert.equal((await viewer.post('/api/push/token', { token: 'device-token-1' })).status, 200);
    assert.equal((await anon.post('/api/push/token', { token: 'x' })).status, 401);
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const env = { FIREBASE_SERVICE_ACCOUNT: JSON.stringify({ project_id: 'sd-test', client_email: 'push@sd-test.iam', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }) };
    const calls = [];
    const fetchImpl = async (url, opts) => {
      calls.push({ url, body: opts.body });
      if (url.includes('oauth2')) return { ok: true, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
      return { ok: true, text: async () => '' };
    };
    const push = createPush({ db, repo: createRepo(db), env, fetchImpl, log: { error() {} } });
    assert.equal(push.enabled, true);
    const match = (await poster.post('/api/deals', dealBody('https://shop.com/pv-3', { title: 'Qwopper Espresso Tamper Steel', confirmNew: true }))).data.deal.id;
    assert.equal((await push.notifyNewDeal(match)).sent, 1);
    const fcm = calls.find((c) => c.url.includes('fcm.googleapis.com'));
    const msg = JSON.parse(fcm.body).message;
    assert.equal(msg.token, 'device-token-1');
    assert.equal(msg.data.kind, 'deal_alert');
    assert.match(msg.data.url, new RegExp(`^/deals/${match}/qwopper-espresso-tamper-steel$`));
    const unrelated = (await poster.post('/api/deals', dealBody('https://shop.com/pv-4', { title: 'Zentrix Garden Hose 20m', category: 'Home & Kitchen', confirmNew: true }))).data.deal.id;
    assert.equal((await push.notifyNewDeal(unrelated)).sent, 0, 'no alert for deals outside their interests');
    assert.equal((await viewer.del('/api/push/token', { token: 'device-token-1' })).status, 200);
    assert.equal((await push.notifyNewDeal(match)).sent, 0, 'signed-out devices get nothing');
  });

  await t.test('alerts: add, edit, delete, at most 10, matched hourly and pushed once', async () => {
    const me = client();
    assert.equal((await me.post('/api/auth/register', { email: 'alerts@t.test', handle: 'alerter', password: 'password123' })).status, 200);
    assert.equal((await anon.get('/api/alerts')).status, 401);
    const add = await me.post('/api/alerts', { phrase: '  Glimbo   Kettle ' });
    assert.equal(add.status, 200);
    assert.equal(add.data.alert.phrase, 'Glimbo Kettle');
    assert.equal((await me.post('/api/alerts', { phrase: 'glimbo kettle' })).status, 409, 'no duplicates');
    assert.equal((await me.post('/api/alerts', { phrase: 'x' })).status, 400);
    for (let i = 2; i <= 10; i++) assert.equal((await me.post('/api/alerts', { phrase: `thing ${i}` })).status, 200);
    const eleventh = await me.post('/api/alerts', { phrase: 'one too many' });
    assert.equal(eleventh.status, 400);
    assert.match(eleventh.data.error, /up to 10 alerts/);
    const list = (await me.get('/api/alerts')).data;
    assert.equal(list.items.length, 10);
    assert.equal(list.max, 10);
    const thing2 = list.items.find((a) => a.phrase === 'thing 2');
    assert.equal((await me.patch(`/api/alerts/${thing2.id}`, { phrase: 'Zorpo Lamp' })).status, 200);
    const thing3 = list.items.find((a) => a.phrase === 'thing 3');
    assert.equal((await me.del(`/api/alerts/${thing3.id}`)).status, 200);
    assert.equal((await poster.del(`/api/alerts/${thing2.id}`)).status, 404, "can't touch someone else's alert");
    assert.equal((await me.get('/api/alerts')).data.items.length, 9);

    // The hourly job: matching deals posted after the alert, one push per user, never twice.
    const meRow = await db.get("SELECT id FROM users WHERE handle = 'alerter'");
    const pushes = [];
    const push = { sendToUser: async (userId, message, opts) => (pushes.push({ userId, message, opts }), true) };
    const kettle = (await poster.post('/api/deals', dealBody('https://shop.com/al-1', { title: 'Glimbo Electric Kettle 1.7L', confirmNew: true }))).data.deal.id;
    await poster.post('/api/deals', dealBody('https://shop.com/al-2', { title: 'Unrelated Toaster', confirmNew: true }));
    const r1 = await runAlertJob({ db, repo: createRepo(db), push, log: {} });
    assert.equal(r1.matches, 1);
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].userId, meRow.id);
    assert.match(pushes[0].message.title, /Glimbo Kettle/);
    assert.equal(pushes[0].message.data.deal_id, String(kettle));
    assert.equal(pushes[0].message.data.kind, 'search_alert');
    const r2 = await runAlertJob({ db, repo: createRepo(db), push, log: {} });
    assert.equal(r2.matches, 0, 'a deal is announced once per alert');
    assert.equal(pushes.length, 1);
    assert.equal((await me.get('/api/alerts')).data.items.find((a) => a.phrase === 'Glimbo Kettle').matches, 1);
    // Housekeeping: page views older than 60 days are deleted.
    await db.run("INSERT INTO page_views (user_id, path, viewed_at) VALUES (?, '/old', ?)", meRow.id, Date.now() - 61 * 86_400_000);
    assert.ok((await prunePageViews({ db })) >= 1);
    assert.equal((await db.get("SELECT COUNT(*) AS n FROM page_views WHERE path = '/old'")).n, 0);
  });

  await t.test('blocking hides a user\'s deals and comments; reported comments can get their author banned', async () => {
    const me = client();
    assert.equal((await me.post('/api/auth/register', { email: 'blocker@t.test', handle: 'blocker', password: 'password123' })).status, 200);
    const pest = client();
    assert.equal((await pest.post('/api/auth/register', { email: 'pest@t.test', handle: 'pest', password: 'password123' })).status, 200);
    const pestId = (await db.get("SELECT id FROM users WHERE handle = 'pest'")).id;
    const theirDeal = (await pest.post('/api/deals', dealBody('https://shop.com/blk-1', { title: 'Vexmo Pest Deal Speaker', confirmNew: true }))).data.deal.id;
    const host = (await poster.post('/api/deals', dealBody('https://shop.com/blk-2', { title: 'Hostly Desk Lamp', confirmNew: true }))).data.deal.id;
    const { comment } = (await pest.post(`/api/deals/${host}/comments`, { body: 'you are all idiots' })).data;

    assert.equal((await me.post('/api/blocks', { userId: (await db.get("SELECT id FROM users WHERE handle = 'blocker'")).id })).status, 400, "can't block yourself");
    assert.equal((await me.post('/api/blocks', { userId: pestId })).status, 200);
    assert.deepEqual((await me.get('/api/blocks')).data.items.map((b) => b.handle), ['pest']);
    const home = (await me.get('/api/home')).data;
    assert.ok(!home.latest.some((d) => d.id === theirDeal), 'their deals are hidden from me');
    assert.ok(!(await me.get('/api/deals?q=Vexmo')).data.items.length, 'and from search');
    assert.ok((await anon.get('/api/deals?q=Vexmo')).data.items.length, 'but not from anyone else');
    assert.ok(!(await me.get(`/api/deals/${host}/comments`)).data.comments.some((c) => c.id === comment.id), 'their comments are hidden from me');
    assert.equal((await me.get(`/api/deals/${theirDeal}`)).data.deal.posterBlocked, true);
    assert.equal((await me.del(`/api/blocks/${pestId}`)).status, 200);
    assert.ok((await me.get(`/api/deals/${host}/comments`)).data.comments.some((c) => c.id === comment.id), 'unblocking shows them again');

    // Report the comment; it reaches Admin → Reports with its author, and an admin can ban them.
    assert.equal((await me.post(`/api/comments/${comment.id}/report`, { reason: 'offensive' })).status, 200);
    const report = (await admin.get('/api/admin/reports')).data.items.find((r) => r.targetType === 'comment' && r.targetId === comment.id);
    assert.equal(report.comment.authorId, pestId);
    assert.equal(report.comment.authorStatus, 'active');
    assert.equal((await admin.post(`/api/admin/users/${pestId}/status`, { status: 'banned', reason: 'Abusive comments' })).status, 200);
    assert.equal((await pest.get('/api/me/bookmarks')).status, 401, 'banned users are signed out');
    assert.equal((await admin.get('/api/admin/reports')).data.items.find((r) => r.targetId === comment.id).comment.authorStatus, 'banned');
  });

  await t.test('feedback: anyone can send it, moderators read and resolve it', async () => {
    assert.equal((await anon.post('/api/feedback', { message: '' })).status, 400);
    assert.equal((await anon.post('/api/feedback', { message: 'Add Croma please', email: 'nope' })).status, 400);
    assert.equal((await anon.post('/api/feedback', { message: 'Add Croma please', email: 'g@t.test', page: '/deals' })).status, 200);
    assert.equal((await poster.post('/api/feedback', { message: 'Love it', platform: 'android' })).status, 200);
    assert.equal((await poster.get('/api/admin/feedback')).status, 403);
    const list = (await admin.get('/api/admin/feedback?status=new')).data.items;
    const guest = list.find((f) => f.message === 'Add Croma please');
    assert.equal(guest.email, 'g@t.test');
    assert.equal(guest.handle, null);
    assert.equal(list.find((f) => f.message === 'Love it').platform, 'android');
    assert.ok((await admin.get('/api/admin/summary')).data.newFeedback >= 2);
    assert.equal((await admin.post(`/api/admin/feedback/${guest.id}/status`, { status: 'done' })).status, 200);
    assert.ok(!(await admin.get('/api/admin/feedback?status=new')).data.items.some((f) => f.id === guest.id));
  });

  await t.test('admin: promote, suspend, ban', async () => {
    assert.equal((await admin.post(`/api/admin/users/${trollUser.id}/role`, { role: 'admin' })).status, 400, 'cannot mint admins');
    assert.equal((await admin.post(`/api/admin/users/${trollUser.id}/status`, { status: 'suspended', reason: 'spam' })).status, 200);
    const list = await troll.get('/api/deals');
    assert.equal(list.status, 200, 'suspended users can browse');
    assert.equal((await troll.post(`/api/deals/${dealId}/comments`, { body: 'x' })).status, 403);
    assert.equal((await troll.post('/api/deals', dealBody('https://troll.com/x'))).status, 403);
    assert.equal((await admin.post(`/api/admin/users/${trollUser.id}/status`, { status: 'banned', reason: 'repeat' })).status, 200);
    assert.equal((await troll.get('/api/meta')).data.user, null, 'ban kills sessions');
    assert.equal((await client().post('/api/auth/login', { login: 'troll', password: 'password123' })).status, 403);
    // Promote poster → moderator; they can now moderate.
    assert.equal((await admin.post(`/api/admin/users/${posterUser.id}/role`, { role: 'moderator' })).status, 200);
    assert.equal((await poster.get('/api/admin/reports')).status, 200);
    const audit = await admin.get('/api/admin/audit');
    assert.equal(audit.data.scope, 'all');
    assert.ok(audit.data.items.some((a) => a.action === 'promote_moderator'));
    assert.ok(audit.data.items.some((a) => a.actor === 'mod'), 'admin sees other moderators’ actions');
  });

  await t.test('account deletion: anonymized, personal data gone, votes taken back out of scores', async () => {
    const leaver = client();
    const reg = await leaver.post('/api/auth/register', { email: 'leaver@t.test', handle: 'leaver', password: 'password123' });
    assert.equal(reg.status, 200, JSON.stringify(reg.data));
    const posted = await poster.post('/api/deals', dealBody('https://shop.com/leaver-deal', { title: 'Leaver Test Kettle', confirmNew: true }));
    assert.equal(posted.status, 200, JSON.stringify(posted.data));
    const id = posted.data.deal.id;
    const before = (await anon.get(`/api/deals/${id}`)).data.deal;
    assert.equal((await leaver.post(`/api/deals/${id}/vote`, { value: 1 })).status, 200);
    await leaver.post(`/api/deals/${id}/comments`, { body: 'bye' });
    await leaver.put(`/api/deals/${id}/bookmark`);

    const phrase = 'delete my account';
    assert.equal((await leaver.del('/api/me', { confirm: 'wrong', phrase, password: 'password123' })).status, 400);
    assert.equal((await leaver.del('/api/me', { confirm: 'LEAVER', password: 'password123' })).status, 400, 'phrase required');
    assert.equal((await leaver.del('/api/me', { confirm: 'LEAVER', phrase, password: 'nope' })).status, 401, 'password required');
    assert.equal((await admin.del('/api/me', { confirm: 'admin', phrase })).status, 403, 'admins must be demoted first');
    const del = await leaver.del('/api/me', { confirm: 'LEAVER', phrase, password: 'password123' });
    assert.equal(del.status, 200, JSON.stringify(del.data));

    const after = (await anon.get(`/api/deals/${id}`)).data.deal;
    assert.equal(after.score, before.score, 'their upvote no longer counts');
    const comments = (await anon.get(`/api/deals/${id}/comments`)).data.comments;
    assert.ok(!comments.some((c) => c.body === 'bye'), 'their comments are gone');
    assert.equal((await leaver.get('/api/me/bookmarks')).status, 401, 'signed out everywhere');
    const relogin = await anon.post('/api/auth/login', { login: 'leaver', password: 'password123' });
    assert.equal(relogin.status, 401);
    const row = await db.get("SELECT email, handle, status, password_hash FROM users WHERE email LIKE 'deleted-%'");
    assert.equal(row.status, 'deleted');
    assert.match(row.handle, /^deleted_[0-9a-f]{8}$/);
    assert.equal(row.password_hash, '');
    // The handle and email are free to use again.
    assert.equal((await client().post('/api/auth/register', { email: 'leaver@t.test', handle: 'leaver', password: 'password123' })).status, 200);
  });

  await t.test('categories: admin can add + hide', async () => {
    const c = await admin.post('/api/admin/categories', { name: 'Pets' });
    assert.equal(c.status, 200);
    assert.ok((await anon.get('/api/meta')).data.categories.some((x) => x.name === 'Pets'));
    await admin.patch(`/api/admin/categories/${c.data.id}`, { active: false });
    assert.ok(!(await anon.get('/api/meta')).data.categories.some((x) => x.name === 'Pets'));
    assert.equal((await voter.post('/api/deals', dealBody('https://pets.com/x', { categoryId: c.data.id }))).status, 400);
  });
});

test('CSRF defenses on mutating requests', async () => {
  const c = client();
  await c.login('voter');
  const form = await c.raw('POST', '/api/auth/logout', undefined, { 'content-type': 'application/x-www-form-urlencoded' });
  assert.equal(form.status, 415);
  const cross = await c.raw('POST', '/api/auth/logout', {}, { origin: 'https://evil.example' });
  assert.equal(cross.status, 403);
});

test('a drafted description is marked, and a hand edit clears the mark', async () => {
  const c = client();
  await c.login('voter');
  const r = await c.post('/api/deals', dealBody('https://draft.com/x', { title: 'Draft Marker Kettle', details: '' }));
  const id = r.data.deal.id;
  await db.run("UPDATE deals SET details = 'Draft text.', details_source = 'crawler' WHERE id = ?", id);
  assert.equal((await c.get(`/api/deals/${id}`)).data.deal.detailsSource, 'crawler');
  const adm = client();
  await adm.login('admin@t.test');
  const edited = await adm.patch(`/api/deals/${id}`, { title: 'Draft Marker Kettle', details: 'Written by hand.' });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.deal.details, 'Written by hand.');
  assert.equal(edited.data.deal.detailsSource, null, 'the draft mark goes when a person rewrites it');
});

test('deal pages render escaped Open Graph tags; SPA fallback works', async () => {
  const c = client();
  await c.login('voter');
  const r = await c.post('/api/deals', dealBody('https://og.com/x', { title: 'Big "Sale" <b>now</b>', details: '' }));
  const page = await fetch(`${base}/deals/${r.data.deal.id}`).then((res) => res.text());
  assert.match(page, /<meta property="og:title" content="Big &quot;Sale&quot; &lt;b&gt;now&lt;\/b&gt;">/);
  assert.match(page, /og:description" content="Big &quot;Sale&quot; &lt;b&gt;now&lt;\/b&gt; on Shop\. Check the current price and vote on ShareDeals\./);
  assert.match(page, /<title>Big &quot;Sale&quot; &lt;b&gt;now&lt;\/b&gt; \| ShareDeals<\/title>/);
  // The first render must not depend on a second request: the deal and its comments ride along in
  // the page, because a failed fetch used to paint the app's error screen over a good deal page.
  const boot = JSON.parse(page.match(/<script type="application\/json" id="boot-data">([\s\S]*?)<\/script>/)[1]);
  assert.equal(boot[`/api/deals/${r.data.deal.id}`]?.deal?.title, 'Big "Sale" <b>now</b>');
  assert.ok(Array.isArray(boot[`/api/deals/${r.data.deal.id}/comments`]?.comments));
  assert.match(page, /product:price:currency" content="INR"/);
  const storePage = await fetch(`${base}/store/shop`).then((res) => res.text());
  assert.match(storePage, /<title>Shop Deals &amp; Offers Today \| ShareDeals<\/title>/);
  assert.match(storePage, /meta name="description" content="Browse \d+ live deals? from Shop in India/);
  // Admin-written intro on category and store pages: admins only, shown above the list, in meta info.
  assert.equal((await c.put('/api/admin/page-intro', { kind: 'store', slug: 'shop', intro: 'Nope' })).status, 403);
  const adm = client();
  await adm.login('admin@t.test');
  assert.equal((await adm.put('/api/admin/page-intro', { kind: 'store', slug: 'nowhere', intro: 'x' })).status, 404);
  assert.equal((await adm.put('/api/admin/page-intro', { kind: 'store', slug: 'shop', intro: 'x'.repeat(601) })).status, 400);
  assert.equal((await adm.put('/api/admin/page-intro', { kind: 'store', slug: 'shop', intro: 'Shop is a <b>test</b> store.' })).status, 200);
  assert.equal((await adm.put('/api/admin/page-intro', { kind: 'category', slug: 'electronics', intro: 'Electronics intro text.' })).status, 200);
  const introStore = await fetch(`${base}/store/shop`).then((res) => res.text());
  assert.match(introStore, /<p class="page-intro">Shop is a &lt;b&gt;test&lt;\/b&gt; store\.<\/p>/);
  assert.match(await fetch(`${base}/c/electronics`).then((res) => res.text()), /<p class="page-intro">Electronics intro text\./);
  assert.equal((await c.get('/api/page-info/store/shop')).data.intro, 'Shop is a <b>test</b> store.');
  assert.equal((await adm.put('/api/admin/page-intro', { kind: 'store', slug: 'shop', intro: '' })).status, 200);
  assert.equal((await c.get('/api/page-info/store/shop')).data.intro, '');
  const home = await fetch(`${base}/`).then((res) => res.text());
  assert.match(home, /<h2>Top stores<\/h2><ul><li><a href="\/store\/shop">Shop deals<\/a> \(\d+\)/);
  assert.match(page, /More Shop deals<\/a>/);
  assert.match(home, /meta name="description" content="Find and share the best deals on Shop/);
  const spa = await fetch(`${base}/admin/users`);
  assert.equal(spa.status, 200);
  assert.match(spa.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal((await fetch(`${base}/../package.json`)).status, 404);
  assert.equal((await fetch(`${base}/%2e%2e/package.json`)).status, 404);
});

test('SEO: robots, sitemap, clean URLs, real status codes, structured data', async () => {
  const c = client();
  await c.login('voter');
  const r = await c.post('/api/deals', dealBody('https://seo.com/x', { title: 'Acme Ultra Kettle 1.5L' }));
  const id = r.data.deal.id;
  const get = (p) => fetch(base + p, { redirect: 'manual' });

  const robots = await (await get('/robots.txt')).text();
  assert.match(robots, /Disallow: \/admin/);
  assert.match(robots, /Sitemap: .*\/sitemap\.xml/);
  const sitemap = await (await get('/sitemap.xml')).text();
  assert.match(sitemap, new RegExp(`/deals/${id}/acme-ultra-kettle-1-5l</loc>`));

  const bare = await get(`/deals/${id}`);
  assert.equal(bare.status, 301);
  assert.equal(bare.headers.get('location'), `/deals/${id}/acme-ultra-kettle-1-5l`);
  const page = await (await get(`/deals/${id}/acme-ultra-kettle-1-5l`)).text();
  assert.match(page, /"@type":"Product"/);
  assert.match(page, /"priceCurrency":"INR"/);
  assert.match(page, /<h1>Acme Ultra Kettle 1\.5L<\/h1>/, 'content is in the HTML for crawlers');
  assert.match(page, /<link rel="canonical" href="[^"]*\/deals\/\d+\/acme-ultra-kettle-1-5l">/);

  assert.equal((await get('/deals/999999')).status, 404);
  assert.equal((await get('/no/such/page')).status, 404);
  // A typed or bookmarked /signup lands on the sign-up page instead of a 404.
  const signup = await get('/signup');
  assert.equal(signup.status, 301);
  assert.equal(signup.headers.get('location'), '/register');
  const signupQ = await get('/signup?ref=mail');
  assert.equal(signupQ.headers.get('location'), '/register?ref=mail');
  assert.match(await (await get('/admin')).text(), /noindex/);

  const old = await get('/deals?category=electronics');
  assert.equal(old.status, 301);
  assert.equal(old.headers.get('location'), '/c/electronics');
  const cat = await (await get('/c/electronics')).text();
  assert.match(cat, /<title>Electronics Deals in India Today \| ShareDeals<\/title>/);
  assert.match(cat, /meta name="description" content="(Browse \d+ live deals? in Electronics across India|Find and share Electronics deals)/);
  assert.match(cat, /"@type":"BreadcrumbList"/);
  assert.equal((await get('/c/nope')).status, 404);
  assert.match(await (await get('/')).text(), /"@type":"WebSite"/);
});

test('Amazon short links are stored as the full link and shown with our tag', async () => {
  const poster = client();
  await poster.login('poster');
  const r = await poster.post('/api/deals', dealBody('https://amzn.in/d/abc123', { title: 'Glimbo Toaster Short Link', confirmNew: true }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const [offer] = (await poster.get(`/api/deals/${r.data.deal.id}`)).data.deal.offers;
  assert.equal(offer.url, 'https://www.amazon.in/Glimbo-Toaster/dp/B0SHORT123?tag=poster-21');
  assert.equal(offer.buyUrl, 'https://www.amazon.in/dp/B0SHORT123?tag=test-21');
  const other = (await poster.get('/api/deals?limit=100')).data;
  for (const d of other.items || other.deals || []) for (const o of d.offers || []) if (!/amazon\.in/.test(o.url)) assert.equal(o.buyUrl, o.url);
});

test('pages on other addresses 301 to PUBLIC_URL; the API stays reachable', async () => {
  const app = createApp({ db, publicDir: path.join(root, 'public'), rateLimits: false, publicUrl: 'https://www.sharedeals.in', canonicalRedirect: true });
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  // fetch() won't send a custom Host header, so use http.request.
  const at = (p, host) =>
    new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: srv.address().port, path: p, headers: { host } }, (r) => {
        r.resume();
        resolve({ status: r.statusCode, headers: { get: (k) => r.headers[k] } });
      }).on('error', reject);
    });
  try {
    const r = await at('/deals/5/some-deal?ref=x', 'deals-production-1ecf.up.railway.app');
    assert.equal(r.status, 301);
    assert.equal(r.headers.get('location'), 'https://www.sharedeals.in/deals/5/some-deal?ref=x');
    assert.equal((await at('/', 'sharedeals.in')).headers.get('location'), 'https://www.sharedeals.in/');
    assert.equal((await at('/api/health', 'deals-production-1ecf.up.railway.app')).status, 200);
    assert.equal((await at('/robots.txt', 'www.sharedeals.in')).status, 200);
  } finally {
    srv.close();
  }
});

test('prohibited products are refused, and admins manage the blocked words', async () => {
  const poster = client();
  await poster.login('poster');
  const admin = client();
  await admin.login('admin@t.test');
  // Default list (migration 9): adult and weapon products are refused outright, even for admins.
  for (const [who, extra] of [[poster, { title: 'Realistic Vibrator for Adults' }], [poster, { title: 'Air Pistol 4.5mm' }], [admin, { title: 'Sex Toys Combo' }], [poster, { details: 'Comes with a free taser' }]]) {
    const r = await who.post('/api/deals', dealBody(`https://shop.com/blocked-${Math.random()}`, { confirmNew: true, ...extra }));
    assert.equal(r.status, 400, JSON.stringify(extra));
    assert.equal(r.data.blocked, true);
  }
  // The link alone is enough.
  assert.equal((await poster.post('/api/deals', dealBody('https://shop.com/products/butt-plug-set', { title: 'Mystery item', confirmNew: true }))).status, 400);
  // Allowed exceptions still post.
  assert.equal((await poster.post('/api/deals', dealBody('https://shop.com/massage-gun', { title: 'Lifelong Massage Gun', confirmNew: true }))).status, 200);

  // Admin adds a word: from then on it's refused; removing it allows it again.
  assert.equal((await poster.post('/api/admin/blocked-terms', { term: 'hookah' })).status, 403, 'admins only');
  const add = await admin.post('/api/admin/blocked-terms', { term: '  Hookah ' });
  assert.equal(add.status, 200);
  assert.equal((await admin.post('/api/admin/blocked-terms', { term: 'hookah' })).status, 409);
  assert.equal((await admin.post('/api/admin/blocked-terms/test', { text: 'Premium glass hookahs' })).data.blockedBy, 'hookah');
  const hookah = dealBody('https://shop.com/hookah-1', { title: 'Premium Glass Hookah', confirmNew: true });
  assert.equal((await poster.post('/api/deals', hookah)).status, 400);
  const list = (await admin.get('/api/admin/blocked-terms')).data.items;
  assert.ok(list.some((t) => t.term === 'gun' && t.kind === 'block') && list.some((t) => t.term === 'massage gun' && t.kind === 'allow'));
  assert.equal((await admin.del(`/api/admin/blocked-terms/${add.data.id}`)).status, 200);
  assert.equal((await poster.post('/api/deals', hookah)).status, 200);
  const audit = (await admin.get('/api/admin/audit')).data.items;
  assert.ok(audit.some((a) => a.targetType === 'blocked_term' && a.targetLabel === 'hookah'));

  // Store links and edits are checked too.
  const ok = (await poster.post('/api/deals', dealBody('https://shop.com/kettle-blk', { title: 'Plain Steel Kettle', confirmNew: true }))).data.deal;
  assert.equal((await poster.post(`/api/deals/${ok.id}/offers`, { url: 'https://other.com/kettle', price: '10', store: 'Other', note: 'free condom with order' })).status, 400);
  assert.equal((await poster.patch(`/api/deals/${ok.id}`, { ...dealBody('https://shop.com/kettle-blk'), title: 'Kettle and Shotgun' })).status, 400);
});

test('a new password signup emails the owner straight away; a failed signup does not', async () => {
  const before = sentMail.length;
  const me = client();
  assert.equal((await me.post('/api/auth/register', { email: 'Newbie@T.test', handle: 'newbie', password: 'password123' })).status, 200);
  await new Promise((r) => setTimeout(r, 20));
  const notices = sentMail.slice(before).filter((m) => m.to === 'owner@t.test');
  assert.equal(notices.length, 1);
  assert.match(notices[0].subject, /newbie@t\.test/);
  assert.match(notices[0].text, /Email: newbie@t\.test/);
  assert.match(notices[0].text, /@newbie/);
  assert.match(notices[0].text, /email and password/);
  const dup = await client().post('/api/auth/register', { email: 'newbie@t.test', handle: 'newbie2', password: 'password123' });
  assert.equal(dup.status, 409);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentMail.slice(before).filter((m) => m.to === 'owner@t.test').length, 1);
});

test('the web manifest names the Android app, for the "Get the app" banner', async () => {
  const res = await fetch(`${base}/manifest.webmanifest`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/manifest\+json/);
  const m = await res.json();
  assert.deepEqual(m.related_applications.map((a) => [a.platform, a.id]), [['play', 'in.sharedeals.app']]);
});

test('admins approve extra stores (Chess.com by default) and deals can then be posted from them', async () => {
  const { resolveLink, storesWithExtras } = await import('../src/routes/common.js');
  const admin = client();
  const poster = client();
  await admin.login('admin@t.test');
  await poster.login('poster');
  const posting = async (url) => (await resolveLink(url, async (u) => u, await storesWithExtras(db))).storeKey;

  // Migration 13 approves chess.com, subdomains included; unknown sites are still refused.
  assert.equal(await posting('https://www.chess.com/membership'), 'chess.com');
  await assert.rejects(posting('https://www.lichess.org/patron'), (err) => err.status === 400 && /Chess\.com/.test(err.message));

  assert.equal((await poster.post('/api/admin/stores', { domain: 'lichess.org', name: 'Lichess' })).status, 403, 'admins only');
  assert.equal((await admin.post('/api/admin/stores', { domain: 'amazon.in', name: 'Amazon' })).status, 409, 'built-in');
  assert.equal((await admin.post('/api/admin/stores', { domain: 'not a site', name: 'X' })).status, 400);
  const add = await admin.post('/api/admin/stores', { domain: 'https://www.lichess.org/patron', name: 'Lichess' });
  assert.equal(add.status, 200);
  assert.equal(add.data.domain, 'lichess.org');
  assert.equal((await admin.post('/api/admin/stores', { domain: 'lichess.org', name: 'Lichess' })).status, 409);
  assert.equal(await posting('https://lichess.org/patron'), 'lichess.org');
  const list = (await admin.get('/api/admin/stores')).data;
  assert.ok(list.items.some((s) => s.domain === 'chess.com') && list.builtIn.some((s) => s.domain === 'amazon.in'));

  assert.equal((await admin.del(`/api/admin/stores/${add.data.id}`)).status, 200);
  await assert.rejects(posting('https://lichess.org/patron'));
  assert.ok((await admin.get('/api/admin/audit')).data.items.some((a) => a.targetType === 'store' && /Lichess/.test(a.targetLabel)));
});

test('store links are gated to signed-in users; anonymous gets prices only', async () => {
  const anon = client();
  const poster = client();
  await poster.login('poster');
  const r = await poster.post('/api/deals', dealBody('https://shop.com/p/gated', { title: 'Gated Links Widget' }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const id = r.data.deal.id;

  const out = await anon.get(`/api/deals/${id}`);
  assert.equal(out.status, 200);
  assert.equal(out.data.deal.linksGated, true);
  assert.ok(out.data.deal.offers.length);
  for (const o of out.data.deal.offers) {
    assert.equal(o.url, undefined, 'anonymous sees no source url');
    assert.equal(o.buyUrl, undefined, 'anonymous sees no buyUrl');
    assert.equal(o.price, 19.99, 'prices stay visible');
    assert.equal(o.store, 'Shop');
  }

  const inDeal = (await poster.get(`/api/deals/${id}`)).data.deal;
  assert.equal(inDeal.linksGated, undefined);
  assert.ok(inDeal.offers.every((o) => o.buyUrl === 'https://shop.com/p/gated' && o.url === 'https://shop.com/p/gated'), 'signed-in user sees links');

  const robots = await anon.raw('GET', '/robots.txt');
  assert.equal(robots.status, 200);
  assert.match(robots.data, /User-agent: GPTBot\nDisallow: \//);
  assert.match(robots.data, /User-agent: ClaudeBot\nDisallow: \//);
  assert.match(robots.data, /User-agent: \*\nAllow: \//);
  assert.doesNotMatch(robots.data, /User-agent: Googlebot\nDisallow/);
});

test('outbound /r/ links: signed-in click is logged and redirected, anonymous goes to login', async () => {
  const poster = client();
  await poster.login('poster');
  const r = await poster.post('/api/deals', dealBody('https://shop.com/p/outbound'));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const dealId = r.data.deal.id;
  const offerId = (await poster.get(`/api/deals/${dealId}`)).data.deal.offers[0].id;

  // Anonymous: sent to sign in (and back to the link after), nothing logged.
  const anonRes = await fetch(`${base}/r/${dealId}/${offerId}`, { redirect: 'manual' });
  assert.equal(anonRes.status, 302);
  assert.equal(anonRes.headers.get('location'), `/login?next=${encodeURIComponent(`/r/${dealId}/${offerId}`)}`);
  assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM outbound_clicks WHERE deal_id = ?', dealId)).n), 0);

  // Signed in: redirect to the store link, click logged with deal, offer, store and user.
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ login: 'voter', password: 'password123' }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const res = await fetch(`${base}/r/${dealId}/${offerId}`, { redirect: 'manual', headers: { cookie } });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), 'https://shop.com/p/outbound');
  const logged = await db.get('SELECT * FROM outbound_clicks WHERE deal_id = ?', dealId);
  assert.equal(logged.offer_id, offerId);
  assert.equal(logged.store, 'Shop');
  const voter = await db.get("SELECT id FROM users WHERE handle = 'voter'");
  assert.equal(logged.user_id, voter.id);

  // A stale or edited link goes back to the deal page rather than nowhere.
  const stale = await fetch(`${base}/r/${dealId}/999999`, { redirect: 'manual', headers: { cookie } });
  assert.equal(stale.status, 302);
  assert.equal(stale.headers.get('location'), `/deals/${dealId}`);
});

test('price-drop email goes to members who saved the deal, at most once per 72h', async () => {
  const poster = client();
  await poster.login('poster');
  const saver = client();
  await saver.login('voter');
  const r = await poster.post('/api/deals', dealBody('https://shop.com/p/drop', { price: '100', fullPrice: '150' }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const dealId = r.data.deal.id;
  assert.equal((await saver.put(`/api/deals/${dealId}/bookmark`)).status, 200);

  const before = sentMail.length;
  const dropMail = () => sentMail.slice(before).filter((m) => m.subject.startsWith('Price drop:'));

  // The poster lowers the price on their own listing: one email to the saver.
  const edit = await poster.patch(`/api/deals/${dealId}`, { title: 'Test Deal Widget', categoryId: 1, price: '80', fullPrice: '150', store: 'Shop', details: 'Use code X' });
  assert.equal(edit.status, 200, JSON.stringify(edit.data));
  await new Promise((done) => setTimeout(done, 400));
  assert.equal(dropMail().length, 1, JSON.stringify(sentMail.slice(before).map((m) => m.subject)));
  assert.equal(dropMail()[0].to, 'voter@t.test');
  assert.match(dropMail()[0].text, /₹80 \(was ₹100, 20% lower\)/);
  assert.match(dropMail()[0].text, new RegExp(`/deals/${dealId}`));

  // A second drop inside 72 hours sends nothing more.
  await poster.patch(`/api/deals/${dealId}`, { title: 'Test Deal Widget', categoryId: 1, price: '70', fullPrice: '150', store: 'Shop', details: 'Use code X' });
  await new Promise((done) => setTimeout(done, 400));
  assert.equal(dropMail().length, 1);

  // A price rise triggers no mail.
  await poster.patch(`/api/deals/${dealId}`, { title: 'Test Deal Widget', categoryId: 1, price: '90', fullPrice: '150', store: 'Shop', details: 'Use code X' });
  await new Promise((done) => setTimeout(done, 400));
  assert.equal(dropMail().length, 1);
});

test('crawler user agents get the same page without the analytics script', async () => {
  // JS-rendering crawlers (Googlebot's renderer runs scripts) must not fire GA4 events.
  const googlebot = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
  const chrome = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

  const botRes = await fetch(`${base}/deals`, { headers: { 'user-agent': googlebot } });
  const botHtml = await botRes.text();
  assert.equal(botRes.status, 200);
  assert.ok(!botHtml.includes('/analytics.js'), 'bot HTML carries no analytics script');
  assert.ok(botHtml.includes('ShareDeals'), 'bot still gets the full page (no cloaking)');

  const userRes = await fetch(`${base}/deals`, { headers: { 'user-agent': chrome } });
  const userHtml = await userRes.text();
  assert.equal(userRes.status, 200);
  assert.ok(userHtml.includes('/analytics.js'), 'normal visitors keep analytics');
});

test('a long store title is cut only in the structured data, never on the page', async () => {
  const poster = client();
  await poster.login('poster');
  const long = ('Acme Extra Long Product Name For Crawlers With Plenty Of Words To Fill The Limit ').repeat(3).trim().slice(0, 190);
  const r = await poster.post('/api/deals', dealBody('https://shop.com/long-structured-name', { title: long }));
  assert.equal(r.status, 200);
  const id = r.data.deal.id;
  const bare = await fetch(`${base}/deals/${id}`, { redirect: 'manual' });
  assert.equal(bare.status, 301);
  const page = await (await fetch(base + bare.headers.get('location'))).text();
  const product = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(page)[1]);
  assert.equal(product['@type'], 'Product');
  assert.ok(product.name.length <= 150, `structured-data name is ${product.name.length} characters`);
  assert.ok(long.startsWith(product.name), 'it is a prefix of the store title');
  assert.match(page, new RegExp(`<h1>${long}</h1>`), 'the visible heading keeps the full store title');
});

test('the browser extension can use the session token in a header instead of the cookie', async () => {
  // Chrome does not reliably attach the site's SameSite cookie to a request started from an
  // extension service worker, so the extension sends the same session token as a bearer header.
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ login: 'voter', password: 'password123' }),
  });
  assert.equal(login.status, 200);
  const sid = /sid=([^;]+)/.exec(login.headers.get('set-cookie') || '')?.[1];
  assert.ok(sid, 'login sets a session cookie');

  const withHeader = await fetch(`${base}/api/blocks`, { headers: { authorization: `Bearer ${sid}` } });
  assert.equal(withHeader.status, 200, 'the bearer token is accepted in place of the cookie');

  const noAuth = await fetch(`${base}/api/blocks`);
  assert.equal(noAuth.status, 401, 'no cookie and no header is still signed out');

  const badToken = await fetch(`${base}/api/blocks`, { headers: { authorization: 'Bearer notARealSessionTokenValue' } });
  assert.equal(badToken.status, 401, 'a made-up token is still signed out');
});

// An admin fixing a crawled listing's MRP. The crawler's offer belongs to the bot account, so the
// editor has no listing of their own on that deal, and before this the price and MRP in the edit form
// were dropped silently (deal 232 on 24 Dec kept an MRP of Rs 1,499 while the store showed Rs 1,299).
test('an admin can correct the price and MRP on a crawled listing', async () => {
  const now = Date.now();
  const bot = await db.get(
    "INSERT INTO users (email, handle, password_hash, created_at) VALUES (?, ?, '', ?) RETURNING id",
    `bot-${now}@sharedeals.in`, 'Sharedeals Admin', now,
  );
  const deal = await db.get(
    'INSERT INTO deals (submitted_by, title, category_id, details, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?) RETURNING id',
    bot.id, 'Crawled Widget Polo', 'Crawled Widget Polo is listed on The Souled Store in the Fashion category.', now, now,
  );
  await db.run(
    'INSERT INTO offers (deal_id, submitted_by, store, store_key, source_url, canonical_url, canonical_url_hash, price_cents, full_price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    deal.id, bot.id, 'The Souled Store', 'thesouledstore', 'https://www.thesouledstore.com/product/mrp-fix', 'https://www.thesouledstore.com/product/mrp-fix', `mrp-fix-${now}`, 94900, 149900, now, now,
  );
  await db.run('UPDATE deals SET best_price_cents = 94900, best_full_price_cents = 149900, best_store = ?, offer_count = 1 WHERE id = ?', 'The Souled Store', deal.id);

  const admin = client();
  await admin.login('admin@t.test');
  const form = { url: 'https://www.thesouledstore.com/product/mrp-fix', title: 'Crawled Widget Polo', categoryId: 1, price: '949', fullPrice: '1299', store: 'The Souled Store', details: 'Crawled Widget Polo is listed on The Souled Store in the Fashion category.' };

  const saved = await admin.patch(`/api/deals/${deal.id}`, form);
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const after = await client().get(`/api/deals/${deal.id}`);
  assert.equal(after.data.deal.fullPrice, 1299, 'the corrected MRP is stored');
  assert.equal(after.data.deal.price, 949);
  assert.equal(after.data.deal.discountPct, 27, 'the page shows the store discount, not the stale one');
  const offer = await db.get('SELECT full_price_cents, price_cents FROM offers WHERE deal_id = ?', deal.id);
  assert.equal(offer.full_price_cents, 129900);
  assert.equal(offer.price_cents, 94900);

  // A moderator is not an admin: somebody else's listing is not theirs to reprice.
  const mod = client();
  await mod.login('mod');
  const refused = await mod.patch(`/api/deals/${deal.id}`, { ...form, fullPrice: '999' });
  assert.equal(refused.status, 403);
  assert.equal((await db.get('SELECT full_price_cents FROM offers WHERE deal_id = ?', deal.id)).full_price_cents, 129900, 'the moderator changed nothing');
});

// Expired deals keep their row with status 'active' and expired_at set. Serving them as 200 with an
// "expired" banner is what Search Console filed as a soft 404; 410 says the page is gone.
test('SEO: an expired deal answers 410 on any slug, and stays out of listings and the sitemap', async () => {
  const c = client();
  await c.login('voter');
  const r = await c.post('/api/deals', dealBody('https://expired-seo.com/p/1', { title: 'Expired SEO Widget' }));
  const id = r.data.deal.id;
  const path = `/deals/${id}/expired-seo-widget`;
  const get = (p) => fetch(base + p, { redirect: 'manual' });

  assert.equal((await get(path)).status, 200, 'a live deal still serves its page');
  await db.run('UPDATE deals SET expired_at = ? WHERE id = ?', Date.now(), id);

  const gone = await get(path);
  assert.equal(gone.status, 410, 'the canonical URL answers 410');
  const html = await gone.text();
  assert.match(html, /<h1>Expired SEO Widget<\/h1>/, 'the page keeps the deal it is about');
  assert.match(html, /noindex/);
  assert.doesNotMatch(html, /priceCurrency/, 'no price or availability on a page nobody can buy from');

  // Order matters: the 410 comes before the slug redirect, so a stale or missing slug answers 410
  // instead of bouncing through a 301.
  assert.equal((await get(`/deals/${id}/a-stale-slug`)).status, 410);
  assert.equal((await get(`/deals/${id}`)).status, 410);

  const sitemap = await (await get('/sitemap.xml')).text();
  assert.doesNotMatch(sitemap, new RegExp(`/deals/${id}(/|"|<)`), 'the sitemap leaves expired deals out');
  for (const p of ['/deals', '/']) {
    const page = await (await get(p)).text();
    assert.doesNotMatch(page, new RegExp(`href="/deals/${id}`), `${p} does not link to an expired deal`);
  }

  // A merged deal still redirects to its target, whatever its expiry.
  const other = await c.post('/api/deals', dealBody('https://expired-seo.com/p/2', { title: 'Merge Target Widget' }));
  const targetId = other.data.deal.id;
  await db.run('UPDATE deals SET merged_into = ? WHERE id = ?', targetId, id);
  const merged = await get(path);
  assert.equal(merged.status, 301, 'the merge redirect still wins');
  assert.match(merged.headers.get('location'), new RegExp(`/deals/${targetId}`));
});

// Deals ops corrects stale prices on listings other people posted (Myntra deals 132-134, 25 Dec): the
// edit form took the new price, the save returned 200, and the old price came back with it.
test('an admin can correct the price on a listing somebody else posted', async () => {
  const owner = client();
  await owner.login('poster');
  const r = await owner.post('/api/deals', dealBody('https://other-poster.com/p/1', { title: 'Other Poster Widget', price: '1381', fullPrice: '3290' }));
  const id = r.data.deal.id;
  assert.equal(r.data.deal.price, 1381);

  const admin = client();
  await admin.login('admin@t.test');
  const saved = await admin.patch(`/api/deals/${id}`, { url: 'https://other-poster.com/p/1', title: 'Other Poster Widget', categoryId: 1, price: '1809', fullPrice: '3290', store: 'Shop', details: 'Use code X' });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.deal.price, 1809, 'the response carries the new price, not the old one');

  const after = await client().get(`/api/deals/${id}`);
  assert.equal(after.data.deal.price, 1809, 'the listing shows the corrected price');
  assert.equal(after.data.deal.discountPct, 45, 'and the discount follows it');

  // Still nobody else's to change: a signed-in stranger gets a 403 and changes nothing.
  const stranger = client();
  await stranger.login('voter');
  assert.equal((await stranger.patch(`/api/deals/${id}`, { url: 'https://other-poster.com/p/1', title: 'Other Poster Widget', categoryId: 1, price: '999', fullPrice: '3290', store: 'Shop' })).status, 403);
  assert.equal((await client().get(`/api/deals/${id}`)).data.deal.price, 1809);
});
