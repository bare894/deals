// Search engines and bots: per-page titles, descriptions and canonical links, structured data
// (JSON-LD), a server-rendered copy of each page's main content (the SPA replaces it on load, but
// crawlers that don't run JavaScript read it), robots.txt and sitemap.xml.
import { escapeHtml, inr } from './http.js';
import { slugify } from './db.js';
import { dealMetaDescription, dealMetaTitle, sizedImage } from '../public/meta.js';

const SITE = 'ShareDeals';
const SITE_TITLE = 'ShareDeals.in | The Best Online Deals and Bargains in India';
const SITE_DESC = "Find and share the best deals on India's top online stores, voted on by the community.";
const clipText = (t, max) => (t.length <= max ? t : t.slice(0, max - 1).replace(/\s+\S*$/, '') + '.');
// Google's merchant listings reject a product name longer than 150 characters ("invalid string
// length in field name"), and store titles copied verbatim run to 200, so 122 of the live deal
// pages carry a name Google will not take. Only the structured-data name is shortened: the page
// title, H1, meta description and share text keep the store's own words. The cut lands on a word
// boundary with any trailing separator dropped, so the name still reads like a product name
// instead of a chopped string.
const PRODUCT_NAME_MAX = 150;
// Words that leave a name hanging ("... | Easy to") when a cut lands right after one.
const NAME_TAIL_WORDS = new Set(['to', 'with', 'for', 'and', 'or', 'of', 'in', 'on', 'by', 'from', 'the', 'a', 'an', 'plus']);
export function productName(title) {
  const s = String(title ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= PRODUCT_NAME_MAX) return s;
  // These store titles are segments joined by " | ". Ending on a segment boundary keeps whole
  // phrases ("... | Soft Touch Button") instead of half of one ("... | Easy to"), so try that first
  // and only fall back to a word cut when it would throw most of the name away.
  const parts = s.split(' | ');
  if (parts.length > 1) {
    let out = parts[0];
    for (const part of parts.slice(1)) {
      if (out.length + 3 + part.length > PRODUCT_NAME_MAX) break;
      out += ` | ${part}`;
    }
    if (out.length >= PRODUCT_NAME_MAX / 2) return out;
  }
  const cut = s.slice(0, PRODUCT_NAME_MAX);
  const space = cut.lastIndexOf(' ');
  // Only cut at a space that keeps most of the allowance; a single 160-character word is cut plainly.
  const base = space >= PRODUCT_NAME_MAX * 0.6 ? cut.slice(0, space) : cut;
  const words = base.replace(/[\s,;:|/+\-\u2013\u2014]+$/, '').trim().split(' ');
  while (words.length > 8 && NAME_TAIL_WORDS.has(words[words.length - 1].toLowerCase().replace(/[^\w&]/g, ''))) words.pop();
  return words.join(' ');
}
const nameList = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] || '');
const LIST_LIMIT = 60;

// Pages that are only useful to a signed-in person, never in search results.
const STATIC_PAGES = {
  '/privacy': { title: 'Privacy Policy | ShareDeals', description: 'How ShareDeals collects, uses and protects your information, and the choices you have.' },
  '/terms': { title: 'Terms of Use | ShareDeals', description: 'The rules for using ShareDeals: posting deals, voting, comments and affiliate links.' },
  '/feedback': { title: 'Send Feedback | ShareDeals', description: 'Tell the ShareDeals team what works, what is broken and which deals or stores you want to see.' },
  '/delete-account': { title: 'Delete Your Account | ShareDeals', description: 'How to delete your ShareDeals account and the data that goes with it.' },
};
const PRIVATE = /^\/(admin|account|submit|saved|alerts|login|register|forgot-password|reset-password)(\/|$)|^\/deals\/\d+\/edit$/;
// Every path the SPA knows; anything else is a real 404.
const KNOWN = /^\/(deals|submit|saved|alerts|login|register|forgot-password|reset-password|account|account\/delete|privacy|terms|delete-account|feedback|admin(\/\w+)?|deals\/\d+(\/[a-z0-9-]+)?|c\/[a-z0-9-]+|store\/[a-z0-9-]+)?$/;

export function dealSlug(title) {
  const s = slugify(title);
  return (s.length > 80 ? s.slice(0, 80).replace(/-[^-]*$/, '') : s) || 'deal';
}
export const dealPath = (d) => `/deals/${d.id}/${dealSlug(d.title)}`;

const esc = escapeHtml;
const priceText = (d) => (d.price === 0 ? 'FREE' : d.price != null ? inr(d.price) : '');
const ld = (obj) => `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, '\\u003c')}</script>`;

/**
 * How long a listed price is presented as valid (Offer.priceValidUntil). The crawler re-checks
 * prices daily and expires deals whose discount no longer clears the floor, so a week is the
 * conservative outer bound rather than a promise about the store's own sale end date.
 */
const PRICE_VALID_DAYS = 7;
const priceValidUntil = () => new Date(Date.now() + PRICE_VALID_DAYS * 86_400_000).toISOString().slice(0, 10);

function dealDescription(d) {
  const price = priceText(d);
  return [
    price && `${price}${d.fullPrice ? ` (MRP ${inr(d.fullPrice)}${d.discountPct ? `, ${d.discountPct}% off` : ''})` : ''} on ${d.store}`,
    d.offerCount > 1 ? `· compare ${d.offerCount} stores` : '',
    `· ${d.score >= 0 ? '+' : ''}${d.score} votes`,
  ]
    .filter(Boolean)
    .join(' ');
}

// A store's grey "no image" picture is not a product photo: leave it out of structured data and previews.
const isPlaceholderImage = (u) => !u || /\/placeholder\//i.test(String(u));
const realImage = (base, d) => {
  if (isPlaceholderImage(d.imageUrl)) return null;
  return d.imageUrl.startsWith('/') ? `${base}${d.imageUrl}` : d.imageUrl;
};
const absImage = (base, d) => realImage(base, d) || `${base}/img/og-image.png`;

/** Longer description for a product's structured data: what it is, price, discount and where. */
function productDescription(d) {
  const price = priceText(d);
  const parts = [d.title];
  if (price) parts.push(`${price}${d.fullPrice > d.price ? ` (MRP ${inr(d.fullPrice)}${d.discountPct ? `, ${d.discountPct}% off` : ''})` : ''} on ${d.store}`);
  if (d.category?.name) parts.push(`Category: ${d.category.name}`);
  if (d.offerCount > 1) parts.push(`Compare prices at ${d.offerCount} stores`);
  parts.push('Shared and voted on by the ShareDeals community in India');
  return parts.join('. ') + '.';
}

function dealListHtml(deals) {
  if (!deals.length) return '<p>No deals here yet.</p>';
  return `<ul class="ssr-list">${deals
    .map(
      (d) => `<li><a href="${esc(dealPath(d))}">${esc(d.title)}</a>: ${esc(priceText(d))}${d.fullPrice > d.price ? ` <s>${esc(inr(d.fullPrice))}</s>` : ''}${d.discountPct ? ` (${d.discountPct}% off)` : ''} on ${esc(d.store || '')}</li>`,
    )
    .join('')}</ul>`;
}

const pageParam = (query) => { const n = parseInt(query.get('page') || '1', 10); return Number.isFinite(n) && n >= 1 ? Math.min(n, 1000) : 1; };
const pageTitle = (t, pg) => (pg > 1 ? `${t.replace(/ \| ShareDeals(\.in)?$/, '')} - Page ${pg} | ShareDeals` : t);
const pageDesc = (d, pg) => (pg > 1 ? `${String(d).replace(/\.?$/, '')}. Page ${pg}.` : d);
const pageUrl = (path, n) => (n > 1 ? `${path}?page=${n}` : path);

/** Real <a href> page links so crawlers can reach every deal: all pages when few, else a window plus the ends. */
function pagerHtml(path, page, pages) {
  if (pages <= 1) return '';
  const show = new Set([1, 2, 3, pages - 1, pages]);
  if (pages <= 20) for (let i = 1; i <= pages; i++) show.add(i);
  for (let i = page - 3; i <= page + 3; i++) if (i >= 1 && i <= pages) show.add(i);
  const nums = [...show].filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
  const items = [];
  if (page > 1) items.push(`<a href="${esc(pageUrl(path, page - 1))}" rel="prev">Newer</a>`);
  let last = 0;
  for (const n of nums) {
    if (n - last > 1) items.push('<span>…</span>');
    items.push(n === page ? `<span aria-current="page">${n}</span>` : `<a href="${esc(pageUrl(path, n))}">${n}</a>`);
    last = n;
  }
  if (page < pages) items.push(`<a href="${esc(pageUrl(path, page + 1))}" rel="next">Older</a>`);
  return `<nav class="pagination" aria-label="Pagination">${items.join(' ')}</nav>`;
}

function breadcrumbs(base, items) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map(([name, path], i) => ({ '@type': 'ListItem', position: i + 1, name, item: `${base}${path}` })),
  };
}

const itemList = (base, deals) => ({
  '@context': 'https://schema.org',
  '@type': 'ItemList',
  itemListElement: deals.slice(0, 30).map((d, i) => ({ '@type': 'ListItem', position: i + 1, url: `${base}${dealPath(d)}`, name: d.title })),
});

export function createSeo({ db, repo }) {
  async function categories() {
    return db.all("SELECT id, name, slug FROM categories WHERE active = 1 ORDER BY name = 'Other', name");
  }

  /** Stores with live deals, keyed by URL slug: [{ slug, name, count }]. */
  async function stores() {
    const rows = await db.all(
      `SELECT o.store, COUNT(DISTINCT o.deal_id) AS n FROM offers o JOIN deals d ON d.id = o.deal_id
        WHERE o.status = 'active' AND d.status = 'active' GROUP BY o.store ORDER BY n DESC`,
    );
    const bySlug = new Map();
    for (const r of rows) {
      const slug = slugify(r.store);
      if (slug && !bySlug.has(slug)) bySlug.set(slug, { slug, name: r.store, count: r.n });
    }
    return [...bySlug.values()];
  }

  /** Top categories and stores by live deal count, with links: for the home page body. */
  async function popularBlock(storeList) {
    const catRows = await db.all(
      `SELECT c.name, c.slug, COUNT(*) AS n FROM deals d JOIN categories c ON c.id = d.category_id
        WHERE d.status = 'active' AND c.active = 1 AND c.name <> 'Other' GROUP BY c.name, c.slug ORDER BY n DESC LIMIT 8`,
    );
    const item = (href, name, n) => `<li><a href="${esc(href)}">${esc(name)} deals</a> (${Number(n)})</li>`;
    return `<section><h2>Popular categories</h2><ul>${catRows.map((c) => item(`/c/${c.slug}`, c.name, c.n)).join('')}</ul>
      <h2>Top stores</h2><ul>${storeList.slice(0, 8).map((st) => item(`/store/${st.slug}`, st.name, st.count)).join('')}</ul></section>`;
  }

  async function introFor(kind, slug) {
    return (await db.get('SELECT intro FROM page_intros WHERE kind = ? AND slug = ?', kind, slug))?.intro || '';
  }
  const introHtml = (text) => (text ? `<p class="page-intro">${esc(text)}</p>` : '');

  async function categoryDescription(cat) {
    const n = Number((await db.get("SELECT COUNT(*) AS n FROM deals WHERE status = 'active' AND category_id = ?", cat.id))?.n || 0);
    const catStores = await topStoreNames(cat.id, 3);
    return clipText(
      n ? `Browse ${countLabel(n, 'deal')} in ${cat.name} across India${catStores.length ? `, from ${nameList(catStores)}` : ''}. Voted on by the community and updated daily.` : `Find and share ${cat.name} deals from India's online stores, voted on by the ShareDeals community.`,
      160,
    );
  }
  async function storeDescription(store) {
    const storeCats = await topCategoryNames(store.name, 3);
    return clipText(
      `Browse ${countLabel(store.count, 'deal')} from ${store.name} in India${storeCats.length ? `, including ${nameList(storeCats)}` : ''}. Voted on by the community and updated daily.`,
      160,
    );
  }
  /** For the app: the admin-written intro and the meta description of a category or store page. */
  async function pageInfo(kind, slug) {
    const item = kind === 'category' ? (await categories()).find((c) => c.slug === slug) : (await stores()).find((st) => st.slug === slug);
    if (!item) return null;
    return { intro: await introFor(kind, slug), description: kind === 'category' ? await categoryDescription(item) : await storeDescription(item) };
  }

  const countLabel = (n, what) => `${n} live ${what}${n === 1 ? '' : 's'}`;
  async function totalDeals() {
    return Number((await db.get("SELECT COUNT(*) AS n FROM deals WHERE status = 'active'"))?.n || 0);
  }
  async function topStoreNames(categoryId, limit) {
    const rows = await db.all(
      `SELECT o.store, COUNT(DISTINCT o.deal_id) AS n FROM offers o JOIN deals d ON d.id = o.deal_id
        WHERE o.status = 'active' AND d.status = 'active' ${categoryId ? 'AND d.category_id = ?' : ''} GROUP BY o.store ORDER BY n DESC LIMIT ?`,
      ...(categoryId ? [categoryId, limit] : [limit]),
    );
    return rows.map((r) => r.store);
  }
  async function topCategoryNames(storeName, limit) {
    const rows = await db.all(
      `SELECT c.name, COUNT(DISTINCT d.id) AS n FROM offers o JOIN deals d ON d.id = o.deal_id JOIN categories c ON c.id = d.category_id
        WHERE o.status = 'active' AND d.status = 'active' AND o.store = ? AND c.name <> 'Other' GROUP BY c.name ORDER BY n DESC LIMIT ?`,
      storeName,
      limit,
    );
    return rows.map((r) => r.name);
  }
  const shortTitle = (head, tail) => (`${head} | ${SITE}`.length <= 60 ? `${head} | ${SITE}` : `${tail} | ${SITE}`);

  const storeBySlug = async (slug) => (await stores()).find((s) => s.slug === slug) || null;

  function linksNav(cats, storeList) {
    return `<nav aria-label="Browse"><p><a href="/deals">All deals</a></p><h2>Categories</h2><ul>${cats.map((c) => `<li><a href="/c/${esc(c.slug)}">${esc(c.name)} deals</a></li>`).join('')}</ul>
      <h2>Stores</h2><ul>${storeList.slice(0, 20).map((s) => `<li><a href="/store/${esc(s.slug)}">${esc(s.name)} deals</a></li>`).join('')}</ul></nav>`;
  }

  /**
   * What to serve for a non-API, non-static GET. Returns { status, redirect } or
   * { status, title, description, canonical, noindex, ogType, image, extraMeta, jsonld, body }.
   */
  async function homeDescription() {
    const top = await topStoreNames(null, 5);
    return clipText(top.length ? `Find and share the best deals on ${top.join(', ')} and more, voted on by the community. New deals every day.` : SITE_DESC, 160);
  }

  async function listDescription(hot) {
    const total = await totalDeals();
    const top = await topStoreNames(null, 4);
    const from = top.length ? ` from ${top.join(', ')} and more` : '';
    return clipText(hot ? `The most upvoted deals in India right now${from}, picked by the ShareDeals community.` : `Browse ${countLabel(total, 'deal')} in India${from}, voted on by the ShareDeals community.`, 160);
  }

  async function page(base, pathname, query) {
    // Typed or bookmarked, never linked from the site: /signup 404'd for anyone who guessed it.
    if (pathname === '/signup') return { status: 301, redirect: `/register${query.toString() ? `?${query}` : ''}` };
    // Old query-string category links → clean category URLs.
    if (pathname === '/deals' && query.get('category') && !query.get('q')) {
      const rest = new URLSearchParams(query);
      rest.delete('category');
      return { status: 301, redirect: `/c/${encodeURIComponent(query.get('category'))}${rest.toString() ? `?${rest}` : ''}` };
    }

    const dealMatch = pathname.match(/^\/deals\/(\d{1,9})(?:\/([a-z0-9-]+))?$/);
    if (dealMatch && dealMatch[2] !== 'edit') {
      const id = Number(dealMatch[1]);
      const row = await repo.getDealRow(id);
      if (row?.merged_into) {
        const target = await repo.getDealRow(row.merged_into);
        return { status: 301, redirect: target ? dealPath(target) : `/deals/${row.merged_into}` };
      }
      if (!row) return { status: 404, title: 'Deal not found', noindex: true, body: '<h1>Deal not found</h1><p><a href="/deals">See all deals</a></p>' };
      if (row.status !== 'active' || row.expired_at) {
        // An expired deal keeps its row (status 'active', expired_at set), so it used to answer 200 with
        // an "expired" banner and an indexable page: Google reads that as a soft 404 (Search Console,
        // 21 Dec). 410 says the page is gone and is the honest answer for a deal nobody can buy. This
        // sits after the merge redirect and before the slug canonicalisation on purpose, so an expired
        // deal answers 410 on any slug instead of bouncing through a 301 first.
        const cat = row.category_id ? await db.get('SELECT name, slug FROM categories WHERE id = ?', row.category_id) : null;
        return {
          status: 410,
          title: 'Deal no longer available',
          noindex: true,
          body: `<h1>${esc(row.title)}</h1><p>This deal is no longer available.</p><p>${cat ? `<a href="/c/${esc(cat.slug)}">More ${esc(cat.name)} deals</a> · ` : ''}<a href="/deals">See all deals</a></p>`,
        };
      }
      const want = dealPath(row);
      if (pathname !== want) return { status: 301, redirect: want };
      return dealPage(base, id);
    }

    if (PRIVATE.test(pathname)) return { status: 200, title: SITE_TITLE, noindex: true, body: '' };
    if (!KNOWN.test(pathname)) return { status: 404, title: 'Page not found', noindex: true, body: '<h1>Page not found</h1><p><a href="/">Back to home</a></p>' };

    const cats = await categories();
    const storeList = await stores();

    const catMatch = pathname.match(/^\/c\/([a-z0-9-]+)$/);
    if (catMatch) {
      const cat = cats.find((c) => c.slug === catMatch[1]);
      if (!cat) return { status: 404, title: 'Category not found', noindex: true, body: '<h1>Category not found</h1><p><a href="/deals">See all deals</a></p>' };
      const hot = query.get('sort') === 'hot';
      const pg = pageParam(query);
      const total = await repo.countDeals({ categorySlug: cat.slug });
      const pages = Math.max(1, Math.ceil(total / LIST_LIMIT));
      if (pg > pages) return { status: 404, title: 'Page not found', noindex: true, body: `<h1>Page not found</h1><p><a href="${esc(`/c/${cat.slug}`)}">Back to ${esc(cat.name)} deals</a></p>` };
      const { items } = await repo.listDeals({ sort: hot ? 'hot' : 'new', categorySlug: cat.slug, limit: LIST_LIMIT, page: pg });
      const path = `/c/${cat.slug}`;
      const h1 = `${cat.name} deals today`;
      const intro = await introFor('category', cat.slug);
      return {
        status: 200,
        title: pageTitle(shortTitle(`${cat.name} Deals in India Today`, `${cat.name} Deals Today`), pg),
        description: pageDesc(await categoryDescription(cat), pg),
        canonical: `${base}${pageUrl(path, pg)}`,
        noindex: Boolean(query.get('q')) || hot, // sorted views are thin duplicates of the main list
        jsonld: [breadcrumbs(base, [['Home', '/'], [cat.name, path]]), itemList(base, items)],
        body: `<h1>${esc(h1)}</h1>${intro ? introHtml(intro) : `<p>Latest ${esc(cat.name)} deals and discounts in India, vetted by the community.</p>`}${dealListHtml(items)}${pagerHtml(path, pg, pages)}${linksNav(cats, storeList)}`,
      };
    }

    const storeMatch = pathname.match(/^\/store\/([a-z0-9-]+)$/);
    if (storeMatch) {
      const store = storeList.find((s) => s.slug === storeMatch[1]);
      if (!store) return { status: 404, title: 'Store not found', noindex: true, body: '<h1>Store not found</h1><p><a href="/deals">See all deals</a></p>' };
      const pg = pageParam(query);
      const total = await repo.countDeals({ storeName: store.name });
      const pages = Math.max(1, Math.ceil(total / LIST_LIMIT));
      if (pg > pages) return { status: 404, title: 'Page not found', noindex: true, body: `<h1>Page not found</h1><p><a href="${esc(`/store/${store.slug}`)}">Back to ${esc(store.name)} deals</a></p>` };
      const { items } = await repo.listDeals({ storeName: store.name, limit: LIST_LIMIT, page: pg });
      const path = `/store/${store.slug}`;
      const h1 = `${store.name} deals today`;
      const intro = await introFor('store', store.slug);
      return {
        status: 200,
        title: pageTitle(shortTitle(`${store.name} Deals & Offers Today`, `${store.name} Deals Today`), pg),
        description: pageDesc(await storeDescription(store), pg),
        canonical: `${base}${pageUrl(path, pg)}`,
        jsonld: [breadcrumbs(base, [['Home', '/'], [`${store.name} deals`, path]]), itemList(base, items)],
        body: `<h1>${esc(h1)}</h1>${intro ? introHtml(intro) : `<p>Every live ${esc(store.name)} deal on ShareDeals, newest first.</p>`}${dealListHtml(items)}${pagerHtml(path, pg, pages)}${linksNav(cats, storeList)}`,
      };
    }

    if (pathname === '/deals') {
      const q = (query.get('q') || '').trim();
      const hot = query.get('sort') === 'hot';
      const plain = !q && !hot;
      const pg = plain ? pageParam(query) : 1;
      const pages = plain ? Math.max(1, Math.ceil((await repo.countDeals()) / LIST_LIMIT)) : 1;
      if (pg > pages) return { status: 404, title: 'Page not found', noindex: true, body: '<h1>Page not found</h1><p><a href="/deals">See all deals</a></p>' };
      const { items } = await repo.listDeals({ sort: hot ? 'hot' : 'new', q: q.slice(0, 100) || null, limit: LIST_LIMIT, page: pg });
      const h1 = q ? `Deals matching “${q}”` : hot ? 'Popular deals in India right now' : 'All deals: latest offers in India';
      return {
        status: 200,
        title: pageTitle(`${h1} | ${SITE}`, pg),
        description: pageDesc(await listDescription(hot), pg),
        canonical: `${base}${pageUrl('/deals', pg)}`,
        noindex: Boolean(q) || hot, // the sorted view is a thin duplicate of /deals
        jsonld: [itemList(base, items)],
        body: `<h1>${esc(h1)}</h1>${dealListHtml(items)}${plain ? pagerHtml('/deals', pg, pages) : ''}${linksNav(cats, storeList)}`,
      };
    }

    if (pathname === '/') {
      const items = await repo.latest(LIST_LIMIT);
      return {
        status: 200,
        title: SITE_TITLE,
        description: await homeDescription(),
        canonical: `${base}/`,
        image: `${base}/img/og-image.png`,
        jsonld: [
          {
            '@context': 'https://schema.org',
            '@type': 'WebSite',
            name: 'ShareDeals.in',
            url: `${base}/`,
            potentialAction: { '@type': 'SearchAction', target: { '@type': 'EntryPoint', urlTemplate: `${base}/deals?q={search_term_string}` }, 'query-input': 'required name=search_term_string' },
          },
          { '@context': 'https://schema.org', '@type': 'Organization', name: 'ShareDeals.in', url: `${base}/`, logo: `${base}/icon-512.png` },
          itemList(base, items),
        ],
        body: `<h1>Best deals in India today, vetted by the community</h1>${await popularBlock(storeList)}${dealListHtml(items)}${linksNav(cats, storeList)}`,
      };
    }

    // Static content pages (privacy, terms, feedback…): indexable, rendered by the SPA.
    const info = STATIC_PAGES[pathname];
    return { status: 200, title: info?.title || SITE_TITLE, description: info?.description || SITE_DESC, canonical: `${base}${pathname}`, body: '' };
  }

  /** True when an older deal would get the same page title as this one (the newer one gets " (#id)"). */
  async function titleCollides(d) {
    const mine = dealMetaTitle(d);
    const lead = String(d.title).replace(/\s+/g, ' ').trim().slice(0, 20).replace(/[\\%_]/g, (c) => `\\${c}`);
    const rows = await db.all("SELECT id, title FROM deals WHERE status = 'active' AND merged_into IS NULL AND id < ? AND title LIKE ? ESCAPE '\\'", d.id, `${lead}%`);
    return rows.some((r) => dealMetaTitle(r) === mine);
  }

  async function dealPage(base, id) {
    const d = await repo.getDeal(id);
    const url = `${base}${dealPath(d)}`;
    const image = absImage(base, d);
    const offers = (d.offers || []).filter((o) => o.status === 'active');
    const related = await repo.similar(d.id, 10);
    const storeMatch = d.store ? (await stores()).find((st) => st.name === d.store) : null;
    const moreLinks = [
      d.category ? `<a href="/c/${esc(d.category.slug)}">More ${esc(d.category.name)} deals</a>` : '',
      storeMatch ? `<a href="/store/${esc(storeMatch.slug)}">More ${esc(storeMatch.name)} deals</a>` : '',
    ].filter(Boolean);
    const moreLinksHtml = moreLinks.length ? `<p class="more-links">${moreLinks.join(' · ')}</p>` : '';
    const crumbs = [['Home', '/'], d.category ? [d.category.name, `/c/${d.category.slug}`] : ['All deals', '/deals'], [d.title, dealPath(d)]];
    // Display units, refurbs and open-box stock are not new, so no condition is claimed for them.
    const notNew = /(store display unit|refurb|renewed|open box|pre-?owned|second hand)/i.test(d.title);
    const product = {
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: productName(d.title),
      ...(realImage(base, d) ? { image: [realImage(base, d)] } : {}),
      description: (d.details || productDescription(d)).slice(0, 5000),
      ...(d.category ? { category: d.category.name } : {}),
      ...(d.brand ? { brand: { '@type': 'Brand', name: d.brand } } : {}),
      ...(d.gtin ? { gtin: d.gtin } : {}),
      ...(d.mpn ? { mpn: d.mpn } : {}),
      offers: offers
        .filter((o) => o.price != null)
        .map((o) => ({
          '@type': 'Offer',
          url,
          price: o.price.toFixed(2),
          priceCurrency: 'INR',
          // Omitted on expired deals: a SoldOut offer has no price left to be valid until.
          ...(d.expired ? {} : { priceValidUntil: priceValidUntil() }),
          availability: d.expired ? 'https://schema.org/SoldOut' : 'https://schema.org/InStock',
          ...(notNew ? {} : { itemCondition: 'https://schema.org/NewCondition' }),
          seller: { '@type': 'Organization', name: o.store },
        })),
    };
    const offerRows = offers
      // Store links are members-only; crawlers and signed-out visitors see store and price only.
      .map((o) => `<li>${esc(o.store)}: ${esc(priceText(o))}${o.fullPrice > o.price ? ` (MRP ${esc(inr(o.fullPrice))})` : ''}${o.buyUrl ? `, <a href="${esc(o.buyUrl)}" rel="nofollow noopener sponsored">view on ${esc(o.store)}</a>` : ''}</li>`)
      .join('');
    return {
      status: 200,
      title: dealMetaTitle(d, { disambiguate: await titleCollides(d) }),
      description: dealMetaDescription(d),
      ogTitle: d.title,
      canonical: url,
      ogType: 'product',
      image,
      extraMeta: [
        ['product:price:amount', d.price?.toFixed(2)],
        ['product:price:currency', 'INR'],
      ],
      jsonld: [...(product.offers.length ? [product] : []), breadcrumbs(base, crumbs)],
      preloadImage: d.imageUrl ? { href: sizedImage(d.imageUrl, 600), srcset: sizedImage(d.imageUrl, 600) !== d.imageUrl ? `${sizedImage(d.imageUrl, 600)} 1x, ${sizedImage(d.imageUrl, 1200)} 2x` : null } : null,
      body: `<article><nav class="breadcrumbs" aria-label="Breadcrumb"><ol>${crumbs.map(([n, p], i) => (i === crumbs.length - 1 ? `<li aria-current="page">${esc(n)}</li>` : `<li><a href="${esc(p)}">${esc(n)}</a></li>`)).join('')}</ol></nav>
        <h1>${esc(d.title)}</h1>
        <p>${esc(dealDescription(d))}</p>
        ${d.details ? `<p>${esc(d.details)}</p>` : ''}
        ${offerRows ? `<h2>Where to buy</h2><ul>${offerRows}</ul>` : ''}
        <p>Posted by @${esc(d.poster.handle || 'deleted user')} · ${d.commentCount} comments</p></article>
        ${related.length ? `<h2>Similar deals</h2>${dealListHtml(related)}` : ''}
        ${moreLinksHtml}`,
    };
  }

  /** Fill index.html's head and <main> from page(). */
  function render(indexHtml, base, p) {
    const title = p.title || SITE_TITLE;
    const desc = p.description || SITE_DESC;
    const og = [
      ['og:type', p.ogType || 'website'], ['og:site_name', SITE], ['og:title', p.ogTitle || title], ['og:description', desc],
      ...(p.canonical ? [['og:url', p.canonical]] : []), ['og:image', p.image || `${base}/img/og-image.png`], ['og:locale', 'en_IN'],
      ...(p.extraMeta || []),
    ];
    const head = [
      ...og.filter(([, c]) => c != null).map(([k, c]) => `<meta property="${k}" content="${esc(c)}">`),
      '<meta name="twitter:card" content="summary_large_image">',
      p.noindex ? '<meta name="robots" content="noindex, follow">' : '<meta name="robots" content="index, follow, max-image-preview:large">',
      ...(p.canonical ? [`<link rel="canonical" href="${esc(p.canonical)}">`, `<meta property="al:web:url" content="${esc(p.canonical)}">`] : []),
      ...(p.jsonld || []).map(ld),
      // The app shows this image as the page's largest element; start fetching it with the HTML.
      ...(p.preloadImage
        ? [`<link rel="preload" as="image" href="${esc(p.preloadImage.href)}"${p.preloadImage.srcset ? ` imagesrcset="${esc(p.preloadImage.srcset)}"` : ''} fetchpriority="high">`]
        : []),
    ].join('\n    ');
    return indexHtml
      .replace(/<title>[^<]*<\/title>/, `<title>${esc(title)}</title>`)
      .replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${esc(desc)}">`)
      .replace('<!--OG-->', head)
      .replace('<main id="app" class="container" tabindex="-1"></main>', `<main id="app" class="container" tabindex="-1">${p.body ? `<div class="ssr">${p.body}</div>` : ''}</main>`);
  }

  // AI training crawlers and known scrapers are not welcome (user decision, Dec 5, 2026).
  // Googlebot and Bingbot fall through to the `*` group and stay allowed.
  const AI_SCRAPER_BOTS = [
    'GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-Web', 'anthropic-ai',
    'CCBot', 'Bytespider', 'Amazonbot', 'Meta-ExternalAgent', 'Meta-ExternalFetcher',
    'Applebot-Extended', 'PerplexityBot', 'Perplexity-User', 'Google-Extended', 'cohere-ai',
    'cohere-training-data-crawler', 'Diffbot', 'Omgilibot', 'Omgili', 'ImagesiftBot',
    'TimpiBot', 'YouBot', 'Timpibot', 'PetalBot', 'VelenPublicWebCrawler',
  ];

  function robots(base) {
    return [
      ...AI_SCRAPER_BOTS.flatMap((bot) => [`User-agent: ${bot}`, 'Disallow: /', '']),
      'User-agent: *',
      'Allow: /',
      'Disallow: /api/',
      'Disallow: /r/',
      'Disallow: /admin',
      'Disallow: /account',
      'Disallow: /submit',
      'Disallow: /saved',
      'Disallow: /alerts',
      'Disallow: /login',
      'Disallow: /register',
      'Disallow: /forgot-password',
      'Disallow: /reset-password',
      'Disallow: /auth/',
      'Disallow: /deals/*/edit',
      'Disallow: /deals?q=',
      '',
      `Sitemap: ${base}/sitemap.xml`,
      '',
    ].join('\n');
  }

  async function sitemap(base) {
    const iso = (ms) => new Date(Number(ms)).toISOString();
    const deals = await db.all(
      "SELECT id, title, COALESCE(updated_at, created_at) AS t FROM deals WHERE status = 'active' AND merged_into IS NULL AND expired_at IS NULL ORDER BY created_at DESC LIMIT 45000",
    );
    const newest = deals[0] ? iso(deals[0].t) : new Date().toISOString();
    const urls = [
      [`${base}/`, newest, 'hourly', '1.0'],
      [`${base}/deals`, newest, 'hourly', '0.9'],
      ...(await categories()).map((c) => [`${base}/c/${c.slug}`, newest, 'daily', '0.8']),
      ...(await stores()).map((s) => [`${base}/store/${s.slug}`, newest, 'daily', '0.8']),
      ...deals.map((d) => [`${base}${dealPath(d)}`, iso(d.t), 'weekly', '0.6']),
    ];
    return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls
      .map(([loc, lastmod, freq, pri]) => `<url><loc>${esc(loc)}</loc><lastmod>${lastmod}</lastmod><changefreq>${freq}</changefreq><priority>${pri}</priority></url>`)
      .join('\n')}\n</urlset>\n`;
  }

  return { page, render, robots, sitemap, stores, storeBySlug, pageInfo };
}
