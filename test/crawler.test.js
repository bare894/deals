import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, ensureCategories } from '../src/db.js';
import { createRepo } from '../src/repo.js';
import { createBlocklist } from '../src/blocklist.js';
import { APPROVED_STORES } from '../src/routes/common.js';
import { createCrawler, crawlerConfigFromEnv, cleanTitle, detailsFor, draftDetails, shortTitle, flipkartSource, souledStoreSource, vijaySalesSource } from '../src/crawler.js';

let db;
let repo;
before(async () => {
  db = await openDb(null);
  await ensureCategories(db);
  repo = createRepo(db);
});

// ------------------------------------------------------------ fake store responses (shapes copied from the live sites)

const SS = 'https://www.thesouledstore.com/product/';
const souledPage = (title, type, image) => `<html><head>
<meta property="og:title" content="Buy ${title} Online"><meta property="og:image" content="${image}">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Product","name":"Short Name","image":["${image}"],"sku":"1"},
{"@type":"BreadcrumbList","itemListElement":[{"@type":"ListItem","position":1,"name":"Home"},{"@type":"ListItem","position":2,"name":"${type}"},
{"@type":"ListItem","position":3,"name":"Marvel Comics"},{"@type":"ListItem","position":4,"name":"${title}"}]}]}</script></head></html>`;

function souledFetch(pricing) {
  const pages = {
    'green-sneakers': souledPage('Souled: Green Ghost Men Low Top Sneakers', 'Men Low Top Sneakers', 'https://prod-img.thesouledstore.com/a.jpg'),
    'batman-mug': souledPage('Batman: Logo Coffee Mug', 'Coffee Mugs', 'https://prod-img.thesouledstore.com/b.jpg'),
    'plain-tee': souledPage('Solids: Black Oversized T-Shirt', 'Oversized T-Shirts', 'https://prod-img.thesouledstore.com/c.jpg'),
  };
  const calls = [];
  const fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u === 'https://www.thesouledstore.com/sitemap.xml') {
      return { status: 200, body: `<urlset><url><loc>https://www.thesouledstore.com/men</loc></url>${['green-sneakers', 'batman-mug', 'plain-tee', 'gone-product'].map((s) => `<url><loc>${SS}${s}</loc></url>`).join('')}</urlset>` };
    }
    const m = u.match(/api\/v2\/product\/([^/]+)\/pricing$/);
    if (m) return pricing[m[1]] ? { status: 200, body: JSON.stringify(pricing[m[1]]) } : { status: 404, body: '{"title": "404 Not Found"}' };
    const slug = u.startsWith(SS) && u.slice(SS.length);
    return pages[slug] ? { status: 200, body: pages[slug] } : { status: 404, body: '' };
  };
  return { fetch, calls };
}

const FK = (id) => `https://www.flipkart.com/item-${id}/p/itm${id}?pid=PID${id.toUpperCase()}&affid=sharedeals`;
function flipkartFetch() {
  const products = [
    { productBaseInfoV1: { title: 'Noise Airwave ENC Bluetooth Headset', productUrl: FK('a1'), imageUrls: { '400x400': 'https://rukminim2.flixcart.com/a1.jpg' }, flipkartSpecialPrice: { amount: 979 }, maximumRetailPrice: { amount: 3999 }, categoryPath: 'Audio & Video>Headphones', inStock: true } },
    { productBaseInfoV1: { title: 'Obscure Wired Earphones', productUrl: FK('b2'), imageUrls: { '400x400': 'https://rukminim2.flixcart.com/b2.jpg' }, flipkartSellingPrice: { amount: 249 }, maximumRetailPrice: { amount: 999 }, categoryPath: 'Audio & Video>Headphones', inStock: true } },
    { productBaseInfoV1: { title: 'Basmati Rice 5kg', productUrl: FK('c3'), imageUrls: {}, flipkartSellingPrice: { amount: 400 }, maximumRetailPrice: { amount: 900 }, categoryPath: 'Grocery>Staples', inStock: true } },
  ];
  const reviews = { a1: { ratingValue: 4.1, reviewCount: 967, ratingCount: 16100 }, b2: { ratingValue: 3.9, reviewCount: 12, ratingCount: 40 } };
  const calls = [];
  const fetch = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, headers: opts.headers });
    if (u.startsWith('https://affiliate-api.flipkart.net/')) {
      return opts.headers?.['Fk-Affiliate-Token'] === 'good' ? { status: 200, body: JSON.stringify({ products }) } : { status: 401, body: '' };
    }
    const id = u.match(/\/itm([a-z0-9]+)\?/)?.[1];
    return reviews[id]
      ? { status: 200, body: `<script type="application/ld+json">[{"@type":"Product","name":"x","aggregateRating":${JSON.stringify({ '@type': 'AggregateRating', ...reviews[id] })}}]</script>` }
      : { status: 404, body: '' };
  };
  return { fetch, calls };
}

const announced = [];
function crawler(sources, config = {}) {
  return createCrawler({
    db, repo, blocklist: createBlocklist(db), push: null, indexNow: { queue: (ids) => announced.push(...ids) }, resolveUrl: async (u) => u, approvedStores: APPROVED_STORES,
    sources, config: { ...crawlerConfigFromEnv({ CRAWLER_MAX_DISCOUNT: '0.8' }), ...config }, log: { log() {}, error() {} }, pause: async () => {},
  });
}
const DAY = 864e5;
let clock = Date.UTC(2026, 10, 30, 0, 0); // 05:30 IST

const botDeals = () =>
  db.all(`SELECT d.title, d.expired_at, c.name AS category, o.price_cents, o.full_price_cents, o.store, o.source_url
            FROM deals d JOIN offers o ON o.deal_id = d.id JOIN users u ON u.id = d.submitted_by JOIN categories c ON c.id = d.category_id
           WHERE u.handle = 'Sharedeals Admin' ORDER BY d.id`);

test('Souled Store: whole catalogue, no review rule, biggest discounts first, once a day', async () => {
  const pricing = {
    'green-sneakers': { price: 2699, spl_price: 2399, exclusive_price: 2299, mrp: 3999 },
    'batman-mug': { price: 399, spl_price: 0, mrp: 599 },
    'plain-tee': { price: 999, spl_price: 0, mrp: 999 }, // no discount: not a deal
  };
  const ss = souledFetch(pricing);
  const c = crawler([souledStoreSource({ fetch: ss.fetch })]);
  const stats = await c.runOnce({ now: clock });
  assert.deepEqual(stats.souledstore, { found: 3, posted: 2, updated: 0, expired: 0, skipped: { no_discount: 1 } });
  assert.deepEqual((await botDeals()).map((d) => [d.title, d.category, d.price_cents, d.full_price_cents, d.store]), [
    ['Souled: Green Ghost Men Low Top Sneakers', 'Fashion', 239900, 399900, 'The Souled Store'], // 40% off, posted first
    ['Batman: Logo Coffee Mug', 'Home & Kitchen', 39900, 59900, 'The Souled Store'], // 33% off
  ]);
  assert.ok(!ss.calls.some((u) => u.endsWith('/plain-tee')), "a product that isn't discounted isn't fetched");
  assert.equal(announced.length, 2, 'new deals are announced to search engines');
  assert.equal(await c.runOnce({ now: clock + 3600_000 }), null, 'already ran today');
  // A run cut off by a restart (still "running" hours later) is taken over; a recent one isn't.
  await db.run("UPDATE crawler_runs SET status = 'running', started_at = ? WHERE run_date = '2026-11-30'", clock);
  assert.equal(await c.runOnce({ now: clock + 3600_000 }), null);
  assert.ok(await c.runOnce({ now: clock + 3 * 3600_000 }), 'stale run retried');

  // Next day: a price drop is applied, an ended discount expires the deal, and a comeback revives it.
  pricing['green-sneakers'] = { price: 2199, spl_price: 0, mrp: 3999 };
  pricing['batman-mug'] = { price: 599, spl_price: 0, mrp: 599 };
  clock += DAY;
  let s = (await c.runOnce({ now: clock })).souledstore;
  assert.deepEqual([s.posted, s.updated, s.expired], [0, 1, 1]);
  let [shoe, mug] = await botDeals();
  assert.deepEqual([shoe.price_cents, shoe.expired_at, Boolean(mug.expired_at)], [219900, null, true]);
  pricing['batman-mug'] = { price: 349, spl_price: 0, mrp: 599 };
  clock += DAY;
  s = (await c.runOnce({ now: clock })).souledstore;
  [, mug] = await botDeals();
  assert.deepEqual([s.updated, mug.expired_at, mug.price_cents], [1, null, 34900]);
});

test('a deal a person expired is never brought back, not by a re-find and not as a new deal', async () => {
  await db.run("DELETE FROM offers WHERE store = 'The Souled Store'");
  await db.run('DELETE FROM deals WHERE id NOT IN (SELECT deal_id FROM offers)');
  const pricing = { 'green-sneakers': { price: 2699, spl_price: 2399, mrp: 3999 } };
  const ss = souledFetch(pricing);
  const c = crawler([souledStoreSource({ fetch: ss.fetch })]);
  await c.runOnce({ force: true, now: clock + 70 * DAY });
  const deal = await db.get("SELECT d.id FROM deals d JOIN offers o ON o.deal_id = d.id WHERE o.store = 'The Souled Store'");
  const admin = await db.get("INSERT INTO users (email, handle, password_hash, created_at) VALUES (?, ?, '', ?) RETURNING id", 'ops@sharedeals.in', 'deals_ops', Date.now());
  // A person expires it, the way a moderator or the deals run does.
  await db.run('UPDATE deals SET expired_at = ?, expired_by = ? WHERE id = ?', clock + 70 * DAY, admin.id, deal.id);

  // The crawl finds the same product again, cheaper: the price is kept current, the deal stays dead.
  pricing['green-sneakers'] = { price: 2199, spl_price: 0, mrp: 3999 };
  const s1 = (await c.runOnce({ force: true, now: clock + 71 * DAY })).souledstore;
  const after = await db.get('SELECT expired_at, expired_by FROM deals WHERE id = ?', deal.id);
  assert.ok(after.expired_at, 'still expired');
  assert.equal(after.expired_by, admin.id, 'still expired by the person who did it');
  assert.ok(s1.skipped.expired_by_hand >= 1, 'reported as held by a person');
  assert.equal((await db.get('SELECT price_cents FROM offers WHERE deal_id = ?', deal.id)).price_cents, 219900, 'the price is still kept current');

  // And when its listing is gone, the crawl does not post the product as a fresh deal either.
  await db.run("UPDATE offers SET status = 'removed' WHERE deal_id = ?", deal.id);
  const s2 = (await c.runOnce({ force: true, now: clock + 72 * DAY })).souledstore;
  assert.equal(s2.posted, 0);
  assert.ok(s2.skipped.expired_by_hand >= 1);
  assert.equal((await db.get("SELECT COUNT(*) AS n FROM deals WHERE title LIKE 'Souled: Green Ghost%'")).n, 1, 'no second deal for the same product');
});

test('the daily limit keeps the biggest discounts; the rest wait for another day', async () => {
  await db.run("DELETE FROM offers WHERE store = 'The Souled Store'");
  await db.run("DELETE FROM deals WHERE id NOT IN (SELECT deal_id FROM offers)");
  const ss = souledFetch({
    'green-sneakers': { price: 1000, spl_price: 0, mrp: 2000 },
    'batman-mug': { price: 250, spl_price: 0, mrp: 1000 },
    'plain-tee': { price: 700, spl_price: 0, mrp: 1000 },
  });
  const stats = await crawler([souledStoreSource({ fetch: ss.fetch })], { maxPostsPerSource: 1 }).runOnce({ force: true, now: clock });
  assert.deepEqual([stats.souledstore.posted, stats.souledstore.skipped.daily_limit], [1, 2]);
  assert.deepEqual((await botDeals()).map((d) => d.title), ['Batman: Logo Coffee Mug']); // 75% off
});

test('Flipkart: affiliate API, at least 50 reviews, no groceries, waits for its keys', async () => {
  const none = await crawler([flipkartSource({ env: {} })]).runOnce({ force: true, now: clock + 500 });
  assert.match(none.flipkart.waiting, /FLIPKART_AFFILIATE_ID/);

  const bad = flipkartFetch();
  const refused = await crawler([flipkartSource({ fetch: bad.fetch, env: { FLIPKART_AFFILIATE_ID: 'sharedeals', FLIPKART_AFFILIATE_TOKEN: 'wrong' }, queries: ['headphones'] })]).runOnce({ force: true, now: clock + 1000 });
  assert.match(refused.flipkart.error, /refused every search/);

  const fk = flipkartFetch();
  const stats = await crawler([flipkartSource({ fetch: fk.fetch, env: { FLIPKART_AFFILIATE_ID: 'sharedeals', FLIPKART_AFFILIATE_TOKEN: 'good' }, queries: ['headphones'] })]).runOnce({ force: true, now: clock + 2000 });
  assert.deepEqual(stats.flipkart, { found: 3, posted: 1, updated: 0, expired: 0, skipped: { category: 1, few_reviews: 1 } });
  const posted = (await botDeals()).find((d) => d.store === 'Flipkart');
  assert.deepEqual([posted.title, posted.category, posted.price_cents, posted.full_price_cents], ['Noise Airwave ENC Bluetooth Headset', 'Electronics', 97900, 399900]);
  assert.match(posted.source_url, /affid=sharedeals/, 'the store link keeps the affiliate ID');
  assert.equal(fk.calls[0].headers['Fk-Affiliate-Id'], 'sharedeals');
  assert.ok(!fk.calls.some((c) => c.url.includes('itmc3')), 'grocery is ruled out without fetching its page');
});

test("someone else's deal for the same product is left alone", async () => {
  const fk = flipkartFetch();
  const user = await db.get("INSERT INTO users (email, handle, password_hash, created_at) VALUES ('p@t.test', 'poster', '', 0) RETURNING id");
  await db.run("UPDATE offers SET submitted_by = ? WHERE store = 'Flipkart'", user.id);
  const stats = await crawler([flipkartSource({ fetch: fk.fetch, env: { FLIPKART_AFFILIATE_ID: 'x', FLIPKART_AFFILIATE_TOKEN: 'good' }, queries: ['headphones'] })]).runOnce({ force: true, now: clock + 3000 });
  assert.equal(stats.flipkart.skipped.already_posted, 1);
  assert.equal(stats.flipkart.updated, 0);
});

test('at most a few deals of one kind a day', async () => {
  const pages = {};
  const pricing = {};
  for (const n of [1, 2, 3, 4]) {
    pages[`laces-${n}`] = souledPage(`Signature Laces: Colour ${n} Shoe Laces`, 'Shoe Laces', `https://prod-img.thesouledstore.com/l${n}.jpg`);
    pricing[`laces-${n}`] = { price: 179, spl_price: 0, mrp: 399 + n };
  }
  const fetch = async (url) => {
    const u = String(url);
    if (u.endsWith('sitemap.xml')) return { status: 200, body: Object.keys(pages).map((s) => `<loc>${SS}${s}</loc>`).join('') };
    const m = u.match(/product\/([^/]+)\/pricing$/);
    if (m) return { status: 200, body: JSON.stringify(pricing[m[1]]) };
    return { status: 200, body: pages[u.slice(SS.length)] };
  };
  const stats = await crawler([souledStoreSource({ fetch })], { maxPerType: 2 }).runOnce({ force: true, now: clock + 9000 });
  assert.deepEqual([stats.souledstore.posted, stats.souledstore.skipped.similar_today], [2, 2]);
});

test('Vijay Sales: whole catalogue from its GraphQL API, paged; in-stock discounts only, merchandising groups ignored', async () => {
  const product = (sku, name, price, mrp, cats, stock = 'IN_STOCK') => ({
    sku, name, url_key: `item-${sku}`, stock_status: stock, mrp,
    small_image: { url: `https://vsprod.vijaysales.com/media/${sku}.png?optimize=medium&fit=bounds&height=&width=&format=jpeg` },
    categories: ['Products', ...cats].map((name) => ({ name })), price_range: { minimum_price: { final_price: { value: price } } },
  });
  const pages = [
    [product('900001', ' Lenovo IdeaPad Slim 3 Laptop 8GB/512GB', 77499, 129490, ['Electronics', 'Laptops', 'Laptop buckets', 'TOP DEAL LAP'])],
    [
      product('900002', 'AO Smith Intelli Plus UV Water Purifier | 4', 9309, 13600, ['Small Home Appliances', 'Water Purifiers', 'Grand Electronics Sale', 'Under 2000']),
      product('900003', 'Kenstar Air Cooler 90 L', 9000, 9000, ['Air Coolers']), // no discount
      product('900004', 'Dyson Air Purifier HP07', 40000, 52900, ['Air Purifiers'], 'OUT_OF_STOCK'),
      product('900005', 'vivo X500 Pro 5G (pre-book)', 5000, 199999, ['Smartphones']), // a booking amount
      product('900006', ' Lenovo IdeaPad Slim 3 Laptop 8GB/512GB', 76999, 129490, ['Laptops']), // same product, another SKU
      { ...product('900007', 'Zebronics BT Speaker Sound Feast 270', 700, 2000, ['Speakers']), small_image: { url: 'https://vsprod.vijaysales.com/media/catalog/product/placeholder/default/vsdefault_1.png' } }, // no image yet
      product('900008', 'boAt Aavante Bar A2060 (P230729)', 3000, 9000, ['Speakers']), // stub title with an internal code
      product('900009', 'Philips Air Fryer HD9200', 4000, 7000, ['Air Fryers']), // the catalogue says in stock, its page says sold out
      product('900010', 'Prestige Induction Cooktop', 2000, 3500, ['Induction Cooktops']), // the page shows another price
      product('900011', 'Sony Bravia 55 inch 4K TV', 60000, 90000, ['Televisions']), // in stock in the catalogue and in the page's structured data, but not serviceable
      product('900012', 'Orient Electric 65L Desert Air Cooler', 8000, 14000, ['Air Coolers']), // retired: its URL now lands on the category listing
    ],
  ];
  const calls = [];
  const productPage = (availability, price) => ({ status: 200, body: `<script type="application/ld+json">${JSON.stringify({ '@type': 'Product', offers: { '@type': 'AggregateOffer', availability: `https://schema.org/${availability}`, price: String(price), lowPrice: String(price) } })}</script>` });
  const fetch = async (u) => {
    calls.push(u);
    if (String(u).includes('oms.vijaysales.systems')) {
      const sku = decodeURIComponent(String(u)).match(/vanNo=([^&]+)/)[1];
      const available = sku !== '900011';
      return { status: 200, body: JSON.stringify({ data: { [sku]: { isServiceable: available, maxQuantity: available ? 5 : 0 } } }) };
    }
    if (String(u).includes('/p/')) {
      // A retired product: it answers 200, but only after landing on the category listing.
      if (u.includes('900012')) return { status: 200, body: '<html><body>Air Coolers</body></html>', finalUrl: 'https://www.vijaysales.com/c/air-coolers' };
      if (u.includes('900009')) return productPage('OutOfStock', 4000);
      if (u.includes('900010')) return productPage('InStock', 2600);
      return productPage('InStock', Number(u.match(/\/p\/(\d+)/)[1]) === 900001 ? 77499 : 9309);
    }
    const page = Number(decodeURIComponent(u).match(/currentPage:(\d+)/)[1]);
    return { status: 200, body: JSON.stringify({ data: { products: { page_info: { total_pages: pages.length }, items: pages[page - 1] } } }) };
  };
  const stats = await crawler([vijaySalesSource({ fetch })]).runOnce({ force: true, now: clock + 40 * DAY });
  assert.equal(calls.filter((c) => !c.includes('/p/') && !c.includes('oms.vijaysales.systems')).length, 2, 'every catalogue page');
  assert.equal(calls.filter((c) => c.includes('/p/')).length, 6, 'a product page only for deals about to be posted');
  assert.equal(calls.filter((c) => c.includes('oms.vijaysales.systems')).length, 5, 'and the stock answer for the same candidates');
  assert.deepEqual(stats.vijaysales, { found: 9, posted: 2, updated: 0, expired: 0, skipped: { no_discount: 1, out_of_stock: 3, implausible_discount: 1, price_mismatch: 1, listing_redirect: 1 } });
  const posted = (await botDeals()).filter((d) => d.store === 'Vijay Sales');
  assert.deepEqual(posted.map((d) => [d.title, d.category, d.price_cents, d.full_price_cents, d.source_url]), [
    ['Lenovo IdeaPad Slim 3 Laptop 8GB/512GB', 'Electronics', 7749900, 12949000, 'https://www.vijaysales.com/p/900001/item-900001'],
    ['AO Smith Intelli Plus UV Water Purifier', 'Home & Kitchen', 930900, 1360000, 'https://www.vijaysales.com/p/900002/item-900002'],
  ]);
  // Each post carries a drafted description, built only from the title, store and category, and marked.
  const drafted = await db.get(
    `SELECT d.details, d.details_source FROM deals d JOIN users u ON u.id = d.submitted_by
      WHERE u.handle = 'Sharedeals Admin' AND d.title LIKE 'Lenovo IdeaPad Slim 3%' ORDER BY d.id DESC LIMIT 1`,
  );
  assert.equal(drafted.details_source, 'crawler');
  assert.equal(drafted.details, 'Lenovo IdeaPad Slim 3 Laptop 8GB/512GB is listed on Vijay Sales in the Electronics category. Prices and availability change often, so check the Vijay Sales page for the current price before you buy.');
  assert.doesNotMatch(drafted.details, /₹|77,499|77499/, 'no price in the drafted text');
});

test('Vijay Sales: a dropped catalogue connection is retried instead of losing the day', async () => {
  const product = (sku, name, price, mrp, cats) => ({
    sku, name, url_key: `item-${sku}`, stock_status: 'IN_STOCK', mrp,
    small_image: { url: `https://vsprod.vijaysales.com/media/${sku}.png?optimize=medium&fit=bounds&height=&width=&format=jpeg` },
    categories: ['Products', ...cats].map((name) => ({ name })), price_range: { minimum_price: { final_price: { value: price } } },
  });
  const items = [product('910001', 'Sony WH-CH720N Headphones', 8999, 14990, ['Headphones'])];
  let catalogueCalls = 0;
  const fetch = async (u) => {
    if (String(u).includes('/p/')) return { status: 200, body: '<html></html>' }; // no product JSON-LD: keep the API's data
    catalogueCalls++;
    // What the live catalogue API did on 13 Dec (read ECONNRESET) and 9 Dec (Timed out).
    if (catalogueCalls === 1) throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    return { status: 200, body: JSON.stringify({ data: { products: { page_info: { total_pages: 1 }, items } } }) };
  };
  const stats = await crawler([vijaySalesSource({ fetch })]).runOnce({ force: true, now: clock + 41 * DAY });
  assert.equal(catalogueCalls, 2, 'the failed page is asked again');
  assert.equal(stats.vijaysales.error, undefined, 'no error recorded for the run');
  assert.equal(stats.vijaysales.found, 1);
  assert.equal(stats.vijaysales.posted, 1);
});

test('Vijay Sales: each run starts where the last stopped, so the catalogue gets walked', async () => {
  const make = (i) => ({
    sku: `9300${i}`, name: `Rotation Speaker Model ${i}`, url_key: `item-9300${i}`, stock_status: 'IN_STOCK', mrp: 10000,
    small_image: { url: `https://vsprod.vijaysales.com/media/9300${i}.png?optimize=medium&fit=bounds&height=&width=&format=jpeg` },
    categories: ['Products', 'Speakers'].map((name) => ({ name })), price_range: { minimum_price: { final_price: { value: 5000 } } },
  });
  const items = Array.from({ length: 10 }, (_, i) => make(i));
  const fetched = [];
  const fetch = async (u) => {
    if (String(u).includes('/p/')) { fetched.push(String(u).match(/\/p\/(\d+)/)[1]); return { status: 200, body: '<html></html>' }; }
    return { status: 200, body: JSON.stringify({ data: { products: { page_info: { total_pages: 1 }, items } } }) };
  };
  const c = crawler([vijaySalesSource({ fetch })], { maxPostsPerSource: 2, maxPerType: 5 });
  const day1 = await c.runOnce({ force: true, now: clock + 60 * DAY });
  const pos = (await db.get("SELECT position FROM crawler_state WHERE source = 'vijaysales'")).position;
  assert.equal(pos, 500, 'the cursor jumps a fixed stride, not just the candidates it could examine');
  const day2 = await c.runOnce({ force: true, now: clock + 61 * DAY });
  assert.equal(day1.vijaysales.posted, 2);
  assert.equal(day2.vijaysales.posted, 2);
  assert.deepEqual(fetched.slice(0, 2), ['93000', '93001'], 'first run takes the top two');
  const second = fetched.slice(2);
  assert.ok(second.length >= 1, 'the second run looks at something');
  assert.ok(!second.some((sku) => ['93000', '93001'].includes(sku)), 'and it is somewhere else in the catalogue');
});

test('Vijay Sales: spending the page budget is reported as page_budget, not as the daily post cap', async () => {
  const make = (i) => ({
    sku: `9400${i}`, name: `Budget Speaker Model ${i}`, url_key: `item-9400${i}`, stock_status: 'IN_STOCK', mrp: 10000,
    small_image: { url: `https://vsprod.vijaysales.com/media/9400${i}.png?optimize=medium&fit=bounds&height=&width=&format=jpeg` },
    categories: ['Products', 'Speakers'].map((name) => ({ name })), price_range: { minimum_price: { final_price: { value: 5000 } } },
  });
  const items = Array.from({ length: 10 }, (_, i) => make(i));
  // Every product page says sold out, so each candidate costs a page fetch and then gets rejected.
  const fetch = async (u) => {
    if (String(u).includes('/p/')) {
      return { status: 200, body: `<script type="application/ld+json">${JSON.stringify({ '@type': 'Product', offers: { '@type': 'AggregateOffer', availability: 'https://schema.org/OutOfStock', price: '5000' } })}</script>` };
    }
    return { status: 200, body: JSON.stringify({ data: { products: { page_info: { total_pages: 1 }, items } } }) };
  };
  const stats = await crawler([vijaySalesSource({ fetch })], { maxPostsPerSource: 1 }).runOnce({ force: true, now: clock + 62 * DAY });
  assert.equal(stats.vijaysales.posted, 0);
  assert.equal(stats.vijaysales.skipped.daily_limit, undefined, 'the post cap was never reached');
  assert.equal(stats.vijaysales.skipped.page_budget, 6, 'four pages (one post cap times four), then the rest are skipped');
});

test('shortTitle drops the spec dump at the first pipe, bracket or slash', () => {
  assert.equal(shortTitle('Elica 60cm Filterless Auto Clean Kitchen Chimney | 1500 Cubic Meters per hour Suction | BLDC'), 'Elica 60cm Filterless Auto Clean Kitchen Chimney');
  assert.equal(shortTitle('Acer Aspire 15 Thin and Light Laptop (AMD Ryzen 3 3200U/ 8GB RAM/ 512GB SSD/ Windows 11) UN.38BSI.004'), 'Acer Aspire 15 Thin and Light Laptop');
  assert.equal(shortTitle('boAt Aavante Bar A2060 (P230729)'), 'boAt Aavante Bar A2060');
  assert.equal(shortTitle('Solids: Redline Men Oversized Pullovers'), 'Solids: Redline Men Oversized Pullovers', 'a title with no break is kept');
  assert.equal(shortTitle('TV (32 inch)'), 'TV (32 inch)', 'a cut too short to mean anything keeps the whole title');
  const long = shortTitle('Prestige Induction Cooktop With Feather Touch Control And Automatic Voltage Regulator Extra Words Here');
  assert.ok(long.length <= 70 && !long.endsWith(' '), long);
});

test('shortTitle keeps the detail that tells two products of one model line apart', () => {
  // Vijay titles put the variant in brackets and the specs after a pipe. Cutting at either one made
  // a 64GB phone and a 128GB phone read the same, and the same description went up twice.
  const a = shortTitle('OnePlus N6x 5G (4GB RAM, 128GB Storage) | MediaTek Dimensity 6360 Apex | 7000mAh Battery');
  const b = shortTitle('OnePlus N6x 5G (4GB RAM, 64GB Storage) | MediaTek Dimensity 6360 Apex | 7000mAh Battery');
  assert.notEqual(a, b);
  assert.match(a, /128GB/);
  assert.match(b, /64GB/);
  // A whole segment after the pipe is kept while it fits, because it is what separates the variants.
  const lg1 = shortTitle('LG 28 Litres Convection Microwave Oven | 331 Auto Cook Menu | Air Fry | Charcoal Heater');
  const lg2 = shortTitle('LG 28 Litres Convection Microwave Oven | Quartz Heater | Health Plus Menu | Steel Cavity');
  assert.notEqual(lg1, lg2);
  assert.match(lg1, /\| 331 Auto Cook Menu/);
  assert.match(lg2, /\| Quartz Heater/);
  const vivo1 = shortTitle('vivo V80 5G (8GB RAM, 512GB Storage) | Snapdragon 7 Gen 4 | 7200mAh Battery');
  const vivo2 = shortTitle('vivo V80 5G (8GB RAM, 128GB Storage) | Snapdragon 7 Gen 4 | 7200mAh Battery');
  assert.notEqual(vivo1, vivo2);
});

test('draftDetails never writes the same description for two different products', () => {
  const pairs = [
    ['OnePlus N6x 5G (4GB RAM, 128GB Storage) | MediaTek Dimensity 6360 Apex', 'OnePlus N6x 5G (4GB RAM, 64GB Storage) | MediaTek Dimensity 6360 Apex'],
    ['LG 28 Litres Convection Microwave Oven | 331 Auto Cook Menu | Air Fry', 'LG 28 Litres Convection Microwave Oven | Quartz Heater | Health Plus Menu'],
    ['vivo V80 5G (8GB RAM, 512GB Storage) | Snapdragon 7 Gen 4', 'vivo V80 5G (8GB RAM, 128GB Storage) | Snapdragon 7 Gen 4'],
    ['Lenovo IdeaPad Slim 3 Laptop 8GB/512GB | 15.6 inch | Windows 11', 'Lenovo IdeaPad Slim 3 Laptop 8GB/256GB | 15.6 inch | Windows 11'],
  ];
  for (const [t1, t2] of pairs) {
    const d1 = draftDetails({ title: t1, store: 'Vijay Sales', category: 'Electronics' });
    const d2 = draftDetails({ title: t2, store: 'Vijay Sales', category: 'Electronics' });
    assert.notEqual(d1, d2, `${t1} and ${t2} share a description`);
  }
  // A pair that only separates past 70 characters (the colour is at the end) cannot be told apart by
  // the plain draft; the longer clip does it, which is what detailsFor falls back to.
  const fan = (colour) => `Atomberg Aris Contour Smart Ceiling Fan with IoT, Remote Control & Ring Light LED for Speed Indication, ${colour}`;
  assert.notEqual(
    draftDetails({ title: fan('White'), store: 'Vijay Sales', category: 'Home & Kitchen', max: 110 }),
    draftDetails({ title: fan('Brown'), store: 'Vijay Sales', category: 'Home & Kitchen', max: 110 }),
  );
});

test('detailsFor grows the clip when the plain draft is already on the site', async () => {
  const user = await db.get('SELECT id FROM users LIMIT 1');
  const addDeal = (details) => db.run('INSERT INTO deals (submitted_by, title, details, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', user.id, 'existing', details, Date.now(), Date.now());
  // A pair that only separates past 70 characters: the colour is at the end of the title.
  const fan = (colour) => `Atomberg Aris Contour Smart Ceiling Fan with IoT, Remote Control & Ring Light LED for Speed Indication, ${colour}`;
  const at70 = draftDetails({ title: fan('White'), store: 'Vijay Sales', category: 'Home & Kitchen' });
  const at110 = draftDetails({ title: fan('White'), store: 'Vijay Sales', category: 'Home & Kitchen', max: 110 });
  assert.notEqual(at70, at110, 'the longer clip carries the colour');
  const before = (await db.get('SELECT COUNT(*) AS n FROM deals')).n;
  assert.equal(await detailsFor(db, { title: fan('White'), store: 'Vijay Sales', category: 'Home & Kitchen' }), at70);
  await addDeal(at70);
  assert.equal(await detailsFor(db, { title: fan('White'), store: 'Vijay Sales', category: 'Home & Kitchen' }), at110, 'the taken draft is not repeated');
  await addDeal(at110);
  assert.equal(await detailsFor(db, { title: fan('White'), store: 'Vijay Sales', category: 'Home & Kitchen' }), '', 'a candidate that still repeats is posted without a description');
  await db.run("DELETE FROM deals WHERE title = 'existing'");
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM deals')).n, before);
});

test('cleanTitle strips the store tail a page title arrives with, and nothing else', () => {
  assert.equal(cleanTitle('Jacquard Polo: Chestnut Polo Online.'), 'Jacquard Polo: Chestnut Polo');
  assert.equal(cleanTitle('Solids: Jet Black Women Tank Tops online at The Souled Store.'), 'Solids: Jet Black Women Tank Tops');
  assert.equal(cleanTitle('Minions: Groupie Women Lounge Shorts Online at The Souled Store'), 'Minions: Groupie Women Lounge Shorts');
  assert.equal(cleanTitle('Solids: Sage Green T-Shirts, Unisex T-shirts online at The Souled Store'), 'Solids: Sage Green T-Shirts, Unisex T-shirts');
  assert.equal(cleanTitle('Stretch Pants: Cloud Grey For Men Nline'), 'Stretch Pants: Cloud Grey For Men');
  assert.equal(cleanTitle('Disney: Spaced Out ft. Mickey Mouse (Oversized) Girls Cotton Oversized T-Shirts online at The So'), 'Disney: Spaced Out ft. Mickey Mouse (Oversized) Girls Cotton Oversized T-Shirts');
  assert.equal(cleanTitle('Sennheiser CX 80 U USB-C Wired In-Ear Earphones | Inline Mic & Remote'), 'Sennheiser CX 80 U USB-C Wired In-Ear Earphones | Inline Mic & Remote', '"Inline" is a real word, not a mangled "Online"');
  assert.equal(cleanTitle('Ben 10: Aliens  Boxer Shorts'), 'Ben 10: Aliens  Boxer Shorts', 'nothing else in the title moves');
  assert.equal(cleanTitle('Online.'), 'Online.', 'a title that is only the tail is left alone');
});

test('a store tail in the page title never reaches the posted deal', async () => {
  await db.run("DELETE FROM offers WHERE store = 'The Souled Store'");
  await db.run('DELETE FROM deals WHERE id NOT IN (SELECT deal_id FROM offers)');
  const page = (og, type) => `<html><head><meta property="og:title" content="${og}"><meta property="og:image" content="https://prod-img.thesouledstore.com/x.jpg">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Product","name":"Short","image":["https://prod-img.thesouledstore.com/x.jpg"],"sku":"1"},
{"@type":"BreadcrumbList","itemListElement":[{"@type":"ListItem","position":1,"name":"Home"},{"@type":"ListItem","position":2,"name":"${type}"}]}]}</script></head></html>`;
  const pages = {
    'jet-black': page('Buy Solids: Jet Black Women Tank Tops online at The Souled Store.', 'Tank Tops'),
    'mint-socks': page('Buy Souled Socks: Mint Macron Women Socks Online.', 'Socks'),
  };
  const fetch = async (url) => {
    const u = String(url);
    if (u === 'https://www.thesouledstore.com/sitemap.xml') return { status: 200, body: `<urlset>${Object.keys(pages).map((s) => `<url><loc>${SS}${s}</loc></url>`).join('')}</urlset>` };
    if (/api\/v2\/product\/[^/]+\/pricing$/.test(u)) return { status: 200, body: JSON.stringify({ price: 500, spl_price: 0, mrp: 1000 }) };
    const slug = u.startsWith(SS) && u.slice(SS.length);
    return pages[slug] ? { status: 200, body: pages[slug] } : { status: 404, body: '' };
  };
  await crawler([souledStoreSource({ fetch })]).runOnce({ force: true, now: clock + 30 * DAY });
  const deals = await botDeals();
  const titles = deals.map((d) => d.title);
  assert.ok(titles.includes('Solids: Jet Black Women Tank Tops'), titles.join(' / '));
  assert.ok(titles.includes('Souled Socks: Mint Macron Women Socks'), titles.join(' / '));
  assert.ok(!titles.some((t) => /online\s+at\s+the\s+souled\s+store|online\.?$|nline$/i.test(t)), 'no posted title carries the store tail');
  const rows = await db.all('SELECT details FROM deals WHERE title IN (?, ?)', 'Solids: Jet Black Women Tank Tops', 'Souled Socks: Mint Macron Women Socks');
  assert.equal(rows.length, 2);
  assert.ok(!rows.some((r) => /online\s+at\s+the\s+souled\s+store/i.test(r.details || '')), 'the drafted description starts from the clean title too');
});

test('draftDetails uses only the title, store and category it is given', () => {
  const d = draftDetails({ title: '  Acme   Kettle 1.5L ', store: 'Vijay Sales', category: 'Home & Kitchen' });
  assert.equal(d, 'Acme Kettle 1.5L is listed on Vijay Sales in the Home & Kitchen category. Prices and availability change often, so check the Vijay Sales page for the current price before you buy.');
  assert.match(draftDetails({ title: 'Thing', store: '', category: 'Fashion' }), /^Thing is listed in the Fashion category\./);
  assert.match(draftDetails({ title: 'Thing', store: 'Shop', category: '' }), /^Thing is listed on Shop\./);
  // A store whose name already starts with "The" must not get a second one.
  assert.match(draftDetails({ title: 'LOTR: Ruling Ring Men Jackets', store: 'The Souled Store', category: 'Fashion' }), /so check The Souled Store page for the current price/);
  assert.equal(draftDetails({ title: '' }), '');
});

test('the default discount cap is 65%: deeper "discounts" are treated as inflated MRPs', () => {
  assert.equal(crawlerConfigFromEnv({}).maxDiscount, 0.65);
  assert.equal(crawlerConfigFromEnv({ CRAWLER_MAX_DISCOUNT: '0.5' }).maxDiscount, 0.5);
});
