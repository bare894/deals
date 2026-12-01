#!/usr/bin/env node
// ShareDeals SEO monitor. Jobs: crawl | ga4 | gsc | init
// Env: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN (Actions secrets), SEO_SHEET_ID (optional override).
// No dependencies (Node 20+). Writes to the "ShareDeals SEO Monitor" Google Sheet.
import { readFileSync, existsSync } from 'node:fs';

const SITE = 'https://www.sharedeals.in';
const GSC_SITE = 'sc-domain:sharedeals.in';
const GA4_PROPERTY = '558284948';
const UA = 'ShareDealsSEOBot';
const MAX_RPS = 2;
const INSPECT_PER_RUN = Number(process.env.INSPECT_MAX || 200);
const CFG = existsSync(new URL('./seo-monitor.config.json', import.meta.url))
  ? JSON.parse(readFileSync(new URL('./seo-monitor.config.json', import.meta.url), 'utf8')) : {};
const SHEET_ID = process.env.SEO_SHEET_ID || CFG.sheetId;

const PAGE_COLS = ['url', 'type', 'http_status', 'final_url', 'canonical', 'meta_robots', 'in_sitemap', 'title', 'title_len', 'meta', 'meta_len', 'h1', 'word_count', 'has_details_text', 'jsonld_types', 'inlinks', 'click_depth', 'gsc_verdict', 'gsc_coverage', 'gsc_last_crawl', 'gsc_inspected_at', 'clicks_28d', 'impressions_28d', 'position_28d', 'sessions_7d', 'users_7d', 'flags', 'crawled_at'];
const DAILY_COLS = ['date', 'ga_sessions', 'ga_users', 'ga_organic_sessions', 'gsc_clicks', 'gsc_impressions', 'gsc_ctr', 'gsc_position', 'indexed_count', 'sitemap_urls', 'crawl_non200'];
const CHANGE_COLS = ['ts', 'severity', 'kind', 'url', 'detail'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const ist = (d = new Date()) => new Date(d.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);

// ---------- Google auth + Sheets ----------
let _tok;
async function token() {
  if (_tok) return _tok;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: process.env.GOOGLE_REFRESH_TOKEN, grant_type: 'refresh_token',
    }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error(`token refresh failed: ${j.error || r.status} ${j.error_description || ''}`);
  return (_tok = j.access_token);
}
async function g(url, method = 'GET', body) {
  const r = await fetch(url, {
    method, headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = { raw: t }; }
  if (!r.ok) throw new Error(`${method} ${url.split('?')[0]} -> ${r.status} ${t.slice(0, 300)}`);
  return j;
}
const SH = () => `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}`;
const colLetter = (n) => { let s = ''; for (n++; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };

async function readTable(tab) {
  const j = await g(`${SH()}/values/${encodeURIComponent(tab)}?majorDimension=ROWS`);
  const [head = [], ...rows] = j.values || [];
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}
async function writeTable(tab, cols, rows) {
  await g(`${SH()}/values/${encodeURIComponent(tab)}:clear`, 'POST', {});
  const values = [cols, ...rows.map((r) => cols.map((c) => (r[c] ?? '')))];
  for (let i = 0; i < values.length; i += 2000) {
    const chunk = values.slice(i, i + 2000);
    await g(`${SH()}/values/${encodeURIComponent(`${tab}!A${i + 1}`)}?valueInputOption=RAW`, 'PUT', { values: chunk });
  }
}
async function appendChanges(items) {
  if (!items.length) return;
  const ts = nowIso();
  const head = await g(`${SH()}/values/${encodeURIComponent('Changes!A1:E1')}`);
  if (!head.values?.length) await g(`${SH()}/values/${encodeURIComponent('Changes!A1')}?valueInputOption=RAW`, 'PUT', { values: [CHANGE_COLS] });
  const values = items.map((c) => [ts, c.severity || 'warn', c.kind, c.url || '', c.detail || '']);
  await g(`${SH()}/values/${encodeURIComponent('Changes!A1')}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, 'POST', { values });
}
async function getState() {
  const rows = await readTable('State').catch(() => []);
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}
async function setState(patch) {
  const s = { ...(await getState()), ...patch };
  await writeTable('State', ['key', 'value'], Object.entries(s).map(([key, value]) => ({ key, value: String(value) })));
}
async function upsertDaily(date, patch) {
  const rows = await readTable('Daily');
  let row = rows.find((r) => r.date === date);
  if (!row) { row = { date }; rows.push(row); }
  Object.assign(row, patch);
  rows.sort((a, b) => (a.date < b.date ? -1 : 1));
  await writeTable('Daily', DAILY_COLS, rows);
  return rows;
}

async function initSheet() {
  let id = SHEET_ID;
  if (!id) {
    const j = await g('https://sheets.googleapis.com/v4/spreadsheets', 'POST', {
      properties: { title: 'ShareDeals SEO Monitor' },
      sheets: ['Pages', 'Daily', 'Changes', 'State'].map((title) => ({ properties: { title, gridProperties: { frozenRowCount: 1 } } })),
    });
    console.log('SHEET_ID', j.spreadsheetId, j.spreadsheetUrl);
    return j;
  }
  console.log('sheet exists', id);
}

// ---------- HTML helpers ----------
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
const strip = (h) => decode(h.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const attr = (tag, name) => { const m = tag.match(new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i')); return m ? decode(m[2] ?? m[3]) : ''; };
function metaContent(html, name) {
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) if (attr(m[0], 'name').toLowerCase() === name) return attr(m[0], 'content');
  return '';
}
const pageType = (u) => { const p = new URL(u).pathname; if (p === '/') return 'home'; if (p.startsWith('/deals/') && /^\/deals\/\d+/.test(p)) return 'deal'; if (p.startsWith('/c/')) return 'category'; if (p.startsWith('/store/')) return 'store'; return 'other'; };
const norm = (href, base) => { try { const u = new URL(href, base); if (u.origin !== SITE) return null; u.hash = ''; const pg = u.searchParams.get('page'); u.search = ''; if (pg && /^[2-9]\d*$/.test(pg)) u.search = `?page=${pg}`; let s = u.toString(); if (s.endsWith('/') && u.pathname !== '/') s = s.slice(0, -1); return s; } catch { return null; } };

function parseRobots(txt) {
  const rules = []; let applies = false;
  for (const raw of txt.split('\n')) {
    const line = raw.split('#')[0].trim(); const i = line.indexOf(':'); if (i < 0) continue;
    const k = line.slice(0, i).trim().toLowerCase(), v = line.slice(i + 1).trim();
    if (k === 'user-agent') applies = v === '*' || v.toLowerCase() === UA.toLowerCase();
    else if (applies && k === 'disallow' && v) rules.push(new RegExp('^' + v.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')));
  }
  return (u) => { const x = new URL(u); const p = x.pathname + x.search; return !rules.some((r) => r.test(p)); };
}

let lastReq = 0;
async function polite(url, opts = {}) {
  const wait = lastReq + 1000 / MAX_RPS - Date.now(); if (wait > 0) await sleep(wait);
  lastReq = Date.now();
  return fetch(url, { redirect: 'manual', headers: { 'user-agent': UA }, ...opts });
}
async function fetchFollow(url) {
  let cur = url, status = 0, hops = 0, res;
  while (hops++ < 5) {
    res = await polite(cur); status = res.status;
    if (status >= 300 && status < 400 && res.headers.get('location')) { cur = new URL(res.headers.get('location'), cur).toString(); continue; }
    break;
  }
  return { res, status, final: cur, firstStatus: hops === 1 ? status : undefined };
}

// ---------- JOB: crawl ----------
async function crawl() {
  const robotsTxt = await (await polite(`${SITE}/robots.txt`)).text();
  const allowed = parseRobots(robotsTxt);
  const smXml = await (await polite(`${SITE}/sitemap.xml`)).text();
  const sitemapUrls = [...smXml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => decode(m[1]).trim());
  const inSitemap = new Set(sitemapUrls);
  const prevRows = await readTable('Pages').catch(() => []);
  const prev = new Map(prevRows.map((r) => [r.url, r]));
  const state = await getState();
  const changes = [];

  const queue = [...new Set([SITE + '/', ...sitemapUrls])];
  const seen = new Set(queue);
  const results = new Map(); const links = new Map(); const inlinks = new Map();
  const MAX = Number(process.env.CRAWL_MAX || 800);
  for (let i = 0; i < queue.length && i < MAX; i++) {
    const url = queue[i];
    if (!allowed(url)) { continue; }
    let row = { url, type: pageType(url), in_sitemap: inSitemap.has(url) ? 'yes' : 'no', crawled_at: nowIso() };
    try {
      const { res, status, final } = await fetchFollow(url);
      row.http_status = status; row.final_url = final === url ? '' : final;
      const ct = res.headers.get('content-type') || '';
      if (status === 200 && ct.includes('html')) {
        const html = await res.text();
        const title = decode((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').trim();
        const meta = metaContent(html, 'description');
        const canon = (html.match(/<link\b[^>]*rel=["']canonical["'][^>]*>/i) || [''])[0];
        const robots = metaContent(html, 'robots');
        const h1 = strip((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || '');
        const main = (html.match(/<main[\s\S]*?<\/main>/i) || [html])[0];
        const ld = [...html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => { try { const j = JSON.parse(m[1]); return (Array.isArray(j) ? j : [j]).map((x) => x['@type']).flat(); } catch { return ['INVALID']; } }).flat();
        const article = (html.match(/<article[\s\S]*?<\/article>/i) || [''])[0];
        const paras = [...article.matchAll(/<p[\s>][\s\S]*?<\/p>/gi)].length;
        Object.assign(row, {
          canonical: attr(canon, 'href'), meta_robots: robots, title, title_len: title.length, meta, meta_len: meta.length, h1,
          word_count: strip(main).split(' ').filter(Boolean).length, has_details_text: row.type === 'deal' ? (paras >= 3 ? 'yes' : 'no') : '',
          jsonld_types: [...new Set(ld)].join(','),
        });
        const out = new Set();
        for (const m of html.matchAll(/<a\b[^>]*>/gi)) { const n = norm(attr(m[0], 'href'), url); if (n && n !== url) out.add(n); }
        links.set(url, out);
        for (const n of out) {
          inlinks.set(n, (inlinks.get(n) || 0) + 1);
          if (!seen.has(n) && allowed(n) && queue.length < MAX && !/\.(png|jpe?g|webp|svg|ico|css|js|apk|xml|txt)$/i.test(n)) { seen.add(n); queue.push(n); }
        }
        row._price_meta = (meta.match(/₹\s?([\d,]+(?:\.\d+)?)/) || [])[1]?.replace(/,/g, '');
        row._price_ld = (html.match(/"price":"([\d.]+)"/) || [])[1];
      }
    } catch (e) { row.http_status = `ERR ${String(e.message).slice(0, 40)}`; }
    results.set(url, row);
  }

  // click depth (BFS from home)
  const depth = new Map([[SITE + '/', 0]]); const bq = [SITE + '/'];
  while (bq.length) { const u = bq.shift(); for (const n of links.get(u) || []) if (!depth.has(n)) { depth.set(n, depth.get(u) + 1); bq.push(n); } }

  // duplicates
  const countBy = (k) => { const m = new Map(); for (const r of results.values()) if (r[k] && r.http_status === 200) m.set(r[k], (m.get(r[k]) || 0) + 1); return m; };
  const dupT = countBy('title'), dupM = countBy('meta');

  const rows = [];
  for (const r of results.values()) {
    r.inlinks = inlinks.get(r.url) || 0; r.click_depth = depth.has(r.url) ? depth.get(r.url) : '';
    const f = []; const ok = r.http_status === 200;
    if (!ok) f.push('BAD_STATUS');
    if (ok) {
      const min = r.type === 'deal' ? 120 : 60; if (r.word_count < min) f.push('THIN');
      if (r.type === 'deal' && r.has_details_text === 'no') f.push('NO_DETAILS');
      if (dupT.get(r.title) > 1) f.push('DUP_TITLE'); if (dupM.get(r.meta) > 1) f.push('DUP_META');
      if (r.title_len > 65) f.push('TITLE_LONG'); if (r.title_len < 20) f.push('TITLE_SHORT');
      if (!r.meta_len) f.push('META_MISSING'); else if (r.meta_len > 160) f.push('META_LONG');
      if (r.in_sitemap === 'yes' && /noindex/i.test(r.meta_robots)) f.push('NOINDEX_IN_SITEMAP');
      if (r.canonical && r.canonical !== r.url) f.push('CANON_MISMATCH');
      if (!r.jsonld_types) f.push('NO_SCHEMA');
      if (r._price_meta && r._price_ld && Number(r._price_meta) !== Number(r._price_ld)) f.push('STALE_PRICE_TEXT');
    }
    if (r.url !== SITE + '/' && r.inlinks === 0) f.push('ORPHAN');
    if (r.click_depth !== '' && r.click_depth > 3) f.push('DEEP');
    const old = prev.get(r.url) || {};
    if (old.gsc_verdict && old.gsc_verdict !== 'PASS' && old.gsc_last_crawl && Date.now() - Date.parse(old.gsc_last_crawl) > 30 * 864e5) f.push('NOT_INDEXED_OLD');
    r.flags = f.join(' ');
    for (const k of ['gsc_verdict', 'gsc_coverage', 'gsc_last_crawl', 'gsc_inspected_at', 'clicks_28d', 'impressions_28d', 'position_28d', 'sessions_7d', 'users_7d']) r[k] = old[k] ?? '';
    // change alerts vs previous crawl
    if (old.url) {
      if (r.in_sitemap === 'yes' && r.http_status !== 200) changes.push({ severity: 'high', kind: 'SITEMAP_URL_NOT_200', url: r.url, detail: `status ${r.http_status}` });
      if (r.in_sitemap === 'yes' && /noindex/i.test(r.meta_robots) && !/noindex/i.test(old.meta_robots || '')) changes.push({ severity: 'high', kind: 'NOINDEX_IN_SITEMAP', url: r.url, detail: 'meta robots now noindex' });
      if (old.canonical && r.canonical !== old.canonical) changes.push({ severity: 'warn', kind: 'CANONICAL_CHANGED', url: r.url, detail: `${old.canonical} -> ${r.canonical}` });
      if (old.meta_robots !== undefined && old.meta_robots !== r.meta_robots && r.http_status === 200) changes.push({ severity: 'warn', kind: 'ROBOTS_META_CHANGED', url: r.url, detail: `${old.meta_robots} -> ${r.meta_robots}` });
    } else if (r.in_sitemap === 'yes' && r.http_status !== 200) {
      changes.push({ severity: 'high', kind: 'SITEMAP_URL_NOT_200', url: r.url, detail: `status ${r.http_status}` });
    }
    rows.push(r);
  }
  // new duplicate groups
  const prevDup = new Set((state.dup_groups || '').split('\u0001').filter(Boolean));
  const curDup = new Set([...dupT].filter(([, n]) => n > 1).map(([t]) => 'T:' + t).concat([...dupM].filter(([, n]) => n > 1).map(([t]) => 'M:' + t)));
  if (state.dup_groups !== undefined) {
    const fresh = [...curDup].filter((d) => !prevDup.has(d));
    for (const d of fresh.slice(0, 10)) changes.push({ severity: 'warn', kind: 'NEW_DUPLICATE_GROUP', detail: d.slice(0, 200) });
    if (fresh.length > 10) changes.push({ severity: 'warn', kind: 'NEW_DUPLICATE_GROUP', detail: `and ${fresh.length - 10} more new duplicate groups` });
  }
  // sitemap size change
  const prevCount = Number(state.sitemap_urls || 0);
  if (prevCount && Math.abs(sitemapUrls.length - prevCount) / prevCount > 0.1) changes.push({ severity: 'high', kind: 'SITEMAP_COUNT_CHANGED', detail: `${prevCount} -> ${sitemapUrls.length}` });
  // robots change
  const robotsHash = String(robotsTxt.length) + ':' + [...robotsTxt].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
  if (state.robots_hash && state.robots_hash !== robotsHash) changes.push({ severity: 'high', kind: 'ROBOTS_TXT_CHANGED', url: SITE + '/robots.txt', detail: 'robots.txt content changed' });
  // keep rows for URLs previously known but no longer crawled? Drop them (they left sitemap/links).
  for (const r of rows) { delete r._price_meta; delete r._price_ld; }
  await writeTable('Pages', PAGE_COLS, rows);
  await appendChanges(changes);
  const non200 = rows.filter((r) => r.http_status !== 200).length;
  await upsertDaily(ist(), { sitemap_urls: sitemapUrls.length, crawl_non200: non200 });
  await setState({ sitemap_urls: sitemapUrls.length, robots_hash: robotsHash, dup_groups: [...curDup].join('\u0001'), last_crawl: nowIso() });
  console.log(`crawled ${rows.length} pages, sitemap ${sitemapUrls.length}, non200 ${non200}, changes ${changes.length}`);
}

// ---------- JOB: ga4 ----------
async function ga4() {
  const run = (body) => g(`https://analyticsdata.googleapis.com/v1beta/properties/${GA4_PROPERTY}:runReport`, 'POST', body);
  const tot = await run({ dateRanges: [{ startDate: '6daysAgo', endDate: 'today' }], dimensions: [{ name: 'date' }], metrics: [{ name: 'sessions' }, { name: 'totalUsers' }] });
  const org = await run({
    dateRanges: [{ startDate: '6daysAgo', endDate: 'today' }], dimensions: [{ name: 'date' }, { name: 'sessionDefaultChannelGroup' }],
    metrics: [{ name: 'sessions' }],
  });
  const fmt = (d) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
  const byDate = {};
  for (const r of tot.rows || []) byDate[fmt(r.dimensionValues[0].value)] = { ga_sessions: +r.metricValues[0].value, ga_users: +r.metricValues[1].value, ga_organic_sessions: 0 };
  for (const r of org.rows || []) {
    const date = fmt(r.dimensionValues[0].value);
    if (r.dimensionValues[1].value === 'Organic Search' && byDate[date]) byDate[date].ga_organic_sessions += +r.metricValues[0].value;
  }
  let drows = await readTable('Daily');
  for (const [date, patch] of Object.entries(byDate)) {
    let row = drows.find((x) => x.date === date); if (!row) { row = { date }; drows.push(row); } Object.assign(row, patch);
  }
  drows.sort((a, b) => (a.date < b.date ? -1 : 1));
  await writeTable('Daily', DAILY_COLS, drows);
  // page level, last 7 days
  const pg = await run({ dateRanges: [{ startDate: '7daysAgo', endDate: 'today' }], dimensions: [{ name: 'pagePath' }], metrics: [{ name: 'sessions' }, { name: 'totalUsers' }], limit: 10000 });
  const agg = new Map();
  for (const r of pg.rows || []) {
    const u = norm(r.dimensionValues[0].value, SITE); if (!u) continue;
    const o = agg.get(u) || { s: 0, u: 0 }; o.s += +r.metricValues[0].value; o.u += +r.metricValues[1].value; agg.set(u, o);
  }
  const pages = await readTable('Pages');
  for (const p of pages) { const o = agg.get(p.url); p.sessions_7d = o ? o.s : 0; p.users_7d = o ? o.u : 0; }
  if (pages.length) await writeTable('Pages', PAGE_COLS, pages);
  // alert: organic zero for 3 days (use the 3 most recent complete days, excluding today)
  const today = ist();
  const last3 = drows.filter((x) => x.date < today).slice(-3);
  const changes = [];
  const zero = last3.length === 3 && last3.every((x) => Number(x.ga_organic_sessions) === 0);
  const st = await getState();
  if (zero && st.organic_zero !== 'yes') { changes.push({ severity: 'high', kind: 'ORGANIC_ZERO_3_DAYS', detail: `no organic sessions on ${last3.map((x) => x.date).join(', ')} (alerts once per streak)` }); await setState({ organic_zero: 'yes' }); }
  else if (!zero && st.organic_zero === 'yes') await setState({ organic_zero: 'no' });
  await appendChanges(changes);
  console.log(`ga4: ${Object.keys(byDate).length} days, ${pages.length} pages, alerts ${changes.length}`);
}

// ---------- JOB: gsc ----------
async function gsc() {
  const q = (body) => g(`https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(GSC_SITE)}/searchAnalytics/query`, 'POST', body);
  const dayAgo = (n) => ist(new Date(Date.now() - n * 864e5));
  const byDay = await q({ startDate: dayAgo(10), endDate: dayAgo(0), dimensions: ['date'], rowLimit: 100 });
  let drows = await readTable('Daily');
  for (const r of byDay.rows || []) {
    const date = r.keys[0]; let row = drows.find((x) => x.date === date); if (!row) { row = { date }; drows.push(row); }
    Object.assign(row, { gsc_clicks: r.clicks, gsc_impressions: r.impressions, gsc_ctr: Number(r.ctr.toFixed(4)), gsc_position: Number(r.position.toFixed(2)) });
  }
  const perf = await q({ startDate: dayAgo(28), endDate: dayAgo(0), dimensions: ['page'], rowLimit: 5000 });
  const m = new Map();
  for (const r of perf.rows || []) { const u = norm(r.keys[0], SITE); if (u) m.set(u, r); }
  const pages = await readTable('Pages');
  for (const p of pages) { const r = m.get(p.url); p.clicks_28d = r ? r.clicks : 0; p.impressions_28d = r ? r.impressions : 0; p.position_28d = r ? Number(r.position.toFixed(1)) : ''; }
  // URL inspection: oldest first
  const prio = (p) => (p.type === 'home' || p.type === 'category' || p.type === 'store' ? 0 : p.has_details_text === 'yes' ? 1 : 2);
  const order = [...pages].sort((a, b) => prio(a) - prio(b) || ((a.gsc_inspected_at || '') < (b.gsc_inspected_at || '') ? -1 : 1)).slice(0, INSPECT_PER_RUN);
  let inspected = 0, failures = 0, next = 0;
  const deadline = Date.now() + 20 * 60e3;
  // Each inspection takes about 6 seconds, so run 5 at a time (well under the API's per-minute quota).
  const worker = async () => {
    while (next < order.length && failures < 5 && Date.now() < deadline) {
      const p = order[next++];
      try {
        const j = await g('https://searchconsole.googleapis.com/v1/urlInspection/index:inspect', 'POST', { inspectionUrl: p.url, siteUrl: GSC_SITE, languageCode: 'en-IN' });
        const ix = j.inspectionResult?.indexStatusResult || {};
        p.gsc_verdict = ix.verdict || ''; p.gsc_coverage = ix.coverageState || ''; p.gsc_last_crawl = ix.lastCrawlTime || ''; p.gsc_inspected_at = nowIso();
        inspected++;
      } catch (e) { if (++failures >= 5) console.error('too many inspection failures, last:', e.message); }
    }
  };
  await Promise.all(Array.from({ length: 5 }, worker));
  const state = await getState();
  const indexed = pages.filter((p) => p.gsc_verdict === 'PASS').length;
  const changes = [];
  const everyInspected = pages.filter((p) => p.gsc_inspected_at).length;
  if (state.indexed_count && everyInspected >= pages.length * 0.9 && Number(state.indexed_count) - indexed >= 3) changes.push({ severity: 'high', kind: 'INDEXED_COUNT_DROP', detail: `${state.indexed_count} -> ${indexed}` });
  if (everyInspected >= pages.length * 0.9) { await setState({ indexed_count: indexed }); }
  const today = ist(); let td = drows.find((x) => x.date === today); if (!td) { td = { date: today }; drows.push(td); } td.indexed_count = indexed;
  drows.sort((a, b) => (a.date < b.date ? -1 : 1));
  await writeTable('Daily', DAILY_COLS, drows);
  if (pages.length) await writeTable('Pages', PAGE_COLS, pages);
  await appendChanges(changes);
  console.log(`gsc: perf rows ${perf.rows?.length || 0}, inspected ${inspected}, indexed(PASS) ${indexed}/${pages.length}, alerts ${changes.length}`);
}

// ---------- main ----------
const job = process.argv[2];
const jobs = { crawl, ga4, gsc, init: initSheet };
if (!jobs[job]) { console.error('usage: seo-monitor.mjs crawl|ga4|gsc|init'); process.exit(2); }
if (job !== 'init' && !SHEET_ID) { console.error('no sheet id'); process.exit(2); }
try { await jobs[job](); } catch (e) {
  console.error(`JOB FAILED ${job}: ${e.message}`);
  try { if (SHEET_ID && job !== 'init') await appendChanges([{ severity: 'high', kind: 'JOB_FAILED', detail: `${job}: ${String(e.message).slice(0, 300)}` }]); } catch {}
  process.exit(1);
    }
