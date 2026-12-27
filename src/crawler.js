// Daily deal crawler. Once a day (from 03:00 IST) it asks each store source for products, keeps the
// ones that fit, and posts them as the Sharedeals Admin account, like a person posting a link:
//   • a deal needs a discount (price below MRP, at most 80% off) and a category we cover (CRAWLER_CATEGORIES);
//   • it needs at least CRAWLER_MIN_REVIEWS reviews, except from sources without reviews (Souled Store);
//   • biggest discounts first, at most CRAWLER_MAX_POSTS new deals per source per day, and at most
//     CRAWLER_MAX_PER_TYPE of one kind of product (five near-identical shoelaces aren't five deals);
//   • a product already on the site isn't posted again; the bot's own deals get their price updated,
//     and are marked expired when the discount ends (and live again if it comes back).
// Sources: The Souled Store (its sitemap and public pricing endpoint, a slice of the catalogue a day),
// Vijay Sales (the public catalogue API its own pages use, whole catalogue daily) and Flipkart (its affiliate API, when FLIPKART_AFFILIATE_ID/TOKEN are set). Admin: GET /api/admin/crawler.

import { safeFetch, guessCategory, decodeEntities } from './scrape.js';
import { resolveLink, validateDealBody, validateOfferBody } from './routes/common.js';

const IST_MS = 5.5 * 3600_000;
// How far a rotating source's candidate window moves each run (see the cursor step in runSource).
const ROTATION_STRIDE = 500;
// Vijay Sales answers availability per delivery pincode, and its product page checks this one until a
// visitor enters their own: it is the state every visitor lands on.
const VIJAY_DEFAULT_PINCODE = '520013';
export const BOT = { handle: 'Sharedeals Admin', email: 'bot@sharedeals.in' };

export function crawlerConfigFromEnv(env = process.env) {
  const num = (v, d) => (Number.isFinite(Number(v)) && String(v).trim() !== '' ? Number(v) : d);
  return {
    categories: String(env.CRAWLER_CATEGORIES || 'Electronics,Mobiles,Fashion,Home & Kitchen,Toys & Kids')
      .split(',').map((s) => s.trim()).filter(Boolean),
    minReviews: num(env.CRAWLER_MIN_REVIEWS, 50),
    maxPostsPerSource: num(env.CRAWLER_MAX_POSTS, 30),
    maxPerType: num(env.CRAWLER_MAX_PER_TYPE, 3),
    hourIst: num(env.CRAWLER_HOUR_IST, 3),
    delayMs: num(env.CRAWLER_DELAY_MS, 600),
    maxDiscount: num(env.CRAWLER_MAX_DISCOUNT, 0.65), // fraction off; above this the MRP is probably inflated
    // The same 20% floor the deals run uses to keep or expire a live deal: a thinner discount is not
    // worth a page of its own. No store is exempt.
    minDiscount: num(env.CRAWLER_MIN_DISCOUNT, 0.2),
  };
}

const istNow = (now = Date.now()) => new Date(now + IST_MS);
export const istDate = (now) => istNow(now).toISOString().slice(0, 10);

// A dropped connection or a stalled request is not an answer. The catalogue APIs do both often enough
// that one hiccup used to cost a whole day of that source's deals (Vijay Sales: "Timed out" on 9 Dec,
// "read ECONNRESET" on 13 Dec), so transient failures are retried before the source is given up on.
const TRANSIENT = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|EPIPE|socket hang up|aborted/i;
async function withRetries(fn, attempts = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const retryable = err?.retryable === true
        || (err?.retryable !== false && TRANSIENT.test(`${err?.code || ''} ${err?.message || ''}`));
      if (attempt >= attempts || !retryable) throw err;
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
}

// ------------------------------------------------------------ page helpers

function metaContent(html, key) {
  const re = new RegExp(`<meta[^>]+(?:property|name)=["']${key.replace(/[:.]/g, '\\$&')}["'][^>]*content=["']([^"']*)["']`, 'i');
  const m = html.match(re);
  return m ? decodeEntities(m[1]).trim() : '';
}

/** Every JSON-LD node on a page, @graph flattened. */
function jsonLdNodes(html) {
  const out = [];
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let j;
    try {
      j = JSON.parse(m[1]);
    } catch {
      continue;
    }
    for (const n of [j].flat()) out.push(...(Array.isArray(n?.['@graph']) ? n['@graph'] : [n]));
  }
  return out.filter((n) => n && typeof n === 'object');
}
const ldOfType = (nodes, type) => nodes.find((n) => [n['@type']].flat().includes(type));

/**
 * The brand and GTIN a store publishes for a product in its own structured data. Both are copied as
 * the store states them and left empty when it states nothing: a brand is never guessed from a title,
 * where the leading words are product lines and themes ("TSS Originals:", "Harry Potter:"), not makers.
 */
function brandAndGtin(product) {
  const raw = product?.brand;
  const first = Array.isArray(raw) ? raw[0] : raw;
  const name = String((first && typeof first === 'object' ? first.name : first) || '').trim();
  const gtin = ['gtin14', 'gtin13', 'gtin12', 'gtin8', 'gtin']
    .map((k) => product?.[k])
    .find((v) => /^\d{8,14}$/.test(String(v || '').trim()));
  return { brand: name.slice(0, 80) || null, gtin: gtin ? String(gtin).trim() : null };
}

// ------------------------------------------------------------ sources

/**
 * The Souled Store: the whole catalogue (its sitemap lists ~4,200 product pages; robots.txt allows
 * them), `perRun` products a day in rotation, priced by the endpoint its own pages use. No reviews.
 */
export function souledStoreSource({ fetch = safeFetch, perRun = 600 } = {}) {
  return {
    key: 'souledstore',
    name: 'The Souled Store',
    needsReviews: false,
    defaultCategory: 'Fashion',
    async list({ state, pause }) {
      const sm = await fetch('https://www.thesouledstore.com/sitemap.xml', { maxBytes: 8_000_000 });
      if (sm.status !== 200) throw new Error(`sitemap: HTTP ${sm.status}`);
      const urls = [...new Set([...sm.body.matchAll(/<loc>\s*(https:\/\/www\.thesouledstore\.com\/product\/[^<\s]+)\s*<\/loc>/g)].map((m) => decodeEntities(m[1])))];
      if (!urls.length) throw new Error('sitemap lists no products');
      const start = state.position % urls.length;
      const slice = Array.from({ length: Math.min(perRun, urls.length) }, (_, i) => urls[(start + i) % urls.length]);
      state.position = (start + slice.length) % urls.length;
      const items = [];
      for (const url of slice) {
        const slug = new URL(url).pathname.split('/').pop();
        try {
          const r = await fetch(`https://api.thesouledstore.com/api/v2/product/${encodeURIComponent(slug)}/pricing`, { maxBytes: 20_000, headers: { accept: 'application/json' } });
          if (r.status === 200) {
            const p = JSON.parse(r.body);
            const price = Math.min(...[p.spl_price, p.price].map(Number).filter((v) => v > 0));
            if (Number.isFinite(price)) items.push({ url, price, mrp: Number(p.mrp) || null });
          }
        } catch {
          /* one product failing doesn't stop the run */
        }
        await pause();
      }
      return items;
    },
    async enrich(item) {
      const r = await fetch(item.url, { maxBytes: 3_000_000 });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      const nodes = jsonLdNodes(r.body);
      const product = ldOfType(nodes, 'Product') || {};
      const crumbs = (ldOfType(nodes, 'BreadcrumbList')?.itemListElement || []).map((e) => String(e.name || '')).slice(1, -1);
      item.title = cleanTitle(metaContent(r.body, 'og:title').replace(/^Buy\s+/i, '')) || String(product.name || '');
      item.imageUrl = [product.image].flat()[0] || metaContent(r.body, 'og:image');
      Object.assign(item, brandAndGtin(product));
      // Only the product type ("Men Low Top Sneakers"): the next crumb is the fandom ("Marvel Comics"…).
      item.labels = crumbs.slice(0, 1);
    },
  };
}

/**
 * Stores put their own page title in front of the product name: "… online at The Souled Store.",
 * "… Online.", "… Nline". Stripped so a deal shows the product, not the store's marketing tail, which
 * otherwise ends up in the page title, the drafted description and search results. Only that tail moves;
 * a title that is nothing but the tail is left as it is.
 */
const STORE_TAIL = [
  /[\s,]*\bonline\s+at\s+the\s+souled\s+store\s*\.?$/i,
  /[\s,]*\bonline\s+at\s+the\s+so\s*\.?$/i, // the same tail, cut off mid-word by the store's page
  /[\s,]*\bonline\s*\.?$/i,
  /[\s,]*\bnline\s*\.?$/i, // a mangled "Online"
];
export function cleanTitle(title) {
  let t = String(title || '').trim();
  for (const re of STORE_TAIL) {
    const stripped = t.replace(re, '').trim();
    if (stripped.length >= 3) t = stripped;
  }
  return t;
}

/**
 * The description a crawled deal is posted with: the product's own full name, never shortened, plus
 * the house sentence that says where it is listed and that prices move.
 *
 * Two earlier versions each failed in a different way. One cut the name at 70 characters, which put
 * 153 truncated descriptions in the catalogue and made two variants of a phone read the same; the
 * other dropped the sentence entirely, which left new deals as a bare title stub (40 of them on
 * 24 Dec). So: the whole name, and the sentence, always. `detailsSource` still marks it as drafted,
 * so a person's own writing is never mistaken for it.
 */
export function draftDetails({ title, store, category, variant = false }) {
  // .trim() after the cut: a long name cut at 200 characters can end on a space, which then doubles
  // with the space before "is listed on" (deals 1477 and 1491, 26 Dec).
  const name = cleanTitle(String(title || '')).replace(/\s+/g, ' ').trim().slice(0, 200).trim();
  if (!name) return '';
  const s = String(store || '').trim();
  const c = String(category || '').trim();
  const listed = s && c ? `is listed on ${s} in the ${c} category` : s ? `is listed on ${s}` : c ? `is listed in the ${c} category` : 'is listed on ShareDeals';
  // "check the The Souled Store page" reads wrong; a name that already starts with "The" takes no article.
  const check = s ? `check ${/^the\s/i.test(s) ? s : `the ${s}`} page for the current price` : 'check the store page for the current price';
  const tail = variant ? ` This listing is from ${s || 'another store'}.` : '';
  return `${name} ${listed}. Prices and availability change often, so ${check} before you buy.${tail}`;
}

/**
 * Repair pass for descriptions the generator itself got wrong. A run on 24 Dec, before the template
 * was fixed, posted deals whose description was the bare title; this rewrites those. The query is the
 * whole safety rule: `details_source = 'crawler'` means the text is drafted, never a person's writing
 * (a person editing the description clears that mark), and `details = title` means it is still the
 * stub. A description that carries the house sentence, or any text somebody wrote, is not a candidate.
 * Bounded by `limit` so a mistake cannot touch the catalogue in one go.
 */
export async function repairStubDetails(db, { limit = 50, now = Date.now() } = {}) {
  const rows = await db.all(
    `SELECT d.id, d.title, c.name AS category,
            (SELECT o.store FROM offers o WHERE o.deal_id = d.id AND o.status = 'active' ORDER BY o.price_cents, o.id LIMIT 1) AS store
       FROM deals d LEFT JOIN categories c ON c.id = d.category_id
      WHERE d.details_source = 'crawler'
        AND (btrim(COALESCE(d.details, '')) = btrim(d.title) OR d.details LIKE '%  %')
      ORDER BY d.id LIMIT ?`,
    limit,
  );
  let repaired = 0;
  for (const row of rows) {
    const args = { title: row.title, store: row.store || '', category: row.category || '' };
    let text = draftDetails(args);
    if (!text) continue;
    // Same rule as detailsFor: two listings of one product must not share a description.
    if (await db.get('SELECT 1 FROM deals WHERE details = ? AND id <> ? LIMIT 1', text, row.id)) text = draftDetails({ ...args, variant: true });
    await db.run("UPDATE deals SET details = ?, details_source = 'crawler', updated_at = ? WHERE id = ?", text, now, row.id);
    repaired++;
  }
  return { found: rows.length, repaired };
}

/**
 * The drafted description for a product. If a deal already carries that exact text (two listings of
 * one product), the sentence gains a store clause so the two pages differ. It never falls back to a
 * stub: a description without the sentence is the thing this is here to stop.
 */
export async function detailsFor(db, { title, store, category }) {
  const primary = draftDetails({ title, store, category });
  if (!primary) return '';
  const taken = async (t) => Boolean(await db.get('SELECT 1 FROM deals WHERE details = ? LIMIT 1', t));
  if (!(await taken(primary))) return primary;
  const variant = draftDetails({ title, store, category, variant: true });
  return (await taken(variant)) ? primary : variant;
}

/**
 * Vijay Sales: its whole catalogue (~5,900 products) from the public GraphQL API its product pages
 * use, 200 a request. Prices are the site's own (final price and MRP). No reviews.
 */
export function vijaySalesSource({ fetch = safeFetch, pageSize = 200, maxPages = 60 } = {}) {
  const query = (page) =>
    `{products(filter:{price:{from:"1"}},pageSize:${pageSize},currentPage:${page}){page_info{total_pages} items{sku name url_key stock_status mrp small_image{url} categories{name} price_range{minimum_price{final_price{value}}}}}}`;
  // Category names that are merchandising groups, not product types ("Laptop buckets", "TOP DEAL LAP",
  // "Under 2000", "10000-25000", "Digital Festive", "Gifts For Groom", "Don't Miss Out").
  const promo = /^products$|bucket|deal|sale|offer|best ?sell|top |grand|new launch|trending|combo|under \d|\d\s*-\s*\d|festive|gift|miss out|exclusive|clearance|limited|arrival/i;
  return {
    key: 'vijaysales',
    name: 'Vijay Sales',
    needsReviews: false,
    // Most of the catalogue is rejected (out of stock, other categories), so the run has to move its
    // starting point each day or the same rejects consume the page budget forever.
    rotatesCandidates: true,
    async list({ pause }) {
      const items = [];
      const seen = new Set(); // the same product is often listed under several SKUs
      for (let page = 1, pages = 1; page <= Math.min(pages, maxPages); page++) {
        // The catalogue answers in one 2 MB JSON document, from an Indian host: 8 s was not always
        // enough, so this one request gets a longer deadline and up to three tries.
        const data = await withRetries(async () => {
          const r = await fetch(`https://vsprod.vijaysales.com/graphql?query=${encodeURIComponent(query(page))}`, { maxBytes: 2_000_000, headers: { accept: 'application/json' }, timeoutMs: 20_000 });
          if (r.status !== 200) {
            throw Object.assign(new Error(`catalogue page ${page}: HTTP ${r.status}`), { retryable: r.status >= 500 || r.status === 429 });
          }
          const products = JSON.parse(r.body).data?.products;
          if (!products) throw new Error(`catalogue page ${page}: no products`);
          return products;
        });
        pages = data.page_info?.total_pages || 1;
        for (const p of data.items || []) {
          const title = String(p.name || '').trim().replace(/\s*\|\s*\S{0,3}$/, '');
          if (!p.sku || !p.url_key || seen.has(title.toLowerCase())) continue;
          // Unfinished listings: the store's grey "no image" placeholder, and stub titles ending in an
          // internal product code ("Truke Aura Pro TWS (P257701)"). Often duplicates of a real listing.
          if (/\/placeholder\//i.test(String(p.small_image?.url || '')) || /\(P\d{4,}\)\s*$/.test(title)) continue;
          seen.add(title.toLowerCase());
          items.push({
            url: `https://www.vijaysales.com/p/${encodeURIComponent(p.sku)}/${encodeURIComponent(p.url_key)}`,
            title, // some names end in a cut-off fragment ("… Water Purifier | 4"), trimmed above
            imageUrl: String(p.small_image?.url || '').replace('height=&width=', 'height=500&width=500'),
            price: Number(p.price_range?.minimum_price?.final_price?.value) || null,
            mrp: Number(p.mrp) || null,
            labels: (p.categories || []).map((c) => String(c.name || '').trim().replace(/^regular\s+/i, '')).filter((n) => n && !promo.test(n)),
            inStock: p.stock_status === 'IN_STOCK',
          });
        }
        await pause();
      }
      return items;
    },
    // The product page's own structured data is the last word: the catalogue API's stock flag and price
    // can lag it. A page that is gone (404/410) is skipped too; other fetch trouble keeps the API's data.
    async enrich(item) {
      let r;
      try {
        r = await fetch(item.url, { maxBytes: 3_000_000 });
      } catch {
        return;
      }
      if (r.status === 404 || r.status === 410) throw new Error(`HTTP ${r.status}`);
      if (r.status !== 200) return;
      // A retired product redirects to its category listing, which still answers 200. That is not a product
      // page, so its link would be dead for a shopper the moment we post it: never post one.
      if (r.finalUrl && !new URL(r.finalUrl).pathname.startsWith('/p/')) {
        item.notAProductPage = true;
        return;
      }
      const vproduct = ldOfType(jsonLdNodes(r.body), 'Product');
      const offers = vproduct?.offers;
      const offer = [offers].flat()[0];
      if (!offer) return;
      Object.assign(item, brandAndGtin(vproduct));
      if (/OutOfStock|SoldOut|Discontinued/i.test(String(offer.availability || ''))) item.inStock = false;
      const price = Number(offer.price ?? offer.lowPrice);
      if (price > 0) item.pagePrice = price;
      // The page's own structured data says InStock even when the buy box reads "Currently unavailable":
      // Vijay decides availability per delivery pincode, and every visitor starts on the site's default
      // one. Ask the same serviceability endpoint the product page asks, so a deal is only posted when a
      // visitor would actually see "Add to Cart". A check that cannot answer leaves the post alone.
      const sku = decodeURIComponent(String(item.url).split('/p/')[1]?.split('/')[0] || '');
      if (sku) {
        try {
          const svc = await fetch(`https://oms.vijaysales.systems/v1/servicability?pincode=${VIJAY_DEFAULT_PINCODE}&vanNo=${encodeURIComponent(sku)}&storeList=true`, { maxBytes: 20_000, headers: { accept: 'application/json' }, timeoutMs: 15_000 });
          const d = svc.status === 200 ? JSON.parse(svc.body)?.data?.[sku] : null;
          if (d && (d.isServiceable === false || Number(d.maxQuantity) === 0)) item.inStock = false;
        } catch {
          /* the stock answer is a bonus, not a reason to lose the product */
        }
      }
    },
  };
}

// Searched on Flipkart's affiliate API each day: the categories we cover, no groceries or consumables.
export const FLIPKART_QUERIES = [
  'headphones', 'wireless earbuds', 'bluetooth speaker', 'smartwatch', 'power bank', 'smartphone', 'laptop', 'monitor',
  'toys', 'board games', 'remote control car', 'building blocks', 'soft toys',
  'men t-shirts', 'women dresses', 'sneakers', 'jeans', 'kurta', 'watches', 'backpack',
  'bedsheet', 'cookware', 'home decor', 'storage organiser', 'mixer grinder',
];

/** Flipkart: its affiliate search API for products and prices; each product page for its review count. */
export function flipkartSource({ fetch = safeFetch, env = process.env, queries = FLIPKART_QUERIES } = {}) {
  const id = String(env.FLIPKART_AFFILIATE_ID || '').trim();
  const token = String(env.FLIPKART_AFFILIATE_TOKEN || '').trim();
  const amount = (p) => (p && Number(p.amount) > 0 ? Number(p.amount) : null);
  return {
    key: 'flipkart',
    name: 'Flipkart',
    needsReviews: true,
    missing: id && token ? null : 'Waiting for FLIPKART_AFFILIATE_ID and FLIPKART_AFFILIATE_TOKEN',
    async list({ pause }) {
      const items = [];
      let failures = 0;
      for (const q of queries) {
        try {
          const r = await fetch(`https://affiliate-api.flipkart.net/affiliate/1.0/search.json?query=${encodeURIComponent(q)}&resultCount=10`, {
            headers: { 'Fk-Affiliate-Id': id, 'Fk-Affiliate-Token': token, accept: 'application/json' },
          });
          if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
          for (const p of JSON.parse(r.body).products || []) {
            const b = p.productBaseInfoV1 || {};
            const images = b.imageUrls || {};
            if (!b.productUrl) continue;
            items.push({
              url: b.productUrl,
              title: b.title,
              imageUrl: images['800x800'] || images['400x400'] || Object.values(images)[0] || '',
              price: amount(b.flipkartSpecialPrice) ?? amount(b.flipkartSellingPrice),
              mrp: amount(b.maximumRetailPrice),
              labels: String(b.categoryPath || '').split('>').map((s) => s.trim()).filter(Boolean),
              inStock: b.inStock !== false,
            });
          }
        } catch {
          failures++;
        }
        await pause();
      }
      if (failures === queries.length) throw new Error('Flipkart affiliate API refused every search (check the ID and token)');
      return items;
    },
    async enrich(item) {
      const r = await fetch(item.url, { maxBytes: 4_000_000 });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      const rating = ldOfType(jsonLdNodes(r.body), 'Product')?.aggregateRating || {};
      item.reviews = Number(rating.reviewCount ?? rating.ratingCount) || 0;
    },
  };
}

// ------------------------------------------------------------ the crawler

export function createCrawler({ db, repo, blocklist, push, indexNow, resolveUrl, approvedStores, sources, config = crawlerConfigFromEnv(), log = console, pause }) {
  const wait = pause || (() => new Promise((r) => setTimeout(r, config.delayMs)));
  let running = null;

  async function botUserId() {
    const row = await db.get('SELECT id FROM users WHERE lower(handle) = lower(?)', BOT.handle);
    if (row) return row.id;
    // No password: nobody can sign in as the bot.
    return (await db.get("INSERT INTO users (email, handle, password_hash, created_at) VALUES (?, ?, '', ?) RETURNING id", BOT.email, BOT.handle, Date.now())).id;
  }

  async function runSource(src, botId) {
    const stats = { found: 0, posted: 0, updated: 0, expired: 0, skipped: {} };
    const skip = (why) => void (stats.skipped[why] = (stats.skipped[why] || 0) + 1);
    const saved = await db.get('SELECT position FROM crawler_state WHERE source = ?', src.key);
    const state = { position: saved?.position || 0 };
    const items = await src.list({ state, pause: wait });
    await db.run(
      'INSERT INTO crawler_state (source, position, updated_at) VALUES (?, ?, ?) ON CONFLICT (source) DO UPDATE SET position = EXCLUDED.position, updated_at = EXCLUDED.updated_at',
      src.key, state.position, Date.now(),
    );
    stats.found = items.length;
    const cats = new Map((await db.all('SELECT id, name FROM categories WHERE active = 1')).map((c) => [c.name, c.id]));
    const now = Date.now();

    // 1. Products already on the site: keep the bot's own deals current; leave everyone else's alone.
    const fresh = [];
    for (const item of items) {
      let link;
      try {
        link = await resolveLink(item.url, resolveUrl, approvedStores);
      } catch {
        skip('not_a_store_link');
        continue;
      }
      const isDeal = item.price > 0 && item.mrp > item.price && item.inStock !== false;
      const existing = await db.get(
        `SELECT o.id, o.deal_id, o.submitted_by, o.price_cents, o.full_price_cents, d.expired_at, d.expired_by
           FROM offers o JOIN deals d ON d.id = o.deal_id
          WHERE o.canonical_url_hash = ? AND o.status = 'active' AND d.status = 'active'`,
        link.hash,
      );
      if (existing) {
        if (existing.submitted_by !== botId) skip('already_posted');
        else if (!isDeal) {
          if (!existing.expired_at) {
            await db.run('UPDATE deals SET expired_at = ?, expired_by = ? WHERE id = ?', now, botId, existing.deal_id);
            indexNow?.queue([existing.deal_id]);
            stats.expired++;
          }
        } else {
          const price = Math.round(item.price * 100);
          const full = Math.round(item.mrp * 100);
          // An expiry a person made is final: the price is kept current, but nothing else moves.
          const heldByHand = Boolean(existing.expired_at) && existing.expired_by !== botId;
          if (price !== existing.price_cents || full !== existing.full_price_cents) {
            await db.run('UPDATE offers SET price_cents = ?, full_price_cents = ?, updated_at = ? WHERE id = ?', price, full, now, existing.id);
            await repo.refreshDealPricing(existing.deal_id);
            if (!heldByHand) {
              indexNow?.queue([existing.deal_id]);
              stats.updated++;
            }
          }
          // Only the bot's own expiry (the discount ended, the product came back) may be undone here.
          if (existing.expired_at && existing.expired_by === botId) await db.run('UPDATE deals SET expired_at = NULL, expired_by = NULL WHERE id = ?', existing.deal_id);
          else if (heldByHand) skip('expired_by_hand');
        }
        continue;
      }

      if (!isDeal) {
        skip(item.inStock === false ? 'out_of_stock' : 'no_discount');
        continue;
      }
      // Deep discounts are almost always a pre-booking token amount or a made-up MRP, not a deal.
      if (item.price < item.mrp * (1 - (config.maxDiscount ?? 0.8))) {
        skip('implausible_discount');
        continue;
      }
      // Too thin to be worth a page: the posting floor, matching the 20% a live deal is kept at.
      if (item.price > item.mrp * (1 - (config.minDiscount ?? 0.2))) {
        skip('below_floor');
        continue;
      }
      fresh.push({ item, link, discount: 1 - item.price / item.mrp });
    }

    // 2. New products, biggest discount first, up to the daily limit.
    fresh.sort((a, b) => b.discount - a.discount);
    // A rejected product stays "new", so a source whose candidates are mostly rejects (Vijay Sales) was
    // re-examining the same high-discount ones every day and never reaching the rest of its catalogue.
    // Such a source rotates where the list starts, and the cursor moves past what this run examined.
    const rotate = Boolean(src.rotatesCandidates) && fresh.length > 0;
    const start = rotate ? state.position % fresh.length : 0;
    const queue = rotate ? [...fresh.slice(start), ...fresh.slice(0, start)] : fresh;
    let lastLooked = -1;
    const category = (item) => guessCategory(item.labels || [], item.title || '');
    // Kind of product: the store's product type, else the start of the title ("Signature Laces: …").
    const kind = (item) => String(item.labels?.at(-1) || String(item.title || '').split(/[:|-]/)[0]).trim().toLowerCase();
    const perKind = new Map();
    let enriched = 0;
    for (const [i, { item, link }] of queue.entries()) {
      if (stats.posted >= config.maxPostsPerSource) {
        skip('daily_limit');
        continue;
      }
      // Rule out what we can before fetching the product page.
      const early = item.title || item.labels?.length ? category(item) : null;
      if (early && !config.categories.includes(early)) {
        skip('category');
        continue;
      }
      if (src.enrich) {
        // Page fetches are slow and polite: cap how many a run spends on candidates that then get skipped.
        // This is the page budget, not the post cap: nothing has been posted to reach it.
        if (++enriched > config.maxPostsPerSource * 4) {
          skip('page_budget');
          continue;
        }
        lastLooked = i;
        try {
          await src.enrich(item);
        } catch {
          skip('page_unavailable');
          continue;
        } finally {
          await wait();
        }
      }
      if (item.notAProductPage) {
        skip('listing_redirect');
        continue;
      }
      if (item.inStock === false) {
        skip('out_of_stock');
        continue;
      }
      // The product page shows a different price than the catalogue: one of them is stale, so don't post.
      if (item.pagePrice && Math.abs(item.pagePrice - item.price) > item.price * 0.02) {
        skip('price_mismatch');
        continue;
      }
      const cat = category(item) || src.defaultCategory;
      if (!config.categories.includes(cat) || !cats.has(cat)) {
        skip('category');
        continue;
      }
      if (src.needsReviews && !((item.reviews || 0) >= config.minReviews)) {
        skip('few_reviews');
        continue;
      }
      if ((perKind.get(kind(item)) || 0) >= config.maxPerType) {
        skip('similar_today');
        continue;
      }
      // No live listing for this product, but a person may have expired it on purpose. That stays final:
      // the crawl must not bring the product back as a fresh deal either. Only an expiry the bot itself
      // made (or none at all) leaves the product free to be posted again. Asked here, once per candidate
      // about to be posted, rather than for every item in the catalogue.
      const expiredByHand = await db.get(
        `SELECT d.id FROM deals d JOIN offers o ON o.deal_id = d.id
          WHERE o.canonical_url_hash = ? AND d.status = 'active' AND d.expired_at IS NOT NULL
            AND (d.expired_by IS NULL OR d.expired_by != ?)
          ORDER BY d.expired_at DESC LIMIT 1`,
        link.hash, botId,
      );
      if (expiredByHand) {
        skip('expired_by_hand');
        continue;
      }
      try {
        const storeName = approvedStores[link.storeKey] || src.name;
        // A store's own page title can still carry its marketing tail; it never reaches the site.
        const title = cleanTitle(item.title);
        // Posted with a drafted description, so the backlog of pages without one stops growing.
        const deal = await validateDealBody(db, { title: title.slice(0, 200), imageUrl: item.imageUrl || '', categoryId: cats.get(cat), details: await detailsFor(db, { title, store: storeName, category: cat }), brand: item.brand || '', gtin: item.gtin || '' });
        deal.detailsSource = 'crawler';
        const offer = validateOfferBody({ price: item.price, fullPrice: item.mrp, store: storeName });
        await blocklist.assertAllowed(String(link.url), String(link.resolved), deal.title);
        if ((await repo.findMatches(deal, { storeKey: link.storeKey })).some((m) => m.confidence === 'high')) {
          skip('same_product_on_site');
          continue;
        }
        const id = await repo.createDealWithOffer(botId, deal, link, offer);
        stats.posted++;
        perKind.set(kind(item), (perKind.get(kind(item)) || 0) + 1);
        setImmediate(() => push?.notifyNewDeal(id));
        indexNow?.queue([id]); // Bing & co. hear about it now; Google reads it from sitemap.xml
      } catch (err) {
        skip(err.status === 409 ? 'already_posted' : 'invalid');
      }
    }
    if (rotate) {
      // Jump a fixed stride each run rather than creeping forward by the 120 candidates a run can
      // actually examine: at that pace a full pass of a 3,500-product catalogue takes a month. A
      // stride of 500 walks it in about a week, at the cost of re-reading the top-discount candidates
      // weekly instead of daily. If a run somehow examines more than the stride, that wins.
      const examined = lastLooked < 0 ? 1 : Math.max(1, lastLooked + 1 - stats.posted);
      state.position = start + Math.max(ROTATION_STRIDE, examined);
      await db.run(
        'INSERT INTO crawler_state (source, position, updated_at) VALUES (?, ?, ?) ON CONFLICT (source) DO UPDATE SET position = EXCLUDED.position, updated_at = EXCLUDED.updated_at',
        src.key, state.position, Date.now(),
      );
    }
    return stats;
  }

  /**
   * One crawl. Once per IST day unless `force` (the admin "Run now"), or once ever per `key`
   * (CRAWLER_RUN_ONCE, so a restart doesn't repeat it). Resolves to the run's stats.
   */
  async function runOnce({ force = false, key = null, only = null, now = Date.now() } = {}) {
    if (running) return running;
    running = (async () => {
      const day = istDate(now);
      const runDate = key ? `once ${key}` : force ? `${day} manual ${istNow(now).toISOString().slice(11, 23)}` : day;
      // Already ran today (here or on another server) → nothing to do, unless that run was cut off by a
      // restart (still "running" after 2 hours), in which case this one takes over.
      const claim =
        (await db.get('INSERT INTO crawler_runs (run_date, started_at) VALUES (?, ?) ON CONFLICT (run_date) DO NOTHING RETURNING id', runDate, now)) ||
        (await db.get("UPDATE crawler_runs SET started_at = ? WHERE run_date = ? AND status = 'running' AND started_at < ? RETURNING id", now, runDate, now - 2 * 3600_000));
      if (!claim) return null;
      const stats = {};
      let failed = false;
      try {
        const botId = await botUserId();
        for (const src of sources) {
          if (only && !only.includes(src.key)) continue;
          if (src.missing) {
            stats[src.key] = { waiting: src.missing };
            continue;
          }
          try {
            stats[src.key] = await runSource(src, botId);
          } catch (err) {
            stats[src.key] = { error: err.message };
            log.error(`[crawler] ${src.key} failed: ${err.message}`);
          }
        }
      } catch (err) {
        failed = true;
        stats.error = err.message;
      }
      await db.run('UPDATE crawler_runs SET finished_at = ?, status = ?, stats = ? WHERE id = ?', Date.now(), failed ? 'failed' : 'done', JSON.stringify(stats), claim.id);
      log.log(`[crawler] ${runDate}: ${JSON.stringify(stats)}`);
      return stats;
    })().finally(() => {
      running = null;
    });
    return running;
  }

  /** Check every 15 minutes; run once a day from CRAWLER_HOUR_IST. */
  function schedule() {
    const tick = () => {
      // Repair any title-only description the generator left behind (see repairStubDetails). Cheap and
      // bounded, and it runs on every tick rather than once a day so a bad run is put right the same day.
      repairStubDetails(db, { limit: 50 })
        .then((r) => {
          if (r.repaired) log.log(`[crawler] repaired ${r.repaired} title-only description(s)`);
        })
        .catch((err) => log.error(`[crawler] description repair failed: ${err.message}`));
      if (istNow().getUTCHours() >= config.hourIst) runOnce().catch((err) => log.error(`[crawler] run failed: ${err.message}`));
    };
    const first = setTimeout(tick, 120_000);
    const every = setInterval(tick, 15 * 60_000);
    first.unref();
    every.unref();
    return () => {
      clearTimeout(first);
      clearInterval(every);
    };
  }

  return { runOnce, schedule, isRunning: () => Boolean(running), config, sources };
}
