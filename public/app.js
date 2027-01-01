import { dealMetaDescription, dealMetaTitle, sizedImage } from '/meta.js';

// ShareDeals web client — vanilla JS SPA (history routing, no build step).

// ============================================================ utilities

class Raw {
  constructor(s) {
    this.s = s;
  }
  toString() {
    return this.s;
  }
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const renderVal = (v) => (v == null || v === false ? '' : v instanceof Raw ? v.s : Array.isArray(v) ? v.map(renderVal).join('') : esc(v));
/** Auto-escaping template tag. Nest html`` results freely; plain values are always escaped. */
const html = (strings, ...vals) => new Raw(strings.reduce((out, s, i) => out + s + (i < vals.length ? renderVal(vals[i]) : ''), ''));

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const app = $('#app');

const state = { user: null, categories: [] };
let routeSeq = 0;
// True until the first route render finishes: on a full page load the server has already drawn this
// page (content, title, meta), so a failed data fetch must not paint over it.
let firstRender = true;
let pageCleanup = null;

// API answers the server embedded in the first page load (see bootData in src/app.js). Each is
// used once, for the first render; after that the app fetches as normal.
const bootData = (() => {
  try {
    return JSON.parse(document.getElementById('boot-data')?.textContent || '{}');
  } catch {
    return {};
  }
})();

async function api(path, { method = 'GET', body } = {}) {
  if (method === 'GET' && path in bootData) {
    const data = bootData[path];
    delete bootData[path];
    return data;
  }
  const opts = { method, headers: {}, credentials: 'same-origin' };
  if (method !== 'GET') {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body ?? {});
  }
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

// India-only site: rupees with Indian digit grouping (₹1,29,999).
const money = (n) =>
  n == null ? '' : n === 0 ? 'FREE' : `₹${n.toLocaleString('en-IN', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
const parseMoney = (s) => Number(String(s).replace(/^\s*(?:₹|rs\.?|inr)/i, '').replace(/[₹,\s]/g, ''));

function timeAgo(ts) {
  const s = Math.max(1, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(ts).toLocaleDateString('en-IN');
}
const fullDate = (ts) => new Date(ts).toLocaleString('en-IN');
// Deal URLs carry the title (/deals/69/amazon-echo-dot-5th-gen); same rule as dealSlug() in src/seo.js.
function dealPath(d) {
  const s = String(d.title || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const slug = s.length > 80 ? s.slice(0, 80).replace(/-[^-]*$/, '') : s;
  return slug ? `/deals/${d.id}/${slug}` : `/deals/${d.id}`;
}

/** <img> attributes for a product photo shown about `cssWidth` pixels wide (1x and 2x screens). */
function productImg(url, cssWidth, fallbackLabel, { priority = false } = {}) {
  // The page's main image (the LCP element) loads first; everything else waits until it's near the screen.
  const load = priority ? html`fetchpriority="high"` : html`loading="lazy"`;
  if (!url) return html`src="${placeholder(fallbackLabel)}" ${load}`;
  const one = sizedImage(url, cssWidth);
  if (one === url) return html`src="${url}" ${load}`;
  return html`src="${one}" srcset="${one} 1x, ${sizedImage(url, cssWidth * 2)} 2x" data-orig="${url}" ${load}`;
}

const placeholder = (t) => `/img/placeholder.svg?t=${encodeURIComponent(t || 'Deal')}`;
const isMod = () => state.user && ['moderator', 'admin'].includes(state.user.role);
const isAdmin = () => state.user?.role === 'admin';

function toast(message, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), 3200);
}

// ------------------------------------------------------------ browser extension hand-off
// The extension opens /submit?url=…&via=extension and posts a snapshot of the product page
// (as the user sees it) into this window. Kept at module level so it survives the sign-in
// detour that /submit may take first.

let extensionSnapshot = null;
const snapshotWaiters = [];
window.addEventListener('message', (e) => {
  if (e.source !== window || e.origin !== location.origin || e.data?.type !== 'sharedeals:snapshot') return;
  extensionSnapshot = { url: String(e.data.url || ''), html: String(e.data.html || '') };
  for (const done of snapshotWaiters.splice(0)) done();
});
/** The snapshot for `url`, waiting briefly for it to arrive; null if there isn't one. */
async function snapshotFor(url, waitMs = 4000) {
  if (!extensionSnapshot) await new Promise((done) => (snapshotWaiters.push(done), setTimeout(done, waitMs)));
  return extensionSnapshot && extensionSnapshot.url === url ? extensionSnapshot.html : null;
}

function goLogin() {
  navigate(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
}

// Broken/blocked product images fall back to a generated placeholder (CSP forbids inline onerror).
document.addEventListener(
  'error',
  (e) => {
    const img = e.target;
    // A resized copy the store's CDN won't serve: try the original before the placeholder.
    if (img.tagName === 'IMG' && img.dataset.orig && !img.dataset.triedOrig) {
      img.dataset.triedOrig = '1';
      img.removeAttribute('srcset');
      img.src = img.dataset.orig;
      return;
    }
    if (img.tagName === 'IMG' && !img.dataset.fallback) {
      img.dataset.fallback = '1';
      img.src = placeholder(img.dataset.label);
    }
  },
  true,
);

// ============================================================ modal helpers

const modal = $('#modal');

function openModal(content, onSubmit) {
  modal.innerHTML = String(content);
  const form = $('form', modal);
  if (!form) {
    toast('Could not open that dialog', 'error');
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      // close() throws on a dialog that was never opened modally in some browsers; the attribute
      // fallback below opens it without the modal API, so take the attribute off either way.
      try {
        modal.close();
      } catch {
        modal.removeAttribute('open');
      }
      resolve(v);
    };
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const errBox = $('.form-error', form);
      try {
        const v = await onSubmit(new FormData(form));
        done(v ?? true);
      } catch (err) {
        if (errBox) {
          errBox.hidden = false;
          errBox.textContent = err.message;
        }
      }
    });
    $$('[data-close]', modal).forEach((b) => b.addEventListener('click', () => done(null)));
    modal.addEventListener('close', () => done(null), { once: true });
    // showModal throws in a browser without <dialog> support, in an embedded WebView, or when a dialog
    // is already open. That used to reject this promise and nothing caught it: the button did nothing,
    // with no dialog and no message (deals ops, 27 Dec, three tries on one comment). Fall back to
    // opening the dialog without the modal API so the action still works.
    try {
      modal.showModal();
    } catch {
      modal.setAttribute('open', '');
    }
    $('textarea, input:not([type=radio]), input[type=radio]', form)?.focus();
  });
}

/** Ask for a moderation reason. Resolves to the reason string or null if cancelled. */
function askReason({ title, label = 'Reason', confirm = 'Confirm', danger = false, required = true, placeholderText = '' }) {
  return openModal(
    html`<form>
      <h2>${title}</h2>
      <div class="form-error" hidden></div>
      <div class="field"><label for="m-reason">${label}${required ? '' : ' (optional)'}</label>
        <textarea id="m-reason" name="reason" maxlength="300" placeholder="${placeholderText}" ${required ? 'required' : ''}></textarea></div>
      <div class="modal-actions">
        <button type="button" class="btn" data-close>Cancel</button>
        <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}">${confirm}</button>
      </div>
    </form>`,
    (fd) => String(fd.get('reason') || '').trim() || '',
  ).then((v) => (v === null ? null : v === true ? '' : v));
}

/** Ask why on a downvote. Resolves to 'expired', 'price_high', or null if cancelled. */
function askDownvoteReason() {
  const picked = openModal(
    html`<form>
      <h2>Why are you downvoting?</h2>
      <input type="hidden" name="reason">
      <div class="reason-choices">
        <button class="btn btn-lg" data-reason="expired">Deal expired</button>
        <button class="btn btn-lg" data-reason="price_high">Price is high</button>
      </div>
      <div class="modal-actions"><button type="button" class="btn" data-close>Cancel</button></div>
    </form>`,
    (fd) => fd.get('reason'),
  );
  for (const b of $$('[data-reason]', modal)) b.addEventListener('click', () => { $('[name=reason]', modal).value = b.dataset.reason; });
  return picked;
}

const REPORT_REASONS = [
  ['spam', 'Spam or self-promotion'],
  ['expired', 'Deal expired / out of stock'],
  ['wrong_price', 'Wrong price or misleading'],
  ['duplicate', 'Duplicate of another deal'],
  ['offensive', 'Offensive or abusive'],
  ['other', 'Something else'],
];

function reportModal(type, id) {
  const reasons = type === 'comment' ? REPORT_REASONS.filter(([k]) => ['spam', 'offensive', 'other'].includes(k)) : REPORT_REASONS;
  return openModal(
    html`<form>
      <h2>Report ${type === 'deal' ? 'this deal' : type === 'offer' ? 'this store link' : 'this comment'}</h2>
      <div class="form-error" hidden></div>
      <div class="radio-list">
        ${reasons.map(([k, label], i) => html`<label><input type="radio" name="reason" value="${k}" ${i === 0 ? 'checked' : ''}> ${label}</label>`)}
      </div>
      <div class="field"><label for="m-note">Details (optional)</label><input id="m-note" name="note" maxlength="300"></div>
      <div class="modal-actions">
        <button type="button" class="btn" data-close>Cancel</button>
        <button class="btn btn-primary">Send report</button>
      </div>
    </form>`,
    async (fd) => {
      await api(`/api/${type === 'deal' ? 'deals' : type === 'offer' ? 'offers' : 'comments'}/${id}/report`, { method: 'POST', body: { reason: fd.get('reason'), note: fd.get('note') } });
      toast('Thanks — a moderator will take a look.');
    },
  );
}

// ============================================================ shared components

/** "Where to buy": every live store link on a deal, cheapest first (the API sends them in that order). */
function storeList(d, removed) {
  const live = (d.offers || []).filter((o) => o.status === 'active');
  if (live.length < 2) return '';
  return html`<section class="store-list" aria-labelledby="where-to-buy">
    <h2 id="where-to-buy">Where to buy <span class="muted">(${live.length} stores)</span></h2>
    <ul>${live.map(
      (o, i) => html`<li class="store-row">
        <div class="grow">
          <div class="store-name">${o.store}${i === 0 ? html` <span class="badge match-high">Lowest price</span>` : ''}</div>
          <div class="prices">
            <span class="price">${money(o.price)}</span>
            ${o.fullPrice > o.price ? html`<span class="was">${money(o.fullPrice)}</span>` : ''}
            ${o.discountPct ? html`<span class="small muted">${o.discountPct}% off</span>` : ''}
          </div>
          ${o.note ? html`<div class="small">${o.note}</div>` : ''}
          <div class="small muted">Added by @${o.poster.handle}
            ${state.user && !removed && state.user.id !== o.poster.id ? html` · <button class="linkish" data-action="report" data-type="offer" data-id="${o.id}">Report price</button>` : ''}</div>
        </div>
        ${o.buyUrl
          ? html`<a class="btn ${i === 0 ? 'btn-primary' : ''}" href="/r/${d.id}/${o.id}" target="_blank" rel="noopener noreferrer" data-track="get_deal" data-deal-id="${d.id}" data-store="${o.store}">Get deal ↗</a>`
          : html`<a class="btn ${i === 0 ? 'btn-primary' : ''}" href="/login?next=${encodeURIComponent(location.pathname)}" data-nav>Sign in ↗</a>`}
      </li>`,
    )}</ul>
    ${d.linksGated ? html`<p class="small muted">Store links are for members: sign in to open them. Prices are always visible.</p>` : ''}
  </section>`;
}

function priceBlock(d, { mrpLabel = false } = {}) {
  return html`<div class="prices">
    <span class="price">${money(d.price)}</span>
    ${d.fullPrice > d.price ? html`${mrpLabel ? html`<span class="muted small">MRP</span>` : ''}<span class="was">${money(d.fullPrice)}</span>` : ''}
  </div>`;
}

// Thumbs icons (Lucide, ISC licence); drawn in currentColor so the voted state can recolour them.
const ICON_UP = html`<svg class="ico-thumb" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/></svg>`;
const ICON_DOWN = html`<svg class="ico-thumb" viewBox="0 0 24 24" aria-hidden="true"><path d="M17 14V2"/><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"/></svg>`;

// Outline icons for the bottom bar and alerts (Lucide, ISC licence), drawn in currentColor.
const icon = (paths) => html`<svg class="ico-line" viewBox="0 0 24 24" aria-hidden="true">${html([paths])}</svg>`;
const ICONS = {
  home: icon('<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'),
  bell: icon('<path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/>'),
  plus: icon('<path d="M5 12h14"/><path d="M12 5v14"/>'),
  heart: icon('<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>'),
  sun: icon('<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>'),
  moon: icon('<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>'),
  close: icon('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'),
  flame: icon('<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/>'),
  user: icon('<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>'),
};

function voteWidget(d, { large = false } = {}) {
  const mine = d.myVote || 0;
  const own = state.user && d.poster && state.user.id === d.poster.id;
  const dis = own ? html`disabled title="You can't vote on your own deal"` : '';
  return html`<div class="vote ${large ? 'lg' : ''}" data-vote-for="${d.id}" data-my="${mine}">
    <button class="vote-btn up ${mine === 1 ? 'on' : ''}" data-action="vote" data-id="${d.id}" data-value="1" aria-label="Upvote" aria-pressed="${mine === 1}" ${dis}>${ICON_UP}</button>
    <span class="vote-score" aria-label="Net score">${d.score}</span>
    <button class="vote-btn down ${mine === -1 ? 'on' : ''}" data-action="vote" data-id="${d.id}" data-value="-1" aria-label="Downvote" aria-pressed="${mine === -1}" ${dis}>${ICON_DOWN}</button>
  </div>`;
}

function dealCard(d, { hot = false, extra = '', priority = false } = {}) {
  const removed = d.status !== 'active';
  const expired = d.expired && !removed;
  return html`<article class="card ${removed ? 'is-removed' : ''} ${expired ? 'is-expired' : ''}">
    ${removed ? '' : html`<a class="card-link" href="${dealPath(d)}" aria-label="${d.title}"></a>`}
    <div class="card-media">
      <img ${productImg(d.imageUrl, 300, d.store, { priority })} data-label="${d.store}" alt="">
      ${d.discountPct ? html`<span class="pill-off">−${d.discountPct}%</span>` : ''}
      ${hot && d.score >= 20 ? html`<span class="pill-hot">${ICONS.flame}Popular</span>` : ''}
      ${removed ? html`<span class="removed-tag">No longer available</span>` : ''}
      ${expired ? html`<span class="removed-tag expired-tag">Expired</span>` : ''}
    </div>
    <div class="card-body">
      <div class="card-store">${d.store}</div>
      <h3 class="card-title">${d.title}</h3>
      ${priceBlock(d)}
      <div class="card-foot">
        ${removed ? '' : voteWidget(d)}
        <span title="Comments">💬 ${d.commentCount}</span>
      </div>
      ${extra}
    </div>
  </article>`;
}

const skeletonCards = (n) => html`${Array.from({ length: n }, () => html`<div class="skeleton" style="aspect-ratio:3/4"></div>`)}`;

function emptyState(title, body, action = '') {
  return html`<div class="empty"><h2>${title}</h2><p>${body}</p>${action}</div>`;
}

function updateVoteWidgets(id, myVote, score) {
  for (const w of $$(`.vote[data-vote-for="${id}"]`)) {
    w.dataset.my = myVote;
    $('.vote-score', w).textContent = score;
    const up = $('.up', w);
    const down = $('.down', w);
    up.classList.toggle('on', myVote === 1);
    down.classList.toggle('on', myVote === -1);
    up.setAttribute('aria-pressed', myVote === 1);
    down.setAttribute('aria-pressed', myVote === -1);
  }
}

function updateExpiredTags(id, expired) {
  for (const w of $$(`.vote[data-vote-for="${id}"]`)) {
    const card = w.closest('.card');
    if (!card) continue;
    card.classList.toggle('is-expired', expired);
    $('.expired-tag', card)?.remove();
    if (expired) $('.card-media', card).insertAdjacentHTML('beforeend', '<span class="removed-tag expired-tag">Expired</span>');
  }
}

// ============================================================ global actions (event delegation)

const actions = {
  toggleTheme: () => setTheme(isDark() ? 'light' : 'dark'),
  setTheme: (el) => setTheme(el.dataset.value),
  async vote(btn) {
    if (!state.user) return goLogin();
    const id = Number(btn.dataset.id);
    const widget = btn.closest('.vote');
    const clicked = Number(btn.dataset.value);
    const value = Number(widget.dataset.my) === clicked ? 0 : clicked; // same vote again clears it (§11)
    const reason = value === -1 ? await askDownvoteReason() : null;
    if (value === -1 && !reason) return;
    try {
      const r = await api(`/api/deals/${id}/vote`, { method: 'POST', body: { value, reason } });
      updateVoteWidgets(id, r.myVote, r.score);
      updateExpiredTags(id, r.expired);
      track('vote', { deal_id: id, value: value === 1 ? 'up' : value === -1 ? 'down' : 'clear', reason: reason || undefined });
      if (reason === 'expired') toast(r.expired ? 'This deal is now marked as expired. Thanks!' : 'Thanks! A moderator will check this deal.');
      if (widget.closest('.detail')) renderRoute(); // the banner and buttons depend on the vote
    } catch (err) {
      if (err.status === 401) return goLogin();
      toast(err.message, 'error');
    }
  },
  async setExpired(btn) {
    try {
      await api(`/api/deals/${btn.dataset.id}/expired`, { method: 'POST', body: { expired: btn.dataset.value === '1' } });
      renderRoute();
    } catch (err) {
      toast(err.message, 'error');
    }
  },
  async bookmark(btn) {
    if (!state.user) return goLogin();
    const id = btn.dataset.id;
    const on = btn.classList.contains('on');
    try {
      await api(`/api/deals/${id}/bookmark`, { method: on ? 'DELETE' : 'PUT' });
      btn.classList.toggle('on', !on);
      btn.setAttribute('aria-pressed', !on);
      btn.querySelector('.lbl').textContent = on ? 'Save' : 'Saved';
      toast(on ? 'Removed from your wishlist' : 'Saved to your wishlist');
      if (!on) track('add_to_wishlist', { items: [{ item_id: String(id) }] });
    } catch (err) {
      toast(err.message, 'error');
    }
  },
  async unbookmark(btn) {
    try {
      await api(`/api/deals/${btn.dataset.id}/bookmark`, { method: 'DELETE' });
      btn.closest('.card')?.remove();
      toast('Removed from your wishlist');
    } catch (err) {
      toast(err.message, 'error');
    }
  },
  async share(btn) {
    const url = `${location.origin}${dealPath({ id: btn.dataset.id, title: btn.dataset.title })}`;
    const title = btn.dataset.title;
    if (native) {
      try {
        await nativeCall('Share', 'share', { title, url, dialogTitle: 'Share this deal' });
        track('share', { method: 'android_share', content_type: 'deal', item_id: btn.dataset.id });
      } catch {
        /* dismissed */
      }
      return;
    }
    if (navigator.share) {
      try {
        await navigator.share({ title, url });
        track('share', { method: 'native', content_type: 'deal', item_id: btn.dataset.id });
        return;
      } catch (err) {
        if (err.name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      toast('Link copied to clipboard');
      track('share', { method: 'copy_link', content_type: 'deal', item_id: btn.dataset.id });
    } catch {
      openModal(
        html`<form><h2>Share this deal</h2><div class="field"><input class="input" value="${url}" readonly></div>
          <div class="modal-actions"><button class="btn btn-primary">Done</button></div></form>`,
        () => true,
      );
      $('input', modal).select();
    }
  },
  report(btn) {
    if (!state.user) return goLogin();
    reportModal(btn.dataset.type, btn.dataset.id);
  },
  async block(btn) {
    if (!state.user) return goLogin();
    const { userId, handle } = btn.dataset;
    const ok = await openModal(
      html`<form>
        <h2>Block @${handle}?</h2>
        <p class="muted">You won't see their deals or comments, and you won't get alerts about deals they post. They aren't told. You can unblock them from Your account.</p>
        <div class="modal-actions">
          <button type="button" class="btn" data-close>Cancel</button>
          <button class="btn btn-danger">Block</button>
        </div>
      </form>`,
      () => true,
    );
    if (!ok) return;
    try {
      await api('/api/blocks', { method: 'POST', body: { userId: Number(userId) } });
      track('block_user');
      toast(`Blocked @${handle}`);
      renderRoute();
    } catch (err) {
      toast(err.message, 'error');
    }
  },
  async unblock(btn) {
    try {
      await api(`/api/blocks/${btn.dataset.userId}`, { method: 'DELETE' });
      track('unblock_user');
      toast(`Unblocked @${btn.dataset.handle}`);
      renderRoute();
    } catch (err) {
      toast(err.message, 'error');
    }
  },
  async logout() {
    const ok = await openModal(
      html`<form>
        <h2>Sign out?</h2>
        <p class="muted">Are you sure you want to sign out?</p>
        <div class="modal-actions">
          <button type="button" class="btn" data-close>Cancel</button>
          <button class="btn btn-primary">Sign out</button>
        </div>
      </form>`,
      () => true,
    );
    if (!ok) return;
    // This device stops getting the old account's deal alerts.
    if (pushToken) await api('/api/push/token', { method: 'DELETE', body: { token: pushToken } }).catch(() => {});
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    state.user = null;
    renderChrome();
    navigate('/');
    toast('Signed out');
  },
};

document.addEventListener('click', (e) => {
  // Sign-in and sign-up entry points. The login and register pages are excluded from analytics, so
  // sign_in_click is the only thing that reaches GA4 from them (AUTH_EVENTS in analytics.js). No
  // personal values here: a method and an intent, never an email, a name or a user id.
  const authEntry = e.target.closest('[data-auth-method]');
  if (authEntry) track('sign_in_click', { method: authEntry.dataset.authMethod, intent: authEntry.dataset.authIntent || 'sign_in' });
  // Admin: run one SEO monitor job now (POST /api/admin/monitor/run).
  const monitorBtn = e.target.closest('[data-monitor-job]');
  if (monitorBtn) {
    e.preventDefault();
    startMonitorJob(monitorBtn.dataset.monitorJob, monitorBtn);
  }
  const tracked = e.target.closest('a[data-track="get_deal"]');
  if (tracked) track('get_deal', { deal_id: tracked.dataset.dealId, store: tracked.dataset.store, link_url: tracked.href });
  if (native) {
    const social = e.target.closest('a[data-provider]');
    if (social) {
      e.preventDefault();
      appSignIn(social.dataset.provider, new URL(social.href).searchParams.get('next') || '/');
      return;
    }
    // Store links: hand to Android, which opens the Flipkart/Amazon app if installed, else the browser.
    const out = e.target.closest('a[target="_blank"]');
    if (out && out.origin !== location.origin) {
      e.preventDefault();
      location.href = out.href;
      return;
    }
  }
  const actionEl = e.target.closest('[data-action]');
  if (actionEl && actions[actionEl.dataset.action]) {
    e.preventDefault();
    actions[actionEl.dataset.action](actionEl, e);
    return;
  }
  const a = e.target.closest('a[href]');
  if (!a || a.target || a.hasAttribute('download') || a.hasAttribute('data-reload') || a.origin !== location.origin) return;
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  navigate(a.pathname + a.search + a.hash);
});

// ============================================================ chrome (header + tab bar)

function renderChrome() {
  const u = state.user;
  const q = new URLSearchParams(location.search).get('q') || '';
  $('#topbar').innerHTML = String(html`<div class="topbar-inner">
    <a class="logo" href="/" aria-label="ShareDeals.in home"><picture class="logo-full"><source srcset="/img/logo-dark.webp" media="${darkMedia()}" type="image/webp"><source srcset="/img/logo-dark.png" media="${darkMedia()}"><source srcset="/img/logo.webp" type="image/webp"><img src="/img/logo.png" alt="ShareDeals.in" width="166" height="44"></picture><picture class="logo-mark"><source srcset="/img/mark-dark.webp" media="${darkMedia()}" type="image/webp"><source srcset="/img/mark-dark.png" media="${darkMedia()}"><source srcset="/img/mark.webp" type="image/webp"><img src="/img/mark.png" alt="ShareDeals.in" width="80" height="44"></picture></a>
    <form class="search" id="search-form" role="search">
      <input type="search" name="q" placeholder="Search deals or stores" aria-label="Search deals" value="${q}">
    </form>
    <nav class="nav">
      <a href="/deals?sort=hot" class="hide-sm" data-nav="/deals" data-sort="hot">Popular</a>
      <a href="/deals" class="hide-sm" data-nav="/deals" data-sort="new">All deals</a>
      ${u ? html`<a href="/saved" class="hide-sm" data-nav="/saved">Saved</a><a href="/alerts" class="hide-sm" data-nav="/alerts">Alerts</a>` : ''}
      ${isMod() ? html`<a href="/admin" class="hide-sm" data-nav="/admin">Admin</a>` : ''}
      <a href="/submit" class="btn btn-primary btn-sm hide-sm">+ Post a deal</a>
      <button class="linkish theme-btn" data-action="toggleTheme" aria-label="Switch theme"><span class="ico-moon">${ICONS.moon}</span><span class="ico-sun">${ICONS.sun}</span></button>
      ${
        u
          ? html`<span class="user-chip"><a href="/account" class="avatar" title="Your account (@${u.handle})" aria-label="Your account">${u.handle[0]}</a>
              <button class="linkish hide-sm" data-action="logout">Sign out</button></span>`
          : html`<a href="/register" data-nav="/register" data-auth-method="header" data-auth-intent="sign_up">Join free</a><a href="/login" data-nav="/login" data-auth-method="header" data-auth-intent="sign_in">Sign in</a>`
      }
    </nav>
  </div>`);
  $('#tabbar').innerHTML = String(html`
    <a href="/" data-nav="/"><span class="ico">${ICONS.home}</span>Home</a>
    <a href="/alerts" data-nav="/alerts"><span class="ico">${ICONS.bell}</span>Alerts</a>
    <a href="/submit" class="post" data-nav="/submit"><span class="ico">${ICONS.plus}</span>Post</a>
    <a href="/saved" data-nav="/saved"><span class="ico">${ICONS.heart}</span>Saved</a>
    ${u ? html`<a href="/account" data-nav="/account"><span class="ico">${ICONS.user}</span>Account</a>` : html`<a href="/login" data-nav="/login"><span class="ico">${ICONS.user}</span>Sign in</a>`}
  `);
  $('#search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const val = new FormData(e.target).get('q').trim();
    if (val) track('search', { search_term: val });
    navigate(val ? `/deals?q=${encodeURIComponent(val)}` : '/deals');
  });
  markActiveNav();
  applyTheme();
}

function markActiveNav() {
  const p = location.pathname;
  const sort = new URLSearchParams(location.search).get('sort') === 'hot' ? 'hot' : 'new';
  for (const a of $$('[data-nav]')) {
    const target = a.dataset.nav;
    const pathMatch = target === '/' ? p === '/' : target === '/deals' ? p === '/deals' : p.startsWith(target);
    a.classList.toggle('active', pathMatch && (!a.dataset.sort || a.dataset.sort === sort));
  }
}

// ============================================================ router

const ROUTES = [
  [/^\/$/, homePage],
  [/^\/deals$/, listingsPage],
  [/^\/c\/([a-z0-9-]+)$/, (ctx) => listingsPage({ ...ctx, categorySlug: ctx.params[0] })],
  [/^\/store\/([a-z0-9-]+)$/, (ctx) => listingsPage({ ...ctx, storeSlug: ctx.params[0] })],
  [/^\/deals\/(\d+)(?:\/(?!edit$)[a-z0-9-]+)?$/, detailPage],
  [/^\/deals\/(\d+)\/edit$/, editPage],
  [/^\/submit$/, submitPage],
  [/^\/saved$/, savedPage],
  [/^\/alerts$/, alertsPage],
  [/^\/login$/, loginPage],
  [/^\/register$/, registerPage],
  [/^\/forgot-password$/, forgotPasswordPage],
  [/^\/reset-password$/, resetPasswordPage],
  [/^\/account$/, accountPage],
  [/^\/account\/delete$/, deleteAccountPage],
  [/^\/privacy$/, privacyPage],
  [/^\/terms$/, termsPage],
  [/^\/delete-account$/, deleteAccountInfoPage],
  [/^\/feedback$/, feedbackPage],
  [/^\/admin(?:\/(\w+))?$/, adminPage],
];

// ------------------------------------------------------------ Android app (Capacitor shell in mobile/)
// The app loads this site in a WebView and injects window.Capacitor. Native plugins are called
// through its bridge directly (no Capacitor JS bundled here). Outside the app, `native` is null.

const native = window.Capacitor?.isNativePlatform?.() ? window.Capacitor : null;
const nativeCall = (plugin, method, options = {}) => native.nativePromise(plugin, method, options);
const nativeListen = (plugin, eventName, cb) => native.nativeCallback(plugin, 'addListener', { eventName }, cb);
const APP_SCHEME = 'in.sharedeals.app';
const CONTACT_EMAIL = 'info@sharedeals.in';

// ------------------------------------------------------------ colour theme
// 'system' follows the device; 'light' / 'dark' are the user's choice, saved in this browser (or the
// app's WebView) and applied before paint by /theme.js. In the Android app the native AppTheme
// plugin (mobile/android/.../ThemePlugin.java) is told too, so the status bar, splash screen and
// offline page match. Google Analytics: theme_change.

const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
function getTheme() {
  try {
    const t = localStorage.getItem('theme');
    return t === 'light' || t === 'dark' ? t : 'system';
  } catch {
    return 'system';
  }
}
const isDark = () => (getTheme() === 'system' ? systemDark.matches : getTheme() === 'dark');
/** media for the dark logo <source>s: the device query when following it, else always / never. */
const darkMedia = () => ({ system: '(prefers-color-scheme: dark)', dark: 'all', light: 'not all' })[getTheme()];

function applyTheme() {
  const t = getTheme();
  const root = document.documentElement;
  if (t === 'system') delete root.dataset.theme;
  else root.dataset.theme = t;
  root.classList.toggle('is-dark', isDark());
  for (const s of $$('.logo source[media]')) s.media = darkMedia();
  for (const b of $$('[data-action="setTheme"]')) b.setAttribute('aria-pressed', String(b.dataset.value === t));
  const btn = $('.theme-btn');
  if (btn) {
    const label = isDark() ? 'Switch to light mode' : 'Switch to dark mode';
    btn.setAttribute('aria-label', label);
    btn.title = label;
  }
  if (native?.isPluginAvailable?.('AppTheme')) nativeCall('AppTheme', 'set', { mode: t }).catch(() => {});
}

function setTheme(t) {
  try {
    if (t === 'system') localStorage.removeItem('theme');
    else localStorage.setItem('theme', t);
  } catch {
    /* storage blocked: applies for this visit only */
    if (t !== 'system') document.documentElement.dataset.theme = t;
  }
  applyTheme();
  track('theme_change', { theme: t });
}
systemDark.addEventListener?.('change', applyTheme);

// ------------------------------------------------------------ "Get the app" banner (Android web only)
// Shown to Android browser visitors, never inside the app itself. Hidden when Chrome reports the app
// is installed (getInstalledRelatedApps: manifest.webmanifest related_applications + the app's
// asset_statements) and for 14 days after it's closed. The button is an Android intent link: it
// opens the app at this page if it's installed after all, and goes to the Play Store if not.
// Google Analytics: app_banner_view, app_banner_click, app_banner_dismiss.

const PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=in.sharedeals.app';
const APP_BANNER_KEY = 'appBannerDismissedAt';
const APP_BANNER_SNOOZE_MS = 14 * 24 * 60 * 60 * 1000;

/** Opens the app at the current deal (its App Links cover /deals…), else the Play Store. */
function appIntentUrl(loc = location) {
  const p = loc.pathname.startsWith('/deals') ? loc.pathname + loc.search : '/deals';
  const fallback = `${PLAY_STORE_URL}&referrer=${encodeURIComponent('utm_source=sharedeals.in&utm_medium=web_banner')}`;
  return `intent://www.sharedeals.in${p}#Intent;scheme=https;package=in.sharedeals.app;S.browser_fallback_url=${encodeURIComponent(fallback)};end`;
}

function appBannerSnoozed() {
  try {
    return Date.now() - Number(localStorage.getItem(APP_BANNER_KEY) || 0) < APP_BANNER_SNOOZE_MS;
  } catch {
    return false;
  }
}

async function appInstalled() {
  try {
    const apps = (await navigator.getInstalledRelatedApps?.()) || [];
    return apps.some((a) => a.id === 'in.sharedeals.app');
  } catch {
    return false;
  }
}

async function initAppBanner() {
  const el = $('#app-banner');
  if (!el || native || !/Android/i.test(navigator.userAgent) || appBannerSnoozed() || (await appInstalled())) return;
  el.innerHTML = String(html`<img src="/apple-touch-icon.png" alt="" width="40" height="40">
    <div class="app-banner-text"><strong>ShareDeals app</strong><span>Instant deal alerts, faster browsing</span></div>
    <a class="btn btn-primary btn-sm" href="${appIntentUrl()}" data-app-banner="get">Get the app</a>
    <button type="button" class="app-banner-close" data-app-banner="close" aria-label="Close">${ICONS.close}</button>`);
  el.hidden = false;
  track('app_banner_view');
  el.addEventListener('click', (e) => {
    const t = e.target.closest('[data-app-banner]');
    if (!t) return;
    if (t.dataset.appBanner === 'get') {
      t.href = appIntentUrl(); // the page may have changed since the banner was drawn
      track('app_banner_click');
      return;
    }
    try {
      localStorage.setItem(APP_BANNER_KEY, String(Date.now()));
    } catch {
      /* storage blocked: hidden for this visit only */
    }
    el.hidden = true;
    track('app_banner_dismiss');
  });
}

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/**
 * Deal alerts (app only): push notifications when a newly posted deal matches what the user has
 * been looking at (src/push.js decides who gets one). Asks for notification permission once
 * they're signed in, registers the device's token, and opens the deal when an alert is tapped.
 * Google Analytics: deal_alert_permission, deal_alert_open, deal_alert_received.
 */
let pushToken = null;
let pushListening = false;
async function setupDealAlerts() {
  // state.pushEnabled comes from /api/meta (APP_PUSH_ENABLED). The debug build has no
  // google-services.json, and PushNotifications.register() crashes the whole app without it,
  // so until Firebase is configured the server keeps this off and we never touch the plugin.
  if (!native || !state.user || !state.pushEnabled || !native.isPluginAvailable?.('PushNotifications')) return;
  try {
    if (!pushListening) {
      pushListening = true;
      nativeListen('PushNotifications', 'registration', ({ value }) => {
        pushToken = value;
        if (state.user) api('/api/push/token', { method: 'POST', body: { token: value } }).catch(() => {});
      });
      nativeListen('PushNotifications', 'pushNotificationActionPerformed', ({ notification }) => {
        const data = notification?.data || {};
        if (data.kind !== 'deal_alert' && data.kind !== 'search_alert') return;
        track(data.kind === 'search_alert' ? 'search_alert_open' : 'deal_alert_open', { deal_id: data.deal_id });
        if (data.url?.startsWith('/')) navigate(data.url);
      });
      // Alerts arriving while the app is open aren't shown by Android: show them in the app.
      nativeListen('PushNotifications', 'pushNotificationReceived', (notification) => {
        const data = notification?.data || {};
        if (data.kind !== 'deal_alert' && data.kind !== 'search_alert') return;
        track(`${data.kind}_received`, { deal_id: data.deal_id, app_state: 'foreground' });
        toast(notification.title || 'A deal you might like');
      });
    }
    let { receive } = await nativeCall('PushNotifications', 'checkPermissions');
    if (receive === 'prompt' || receive === 'prompt-with-rationale') {
      ({ receive } = await nativeCall('PushNotifications', 'requestPermissions'));
      track('deal_alert_permission', { status: receive });
    }
    if (receive !== 'granted') return;
    await nativeCall('PushNotifications', 'createChannel', {
      id: 'deal_alerts',
      name: 'Deal alerts',
      description: 'New deals that match what you browse',
      importance: 4,
      visibility: 1,
    }).catch(() => {});
    await nativeCall('PushNotifications', 'register');
  } catch {
    /* no Firebase in this build, or the user said no */
  }
}

/** Google/Facebook refuse to sign in inside a WebView: run it in a Chrome tab; the server sends a one-time code back to the app. */
async function appSignIn(provider, next) {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  try {
    localStorage.setItem('appAuthVerifier', verifier);
  } catch {
    /* storage blocked: the code can't be redeemed, the user will see "expired" */
  }
  const q = new URLSearchParams({ next, app: '1', challenge });
  await nativeCall('Browser', 'open', { url: `${location.origin}/auth/${provider}/start?${q}` });
}

/** Links that open the app: in.sharedeals.app://auth?… (sign-in hand-off) and https://…/deals/… (App Links). */
function openAppUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return;
  }
  if (url.protocol === `${APP_SCHEME}:`) {
    nativeCall('Browser', 'close').catch(() => {});
    const error = url.searchParams.get('error');
    if (error) return navigate(`/login?error=${encodeURIComponent(error)}`);
    let verifier = '';
    try {
      verifier = localStorage.getItem('appAuthVerifier') || '';
      localStorage.removeItem('appAuthVerifier');
    } catch {
      /* see appSignIn */
    }
    // Full page load: the server sets the session cookie and redirects to where sign-in started.
    location.href = `/auth/app/finish?${new URLSearchParams({ code: url.searchParams.get('code') || '', verifier })}`;
    return;
  }
  if (/^https?:$/.test(url.protocol)) navigate(url.pathname + url.search);
}

if (native) {
  nativeListen('App', 'backButton', ({ canGoBack }) => {
    if (modal.open) modal.close();
    else if (canGoBack && location.pathname !== '/') history.back();
    else nativeCall('App', 'exitApp');
  });
  nativeListen('App', 'appUrlOpen', ({ url }) => openAppUrl(url));
  document.documentElement.classList.add('in-app');
}

// ------------------------------------------------------------ analytics (GA4, see /analytics.js)

const track = (event, params = {}) => window.gtag?.('event', event, params);
const trackPageView = () => {
  track('page_view', { page_location: location.href, page_title: document.title, ...(native ? { app_platform: 'android_app' } : {}) });
  // Our own log, for personalising For You (signed-in users only; see /api/pageview).
  if (state.user) api('/api/pageview', { method: 'POST', body: { path: location.pathname } }).catch(() => {});
};

function navigate(url, { replace = false } = {}) {
  history[replace ? 'replaceState' : 'pushState']({}, '', url);
  renderRoute();
  window.scrollTo(0, 0);
}
window.addEventListener('popstate', renderRoute);

async function renderRoute() {
  pageCleanup?.();
  pageCleanup = null;
  const serverRendered = firstRender;
  firstRender = false;
  const seq = ++routeSeq;
  const url = new URL(location.href);
  // Google/Facebook sign-ups land with ?new_user=<provider> (src/oauth.js): count the sign-up
  // once, then strip the param so reloads and shared links don't recount it.
  const newUser = url.searchParams.get('new_user');
  if (newUser) {
    url.searchParams.delete('new_user');
    history.replaceState({}, '', url.pathname + url.search + url.hash);
    track('sign_up', { method: newUser });
  }
  markActiveNav();
  // The side Feedback tab says which page the feedback came from (shown in Admin → Feedback).
  const fbTab = $('#feedback-tab');
  if (fbTab) {
    // On /feedback itself (and the admin pages) the tab would only point back at the page it is on,
    // and each visit re-encoded the last "from" into the next one: /feedback?from=/feedback?from=...
    // Google found hundreds of those. The tab is hidden there, and its link goes to the plain page.
    const onFb = url.pathname === '/feedback' || url.pathname.startsWith('/admin');
    fbTab.hidden = onFb;
    fbTab.href = onFb ? '/feedback' : `/feedback?from=${encodeURIComponent(url.pathname + url.search)}`;
  }
  const search = $('#search-form input');
  if (search) search.value = url.pathname === '/deals' ? url.searchParams.get('q') || '' : '';
  for (const [re, page] of ROUTES) {
    const m = url.pathname.match(re);
    if (!m) continue;
    try {
      await page({ params: m.slice(1), query: url.searchParams, alive: () => seq === routeSeq });
    } catch (err) {
      if (seq !== routeSeq) return;
      if (err.status === 401) return goLogin();
      if (serverRendered && app.childElementCount) {
        // Keep the page the server sent. It is complete and indexable; an error screen here would
        // replace a good deal page (Google's renderer showed "Error | ShareDeals" because of this).
        console.warn('ShareDeals: kept the server-rendered page after a failed load', err);
      } else {
        setPage('Error', emptyState(err.status === 404 ? 'Not found' : 'Something went wrong', err.message, html`<a class="btn" href="/">Back to home</a>`));
      }
    }
    if (seq === routeSeq) trackPageView();
    return;
  }
  setPage('Not found', emptyState('Page not found', "We couldn't find that page.", html`<a class="btn" href="/">Back to home</a>`));
  trackPageView();
}

const SITE_TITLE = 'ShareDeals.in | The Best Online Deals and Bargains in India';
const SITE_DESC = 'Find and share the best deals on India\'s top online stores: Amazon, Flipkart, Myntra, AJIO, Nykaa, Meesho and more, voted on by the community.';

function setPage(title, content) {
  document.title = title ? `${title} | ShareDeals` : SITE_TITLE;
  app.innerHTML = String(content);
  setMeta();
}

/**
 * Keep the head in step with in-app navigation (the server fills it on full page loads):
 * description, canonical link and their Open Graph twins. Only ?sort=hot changes a page's
 * canonical URL; other query strings (search, paging) point at the page itself.
 */
function setMeta({ description = SITE_DESC, path } = {}) {
  const sort = new URLSearchParams(location.search).get('sort') === 'hot' ? '?sort=hot' : '';
  const canonical = `${location.origin}${path || location.pathname}${path ? '' : sort}`;
  const upsert = (sel, make) => document.head.querySelector(sel) || document.head.appendChild(make());
  upsert('meta[name="description"]', () => Object.assign(document.createElement('meta'), { name: 'description' })).content = description;
  upsert('link[rel="canonical"]', () => Object.assign(document.createElement('link'), { rel: 'canonical' })).href = canonical;
  for (const [prop, value] of [['og:url', canonical], ['og:title', document.title], ['og:description', description]]) {
    const el = upsert(`meta[property="${prop}"]`, () => {
      const m = document.createElement('meta');
      m.setAttribute('property', prop);
      return m;
    });
    el.content = value;
  }
}

// ============================================================ pages: home (§6)

async function homePage({ alive }) {
  setPage(
    '',
    html`<div class="section"><div class="row-scroller">${skeletonCards(5)}</div></div><div class="section"><div class="grid">${skeletonCards(8)}</div></div>`,
  );
  const data = await api('/api/home');
  if (!alive()) return;
  const section = (title, sub, items, href, opts = {}) => html`<section class="section">
    <div class="section-head"><h2>${title}</h2><span class="muted small">${sub}</span>${href ? html`<a class="see-all" href="${href}">See all →</a>` : ''}</div>
    ${items.length ? html`<div class="row-scroller">${items.map((d, i) => dealCard(d, { ...opts, priority: i < 2 }))}</div>` : html`<p class="muted">Nothing here yet.</p>`}
  </section>`;
  // For You only means something once we know who's looking; signed-out visitors don't get it.
  const showForYou = Boolean(state.user);
  const fySub = data.forYouPersonalized ? 'Based on what you vote on, save, and view' : 'Trending for now: vote on or save a few deals to personalize this';
  setPage(
    '',
    html`
      <nav class="chips" aria-label="Categories">
        <a class="chip active" href="/deals">All</a>
        ${state.categories.map((c) => html`<a class="chip" href="/c/${c.slug}">${c.name}</a>`)}
      </nav>
      ${!state.user ? html`<section class="section"><div class="panel" style="margin:0">
        <h2 style="font-size:17px;margin-top:0">Join ShareDeals free</h2>
        <p class="muted small">Vote on deals, save favourites with price-drop emails, and post your own finds.</p>
        ${socialAuth(new URLSearchParams(), 'Sign up')}
        <p class="muted small" style="text-align:center;margin-bottom:0">or <a href="/register">join with email</a></p>
      </div></section>` : ''}
      <div class="home-layout">
        <div class="home-main">
          ${showForYou ? html`<div class="foryou">${section('For You', fySub, data.forYou, null)}</div>` : ''}
          <section class="section">
            <div class="section-head"><h2>Latest</h2><span class="muted small">Fresh from the community</span></div>
            ${data.latest.length ? html`<div class="grid">${data.latest.map((d, i) => dealCard(d, { priority: !showForYou && i < 2 }))}</div>` : html`<p class="muted">Nothing here yet.</p>`}
            ${data.latest.length ? html`<div class="load-more"><a class="btn" href="/deals">See all deals →</a></div>` : ''}
          </section>
        </div>
        <aside class="home-hot section" aria-label="Popular deals">
          <div class="section-head"><h2 class="h-icon">${ICONS.flame}Popular</h2><a class="see-all" href="/deals?sort=hot">See all →</a></div>
          <div class="hot-box">
          <p class="muted small hot-sub">Most upvoted right now</p>
          ${data.hot.length
            ? html`<ol class="hot-list">${data.hot.map(
                (d) => html`<li><a href="${dealPath(d)}">
                  <img ${productImg(d.imageUrl, 80, d.store)} data-label="${d.store}" alt="">
                  <span class="hot-body"><span class="card-store">${d.store}</span><span class="hot-title">${d.title}</span>${priceBlock(d)}</span>
                  <span class="hot-score" title="Score">${ICON_UP} ${d.score}</span>
                </a></li>`,
              )}</ol>`
            : html`<p class="muted" style="margin:0">Nothing here yet.</p>`}
          </div>
        </aside>
      </div>
    `,
  );
}

// ============================================================ pages: listings (§7)

async function listingsPage({ query, alive, categorySlug = '', storeSlug = '' }) {
  const sort = query.get('sort') === 'hot' ? 'hot' : 'new';
  const category = categorySlug || query.get('category') || '';
  const q = query.get('q') || '';
  const cat = state.categories.find((c) => c.slug === category);
  const store = storeSlug ? (await api('/api/stores')).stores.find((s) => s.slug === storeSlug) : null;
  if (!alive()) return;
  if (storeSlug && !store) throw Object.assign(new Error('No live deals from this store right now.'), { status: 404 });
  // Category and store pages have clean URLs (/c/…, /store/…); sort and search stay in the query.
  const link = (patch) => {
    const next = { category, q, sort: sort === 'hot' ? sort : '', ...patch };
    const p = new URLSearchParams({ ...(next.sort ? { sort: next.sort } : {}), ...(next.q ? { q: next.q } : {}) });
    const s = p.toString();
    const base = storeSlug && !('category' in patch) ? `/store/${storeSlug}` : next.category ? `/c/${next.category}` : '/deals';
    return `${base}${s ? `?${s}` : ''}`;
  };
  const heading = q ? `Results for “${q}”` : store ? `${store.name} deals` : cat ? `${cat.name} deals` : sort === 'hot' ? 'Popular deals' : 'All deals';
  setPage(
    heading,
    html`
      <div class="page-head">
        <div><h1>${heading}</h1>${q ? html`<a class="small muted" href="${link({ q: '' })}">Clear search</a> · <button class="linkish small alert-me" id="alert-from-search">${ICONS.bell}Alert me about “${q}”</button>` : ''}</div>
        <nav class="tabs" style="border:0;margin:0" aria-label="Sort">
          <a href="${link({ sort: '' })}" class="${sort === 'new' ? 'active' : ''}">Newest</a>
          <a href="${link({ sort: 'hot' })}" class="${sort === 'hot' ? 'active' : ''} tab-icon">${ICONS.flame}Popular</a>
        </nav>
      </div>
      <div id="page-intro"></div>
      <nav class="chips" aria-label="Categories">
        <a class="chip ${category || store ? '' : 'active'}" href="${link({ category: '' })}">All</a>
        ${state.categories.map((c) => html`<a class="chip ${c.slug === category ? 'active' : ''}" href="${link({ category: c.slug })}">${c.name}</a>`)}
      </nav>
      <div class="grid" id="feed">${skeletonCards(8)}</div>
      <div class="sentinel" id="sentinel"></div>
      <div class="load-more" id="load-more" hidden><button class="btn">Load more</button></div>
    `,
  );
  // The admin-written intro paragraph and the meta description come from the server (same text crawlers get).
  const introKind = store ? 'store' : cat ? 'category' : null;
  const introSlug = store ? storeSlug : category;
  if (introKind) {
    const introBox = $('#page-intro');
    const showIntro = (text) => {
      introBox.innerHTML = String(html`${text ? html`<p class="page-intro">${text}</p>` : ''}${isAdmin() && !q ? html`<button class="linkish small" id="intro-edit">${text ? 'Edit intro' : 'Add intro'}</button>` : ''}`);
      $('#intro-edit')?.addEventListener('click', () => editIntro(text));
    };
    const editIntro = (text) => {
      introBox.innerHTML = String(html`<form class="intro-form"><textarea id="intro-text" rows="4" maxlength="600" aria-label="Intro text" style="width:100%">${text}</textarea>
        <p class="small muted">Up to 600 characters, shown at the top of this page. Leave out prices.</p>
        <button class="btn btn-primary" type="submit">Save</button> <button class="btn" type="button" id="intro-cancel">Cancel</button></form>`);
      $('#intro-cancel').addEventListener('click', () => showIntro(text));
      $('.intro-form', introBox).addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          const r = await api('/api/admin/page-intro', { method: 'PUT', body: { kind: introKind, slug: introSlug, intro: $('#intro-text').value } });
          toast('Intro saved');
          showIntro(r.intro);
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    };
    api(`/api/page-info/${introKind}/${introSlug}`)
      .then((info) => {
        if (!alive()) return;
        setMeta({ description: info.description });
        showIntro(info.intro);
      })
      .catch(() => {});
  }
  $('#alert-from-search')?.addEventListener('click', () => createAlert(q));
  for (const chip of $$('.chips a.chip')) chip.addEventListener('click', () => track('category_filter', { category: chip.textContent.trim() }));
  const feed = $('#feed');
  const moreBox = $('#load-more');
  // /deals?page=N (the crawlable pages, 60 deals each): start the feed at that offset, 20 per request.
  const startN = !q && sort === 'new' ? Math.max(1, Math.min(1000, parseInt(query.get('page') || '1', 10) || 1)) : 1;
  const pageSize = startN > 1 ? 20 : 24;
  let page = startN > 1 ? 3 * (startN - 1) : 0;
  let firstLoad = true;
  let loading = false;
  let hasMore = true;
  async function load() {
    if (loading || !hasMore) return;
    loading = true;
    try {
      const params = new URLSearchParams({ sort, page: String(page + 1), limit: String(pageSize) });
      if (category) params.set('category', category);
      if (storeSlug) params.set('store', storeSlug);
      if (q) params.set('q', q);
      const data = await api(`/api/deals?${params}`);
      if (!alive()) return;
      const first = firstLoad;
      firstLoad = false;
      if (first) feed.innerHTML = '';
      page = data.page;
      hasMore = data.hasMore;
      feed.insertAdjacentHTML('beforeend', String(html`${data.items.map((d, i) => dealCard(d, { hot: sort === 'hot', priority: first && i < 2 }))}`));
      if (first && !data.items.length) {
        feed.outerHTML = String(
          emptyState('No deals found', q ? 'Try a different search.' : 'Be the first to post one!', html`<a class="btn btn-primary" href="/submit">Post a deal</a>`),
        );
      }
      moreBox.hidden = !hasMore;
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      loading = false;
    }
  }
  $('button', moreBox).addEventListener('click', load);
  const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && load(), { rootMargin: '600px' });
  io.observe($('#sentinel'));
  pageCleanup = () => io.disconnect();
  await load();
}

// ============================================================ pages: deal detail (§8)

async function detailPage({ params, alive }) {
  const id = params[0];
  const [{ deal: d }, { comments }] = await Promise.all([api(`/api/deals/${id}`), api(`/api/deals/${id}/comments`)]);
  if (!alive()) return;
  const removed = d.status !== 'active';
  // Offers arrive active-first, cheapest first: the button goes to the best live store link.
  const best = (d.offers || []).find((o) => o.status === 'active');
  setPage(
    d.title,
    html`
      ${removed ? html`<div class="banner removed">This deal was removed by a moderator and is only visible to moderators.</div>` : ''}
      ${d.expired && !removed
        ? html`<div class="banner expired">This deal has been marked as expired, so this price may no longer be available.
            ${d.canRestoreExpired ? html`<button class="linkish" data-action="setExpired" data-id="${d.id}" data-value="0">It's still live</button>` : ''}</div>`
        : ''}
      <nav class="breadcrumbs" aria-label="Breadcrumb"><ol>
        <li><a href="/">Home</a></li>
        ${d.category ? html`<li><a href="/c/${d.category.slug}">${d.category.name}</a></li>` : html`<li><a href="/deals">All deals</a></li>`}
        <li aria-current="page">${d.title}</li>
      </ol></nav>
      <article class="detail">
        <div class="detail-media"><img ${productImg(d.imageUrl, 600, d.store, { priority: true })} data-label="${d.store}" alt="${d.title}"></div>
        <div>
          <div class="meta-line">
            <strong>${d.store}</strong>
            ${d.category ? html`<a class="badge" href="/c/${d.category.slug}">${d.category.name}</a>` : ''}
          </div>
          <h1>${d.title}</h1>
          <div class="prices" style="gap:12px;align-items:center">
            ${priceBlock(d, { mrpLabel: true })}
            ${d.discountPct ? html`<span class="off-badge">${d.discountPct}% off</span>` : ''}
          </div>
          <div class="actions">
            ${voteWidget(d, { large: true })}
            ${!state.user ? html`<a class="small" style="align-self:center" href="/register?next=${encodeURIComponent(location.pathname)}" data-auth-method="inline" data-auth-intent="sign_up">Join free to vote</a>` : ''}
            ${best ? (best.buyUrl
              ? html`<a class="btn btn-primary btn-lg" href="/r/${d.id}/${best.id}" target="_blank" rel="noopener noreferrer" data-track="get_deal" data-deal-id="${d.id}" data-store="${best.store}">Get deal on ${best.store} ↗</a>`
              : html`<a class="btn btn-primary btn-lg" href="/login?next=${encodeURIComponent(location.pathname)}" data-nav>Sign in to get the deal ↗</a>`) : ''}
          </div>
          <div class="actions" style="margin-top:0">
            ${removed ? '' : html`<button class="btn ${d.bookmarked ? 'on' : ''}" data-action="bookmark" data-id="${d.id}" aria-pressed="${d.bookmarked}">♡ <span class="lbl">${d.bookmarked ? 'Saved' : 'Save'}</span></button>`}
            <button class="btn" data-action="share" data-id="${d.id}" data-title="${d.title}">↗ Share</button>
            ${state.user && !removed && state.user.id !== d.poster.id ? html`<button class="btn" data-action="report" data-type="deal" data-id="${d.id}">⚑ Report</button>` : ''}
            ${d.canEdit ? html`<a class="btn" href="/deals/${d.id}/edit">✎ Edit</a>` : ''}
            ${d.canExpire && !d.expired ? html`<button class="btn" data-action="setExpired" data-id="${d.id}" data-value="1">Mark as expired</button>` : ''}
            ${isMod() ? html`<a class="btn" href="/admin/deals?q=${encodeURIComponent(d.title.slice(0, 40))}">Moderate</a>` : ''}
          </div>
          ${storeList(d, removed)}
          ${!state.user && !removed ? html`<div class="panel" style="margin:16px 0">
            <h2 style="font-size:17px;margin-top:0">Join ShareDeals free</h2>
            <p class="muted small">Members get store links, votes, saved deals with price-drop emails, and can post their own finds.</p>
            ${socialAuth(new URLSearchParams({ next: location.pathname }), 'Sign up')}
            <p class="muted small" style="text-align:center;margin-bottom:0">or <a href="/register?next=${encodeURIComponent(location.pathname)}">join with email</a></p>
          </div>` : ''}
          ${d.posterBlocked
            ? html`<p class="notice">You've blocked @${d.poster.handle}, so their other deals and comments are hidden. <button class="linkish" data-action="unblock" data-user-id="${d.poster.id}" data-handle="${d.poster.handle}">Unblock</button></p>`
            : ''}
          <p class="meta-line">Posted by <strong>@${d.poster.handle}</strong> · <span title="${fullDate(d.createdAt)}">${timeAgo(d.createdAt)}</span>
            · ${d.upvotes} up / ${d.downvotes} down
            ${d.priceHighVotes ? html` · ${d.priceHighVotes} said the price is high` : ''}
            ${state.user && d.poster.id && state.user.id !== d.poster.id && !d.posterBlocked && !/^deleted_/.test(d.poster.handle || '')
              ? html` · <button class="linkish" data-action="block" data-user-id="${d.poster.id}" data-handle="${d.poster.handle}">Block @${d.poster.handle}</button>`
              : ''}</p>
          <h2 style="font-size:17px;margin:20px 0 8px">Deal details</h2>
          ${d.details ? html`<p class="details-text">${d.details}</p>` : html`<p class="muted">No additional details provided.</p>`}
        </div>
      </article>
      <section class="comments" id="comments">
        <h2>Comments <span class="muted" id="comment-count">(${comments.length})</span></h2>
        ${
          state.user
            ? removed
              ? ''
              : html`<form class="comment-form" id="comment-form">
                  <div class="form-error" hidden></div>
                  <textarea name="body" maxlength="2000" placeholder="Ask a question or share your experience…" required aria-label="Comment"></textarea>
                  <div style="display:flex;justify-content:flex-end;margin-top:8px"><button class="btn btn-primary">Post comment</button></div>
                </form>`
            : html`<p class="notice info"><a href="/login?next=${encodeURIComponent(location.pathname)}">Sign in</a> to join the conversation.</p>`
        }
        <div id="comment-list">${comments.length ? comments.map(commentItem) : html`<p class="muted" id="no-comments">No comments yet — be the first.</p>`}</div>
      </section>
      <section class="section similar" id="similar" hidden>
        <div class="section-head"><h2>Similar deals</h2>${d.category ? html`<a class="see-all" href="/c/${d.category.slug}">More ${d.category.name} →</a>` : ''}</div>
        <div class="row-scroller"></div>
      </section>
    `,
  );
  // Similar deals load after the page so they never hold it up.
  api(`/api/deals/${id}/similar`)
    .then(({ items }) => {
      if (!alive() || !items.length) return;
      const box = $('#similar');
      $('.row-scroller', box).innerHTML = String(html`${items.map((x) => dealCard(x))}`);
      box.hidden = false;
    })
    .catch(() => {});
  // Old /deals/<id> links land on the titled URL, like a full page load would.
  const path = dealPath(d);
  if (location.pathname !== path) history.replaceState(history.state, '', path + location.search + location.hash);
  document.title = dealMetaTitle(d);
  setMeta({ path, description: dealMetaDescription(d) });
  const form = $('#comment-form');
  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('button', form);
    const errBox = $('.form-error', form);
    btn.disabled = true;
    try {
      const { comment } = await api(`/api/deals/${id}/comments`, { method: 'POST', body: { body: form.elements.namedItem('body').value } });
      $('#no-comments')?.remove();
      $('#comment-list').insertAdjacentHTML('beforeend', String(commentItem(comment)));
      const countEl = $('#comment-count');
      countEl.textContent = `(${$$('.comment', $('#comment-list')).length})`;
      form.reset();
      errBox.hidden = true;
    } catch (err) {
      errBox.hidden = false;
      errBox.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });
}

function commentItem(c) {
  const roleBadge = c.author.role !== 'user' ? html`<span class="badge role-${c.author.role}">${c.author.role === 'admin' ? 'Admin' : 'Mod'}</span>` : '';
  const canReport = state.user && state.user.id !== c.author.id;
  return html`<div class="comment">
    <span class="avatar">${c.author.handle[0]}</span>
    <div style="flex:1;min-width:0">
      <div class="comment-head"><strong>@${c.author.handle}</strong>${roleBadge}<span class="muted small" title="${fullDate(c.createdAt)}">${timeAgo(c.createdAt)}</span>
        ${canReport
          ? html`<span class="comment-tools"><button class="linkish" data-action="report" data-type="comment" data-id="${c.id}">Report</button>
              <button class="linkish" data-action="block" data-user-id="${c.author.id}" data-handle="${c.author.handle}">Block</button></span>`
          : ''}</div>
      <div class="comment-body">${c.body}</div>
    </div>
  </div>`;
}

// ============================================================ pages: submit / edit (§9, §10)

/** Exact same link already live (not just the same product). */
function duplicateNotice(dup) {
  return html`<div class="form-error">This exact link has already been posted.
    ${dup?.id ? html`<a href="${dealPath(dup)}">View the existing deal: ${dup.title}</a>` : ''}</div>`;
}

function dealForm(v, { mode, notice = '' }) {
  return html`<form id="deal-form" novalidate>
    ${notice}
    <div id="form-error"></div>
    <div class="url-chip"><span>🔗</span><code>${v.url}</code>
      ${mode === 'create' ? html`<button type="button" class="linkish" id="change-url">Change</button>` : ''}</div>
    ${mode === 'edit' ? html`<div class="field"><label for="f-url">Deal URL</label><input id="f-url" name="url" type="url" value="${v.url}" required></div>` : ''}
    <div class="submit-grid">
      <div>
        <div class="img-preview" id="img-preview">${v.imageUrl ? html`<img src="${v.imageUrl}" data-label="${v.store}" alt="Preview">` : 'No image'}</div>
      </div>
      <div>
        <div class="field"><label for="f-title">Title</label><input id="f-title" name="title" maxlength="200" required value="${v.title || ''}"></div>
        <div class="field"><label for="f-image">Image URL</label><input id="f-image" name="imageUrl" type="url" value="${v.imageUrl || ''}" placeholder="https://…">
          <span class="hint">Auto-filled from the page when possible — paste a different image link to replace it.</span></div>
        <div class="field-row">
          <div class="field"><label for="f-price">Deal price (₹)</label><input id="f-price" name="price" inputmode="decimal" required value="${v.price ?? ''}" placeholder="0 for free"></div>
          <div class="field"><label for="f-full">MRP (₹)</label><input id="f-full" name="fullPrice" inputmode="decimal" value="${v.fullPrice ?? ''}" placeholder="Optional"></div>
        </div>
        <p class="discount-preview" id="discount-preview"></p>
        <div class="field-row">
          <div class="field"><label for="f-store">Store</label><input id="f-store" name="store" maxlength="80" required value="${v.store || ''}"></div>
          <div class="field"><label for="f-cat">Category</label>
            <select id="f-cat" name="categoryId" required>
              <option value="">Choose a category…</option>
              ${state.categories.map((c) => html`<option value="${c.id}" ${Number(v.categoryId) === c.id ? 'selected' : ''}>${c.name}</option>`)}
            </select></div>
        </div>
        <div class="field"><label for="f-details">Deal details</label>
          <textarea id="f-details" name="details" maxlength="5000" placeholder="Coupon code, bank/card offers, expiry, COD or pincode availability, delivery notes…">${v.details || ''}</textarea></div>
        <div style="display:flex;gap:10px;justify-content:flex-end">
          <a class="btn" href="${mode === 'edit' ? `/deals/${v.id}` : '/'}">Cancel</a>
          <button class="btn btn-primary" id="submit-btn">${mode === 'edit' ? 'Save changes' : 'Post deal'}</button>
        </div>
      </div>
    </div>
  </form>`;
}

function bindDealForm(form, { url, onSubmit }) {
  const preview = $('#img-preview');
  const img = form.imageUrl;
  img.addEventListener('change', () => {
    const val = img.value.trim();
    preview.innerHTML = val ? String(html`<img src="${val}" alt="Preview">`) : 'No image';
  });
  const disc = $('#discount-preview');
  const updateDisc = () => {
    const p = parseMoney(form.price.value);
    const f = parseMoney(form.fullPrice.value);
    disc.textContent = form.price.value && form.fullPrice.value && f > p && p >= 0 ? `${Math.round((1 - p / f) * 100)}% off` : '';
  };
  form.price.addEventListener('input', updateDisc);
  form.fullPrice.addEventListener('input', updateDisc);
  updateDisc();
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#submit-btn');
    const errBox = $('#form-error');
    errBox.innerHTML = '';
    const body = Object.fromEntries(new FormData(form));
    body.url = form.url ? form.url.value : url;
    btn.disabled = true;
    try {
      await onSubmit(body);
    } catch (err) {
      errBox.innerHTML = String(err.data?.duplicate ? duplicateNotice(err.data.duplicate) : html`<div class="form-error">${err.message}</div>`);
      errBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } finally {
      btn.disabled = false;
    }
  });
}

/**
 * The deal link in text shared to the app ("Check this out at Amazon … https://amzn.in/d/…"):
 * the first web link, else a bare www./store-looking address. '' if there's none.
 */
function linkFromSharedText(text = '') {
  const tidy = (u) => u.replace(/[)\].,;:!?'"»”’]+$/, '');
  const full = String(text).match(/https?:\/\/[^\s<>"]+/i);
  if (full) return tidy(full[0]);
  const bare = String(text).match(/\b(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|in|co\.in|it|co|to)\/[^\s<>"]*/i);
  return bare ? `https://${tidy(bare[0])}` : '';
}

async function submitPage({ query, alive }) {
  if (!state.user) return goLogin();
  track('post_deal_start');
  // ?shared=… comes from Android's share sheet (MainActivity.fromShare), ?url=… from the extension.
  const shared = query.get('shared');
  const initialUrl = query.get('url') || (shared ? linkFromSharedText(shared) : '');
  if (shared != null) track('share_to_app', { found_link: !!initialUrl });
  // What we know about the link being posted: the prefill result, plus anything already typed.
  const s = { url: '', fields: {}, ok: false, reason: null, matches: [], draft: null };
  const page = (content) => setPage('Post a deal', html`<div class="page-head"><h1>Post a deal</h1></div><div class="panel">${content}</div>`);
  const urlChip = () => html`<div class="url-chip"><span>🔗</span><code>${s.url}</code><button type="button" class="linkish" id="change-url">Change</button></div>`;
  const bindChangeUrl = () => $('#change-url').addEventListener('click', () => showUrlStep(s.url));

  const showUrlStep = (value = '', error = '') => {
    page(html`<form id="url-form">
      ${error}
      <div class="field"><label for="u-url">Paste the deal link</label>
        <input id="u-url" name="url" type="url" required placeholder="https://www.flipkart.com/… or a Myntra, Amazon, AJIO, Nykaa, Meesho link" value="${value}" autofocus>
        <span class="hint">We'll check whether this product is already on ShareDeals and try to fill in the title, image, price, and store for you.</span>
        ${state.stores?.length ? html`<span class="hint">Accepted stores: ${state.stores.join(', ')}.</span>` : ''}</div>
      <button class="btn btn-primary" id="url-btn">Continue</button>
    </form>`);
    $('#url-form').addEventListener('submit', (e) => {
      e.preventDefault();
      prefill($('#u-url').value.trim());
    });
  };

  const prefill = async (url) => {
    const btn = $('#url-btn');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Fetching details…';
    }
    try {
      const html = query.get('via') === 'extension' && url === initialUrl ? await snapshotFor(url) : null;
      if (!alive()) return;
      const r = await api('/api/deals/prefill', { method: 'POST', body: { url, ...(html ? { html } : {}) } });
      if (!alive()) return;
      Object.assign(s, { url: r.url, fields: r.fields || {}, ok: r.ok, reason: r.reason, matches: r.matches || [], draft: null });
      if (s.matches.length) showMatches();
      else showNewDealForm({ confirmNew: false });
    } catch (err) {
      if (!alive()) return;
      if (err.status === 401) return goLogin();
      showUrlStep(url, err.data?.duplicate ? duplicateNotice(err.data.duplicate) : html`<div class="form-error">${err.message}</div>`);
    }
  };

  /** Same product already posted from another store: add this link to that deal instead of a second post. */
  function showMatches({ fromSubmit = false } = {}) {
    const store = s.draft?.store || s.fields.store || 'store';
    const high = s.matches.some((m) => m.confidence === 'high');
    page(html`
      ${urlChip()}
      <h2 class="match-title">${high ? 'This product is already on ShareDeals' : 'Is this one of these products?'}</h2>
      <p class="muted" style="margin-top:0">
        ${fromSubmit ? 'Before posting a new deal: ' : ''}Add your ${store} link to the existing deal instead of posting it again.
        Shoppers see every store's price side by side on one deal.
      </p>
      <div class="matches">
        ${s.matches.map((m) => {
          const d = m.deal;
          return html`<div class="match-card ${m.confidence}">
            <div class="mini-deal">
              <img ${productImg(d.imageUrl, 120, d.title)} data-label="${d.title.slice(0, 20)}" alt="">
              <div class="grow">
                <a class="mini-title" href="${dealPath(d)}" target="_blank" rel="noopener">${d.title}</a>
                <div class="small muted">${d.price != null ? html`${money(d.price)} on ` : ''}${d.store}${d.offerCount > 1 ? ` + ${d.offerCount - 1} more` : ''} · score ${d.score} · by @${d.poster.handle}</div>
              </div>
            </div>
            <div class="match-meta">
              <span class="badge ${m.confidence === 'high' ? 'match-high' : ''}">${m.confidence === 'high' ? 'Very likely the same product' : 'Possibly the same product'}</span>
              ${m.storeListed
                ? html`<span class="small muted">${m.storeListed.store} is already listed here by @${m.storeListed.by} at ${money(m.storeListed.price)}. <a href="${dealPath(d)}">View deal</a></span>`
                : html`<button class="btn btn-primary btn-sm" data-attach="${d.id}">Add my ${store} link to this deal</button>`}
            </div>
          </div>`;
        })}
      </div>
      <div class="match-footer"><button class="btn" id="not-same">No, it's a different product. Post a new deal</button></div>`);
    bindChangeUrl();
    $('#not-same').addEventListener('click', () => showNewDealForm({ confirmNew: true }));
    for (const b of $$('[data-attach]')) {
      b.addEventListener('click', () => showAttachForm(s.matches.find((m) => m.deal.id === Number(b.dataset.attach)).deal));
    }
  }

  /** Add this store link (with its own price) to an existing deal. */
  function showAttachForm(deal) {
    const v = { ...s.fields, ...(s.draft || {}) };
    page(html`<form id="offer-form" novalidate>
      ${urlChip()}
      <p class="muted" style="margin:0 0 8px">Adding your store link to <a href="${dealPath(deal)}" target="_blank" rel="noopener"><strong>${deal.title}</strong></a></p>
      <div id="form-error"></div>
      <div class="field-row">
        <div class="field"><label for="o-price">Deal price (₹)</label><input id="o-price" name="price" inputmode="decimal" required value="${v.price ?? ''}" placeholder="0 for free"></div>
        <div class="field"><label for="o-full">MRP (₹)</label><input id="o-full" name="fullPrice" inputmode="decimal" value="${v.fullPrice ?? ''}" placeholder="Optional"></div>
      </div>
      <div class="field"><label for="o-store">Store</label><input id="o-store" name="store" maxlength="80" required value="${v.store || ''}"></div>
      <div class="field"><label for="o-note">Offer details (optional)</label><input id="o-note" name="note" maxlength="300" placeholder="Bank/card offer, coupon code, delivery notes…"></div>
      <div style="display:flex;gap:10px;justify-content:flex-end">
        <button type="button" class="btn" id="back">Back</button>
        <button class="btn btn-primary" id="attach-btn">Add to deal</button>
      </div>
    </form>`);
    bindChangeUrl();
    $('#back').addEventListener('click', () => showMatches());
    const form = $('#offer-form');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('#attach-btn');
      const errBox = $('#form-error');
      errBox.innerHTML = '';
      btn.disabled = true;
      const body = { ...Object.fromEntries(new FormData(form)), url: s.url, gtin: s.fields.gtin, mpn: s.fields.mpn };
      try {
        await api(`/api/deals/${deal.id}/offers`, { method: 'POST', body });
        track('add_store_link', { deal_id: deal.id, store: body.store });
        toast(`Added your ${body.store} link. Thanks!`);
        navigate(dealPath(deal), { replace: true });
      } catch (err) {
        errBox.innerHTML = String(err.data?.duplicate ? duplicateNotice(err.data.duplicate) : html`<div class="form-error">${err.message}</div>`);
        btn.disabled = false;
      }
    });
  }

  function showNewDealForm({ confirmNew }) {
    const notice = s.draft
      ? ''
      : s.ok
        ? html`<div class="notice">✓ We filled in what we could find — please double-check everything before posting.</div>`
        : html`<div class="notice">Couldn't auto-fill details${s.reason ? html` (${s.reason})` : ''} — please complete manually.</div>`;
    page(dealForm({ ...s.fields, ...(s.draft || {}), url: s.url }, { mode: 'create', notice }));
    bindChangeUrl();
    bindDealForm($('#deal-form'), {
      url: s.url,
      onSubmit: async (body) => {
        try {
          const { deal } = await api('/api/deals', { method: 'POST', body: { ...body, confirmNew } });
          track('post_deal', { deal_id: deal.id, store: deal.store, category: deal.category?.name });
          toast('Your deal is live!');
          navigate(dealPath(deal), { replace: true });
        } catch (err) {
          // The server spotted the same product (e.g. after the title was edited): offer to add the link instead.
          if (err.status === 409 && err.data?.matches?.length) {
            Object.assign(s, { draft: body, matches: err.data.matches });
            return showMatches({ fromSubmit: true });
          }
          throw err;
        }
      },
    });
  }

  if (shared != null && !initialUrl) {
    showUrlStep('', html`<div class="form-error">We couldn't find a link in what you shared. Copy the product link from the store app and paste it here.</div>`);
    return;
  }
  showUrlStep(initialUrl);
  if (initialUrl) prefill(initialUrl); // e.g. opened from the browser extension or the share sheet
}

async function editPage({ params, alive }) {
  if (!state.user) return goLogin();
  const { deal: d } = await api(`/api/deals/${params[0]}`);
  if (!alive()) return;
  if (!d.canEdit) throw Object.assign(new Error('You can only edit your own active deals.'), { status: 403 });
  // Price, MRP and store are those of the editor's own store listing (other stores' prices
  // belong to whoever added them), falling back to the best listing.
  const active = (d.offers || []).filter((o) => o.status === 'active');
  const mine = active.find((o) => o.poster?.id === state.user.id) || active[0];
  const link = mine?.url || '';
  const v = { id: d.id, url: link, title: d.title, imageUrl: d.imageUrl, price: mine?.price ?? d.price, fullPrice: mine?.fullPrice ?? d.fullPrice, store: mine?.store ?? d.store, categoryId: d.category?.id, details: d.details };
  setPage('Edit deal', html`<div class="page-head"><h1>Edit deal</h1></div><div class="panel">${dealForm(v, { mode: 'edit' })}</div>`);
  bindDealForm($('#deal-form'), {
    url: link,
    onSubmit: async (body) => {
      await api(`/api/deals/${d.id}`, { method: 'PATCH', body });
      toast('Deal updated');
      navigate(dealPath({ id: d.id, title: body.title || d.title }), { replace: true });
    },
  });
}

// ============================================================ pages: wishlist (§13)

// ============================================================ pages: alerts

/** Save a search phrase as an alert (from search results or the Alerts tab). */
async function createAlert(phrase) {
  if (!state.user) return goLogin();
  try {
    await api('/api/alerts', { method: 'POST', body: { phrase } });
    track('alert_create', { phrase });
    toast(native ? `Alert saved. We'll notify you about new “${phrase}” deals.` : `Alert saved for “${phrase}”`);
    if (location.pathname === '/alerts') renderRoute();
    setupDealAlerts();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function alertsPage({ alive }) {
  if (!state.user) {
    return setPage(
      'Alerts',
      emptyState('Get alerts for deals you want', 'Sign in to save searches like “iphone 15” or “lego technic” and get notified when matching deals are posted.', html`<a class="btn btn-primary" href="/login?next=/alerts">Sign in</a>`),
    );
  }
  const { items, max } = await api('/api/alerts');
  if (!alive()) return;
  const full = items.length >= max;
  setPage(
    'Alerts',
    html`<div class="panel narrow alerts-page">
      <h1 style="margin-top:0">Alerts</h1>
      <p class="muted">Save a search and we'll let you know when a matching deal is posted. We check for new deals every hour.${native ? '' : ' Notifications are sent in the ShareDeals Android app.'}</p>
      <form id="alert-form" class="alert-add">
        <input class="input" name="phrase" placeholder="${full ? `You've used all ${max} alerts` : 'e.g. iphone 15, air fryer, lego technic'}" maxlength="60" minlength="2" required ${full ? 'disabled' : ''} aria-label="Search phrase">
        <button class="btn btn-primary" ${full ? 'disabled' : ''}>Add alert</button>
      </form>
      <p class="muted small">${items.length} of ${max} alerts used${full ? '. Delete one to add another.' : ''}</p>
      ${items.length
        ? html`<ul class="alert-list">${items.map(
            (a) => html`<li data-id="${a.id}">
              <div class="alert-view">
                <span class="alert-phrase">${ICONS.bell}${a.phrase}</span>
                <span class="muted small">${a.matches ? `${a.matches} match${a.matches === 1 ? '' : 'es'} so far` : 'No matches yet'}</span>
                <span class="alert-actions">
                  <a class="btn btn-sm" href="/deals?q=${encodeURIComponent(a.phrase)}">See deals</a>
                  <button class="btn btn-sm" data-alert="edit">Edit</button>
                  <button class="btn btn-sm btn-danger" data-alert="delete">Delete</button>
                </span>
              </div>
              <form class="alert-edit" hidden>
                <input class="input" name="phrase" value="${a.phrase}" maxlength="60" minlength="2" required aria-label="Edit alert">
                <button class="btn btn-sm btn-primary">Save</button>
                <button type="button" class="btn btn-sm" data-alert="cancel">Cancel</button>
              </form>
            </li>`,
          )}</ul>`
        : html`<p class="muted">No alerts yet. Add one above, or search for something and tap “Alert me”.</p>`}
    </div>`,
  );
  $('#alert-form').addEventListener('submit', (e) => {
    e.preventDefault();
    createAlert(e.target.phrase.value.trim());
  });
  const list = $('.alert-list');
  list?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-alert]');
    if (!btn) return;
    const li = btn.closest('li');
    const id = li.dataset.id;
    if (btn.dataset.alert === 'edit' || btn.dataset.alert === 'cancel') {
      const editing = btn.dataset.alert === 'edit';
      $('.alert-view', li).hidden = editing;
      $('.alert-edit', li).hidden = !editing;
      if (editing) $('.alert-edit input', li).focus();
    } else if (btn.dataset.alert === 'delete') {
      try {
        await api(`/api/alerts/${id}`, { method: 'DELETE' });
        track('alert_delete');
        toast('Alert deleted');
        renderRoute();
      } catch (err) {
        toast(err.message, 'error');
      }
    }
  });
  list?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const li = e.target.closest('li');
    try {
      await api(`/api/alerts/${li.dataset.id}`, { method: 'PATCH', body: { phrase: e.target.phrase.value.trim() } });
      track('alert_edit');
      toast('Alert updated');
      renderRoute();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

async function savedPage({ query, alive }) {
  if (!state.user) return goLogin();
  const tab = query.get('tab') === 'posts' ? 'posts' : 'saved';
  const data = await api(tab === 'posts' ? '/api/me/deals' : '/api/me/bookmarks');
  if (!alive()) return;
  const tabs = html`<nav class="tabs"><a href="/saved" class="${tab === 'saved' ? 'active' : ''}">Wishlisted deals</a><a href="/saved?tab=posts" class="${tab === 'posts' ? 'active' : ''}">My posts</a></nav>`;
  const body = !data.items.length
    ? tab === 'saved'
      ? emptyState('No saved deals yet', 'Tap ♡ Save on any deal to keep it here.', html`<a class="btn" href="/deals">Browse deals</a>`)
      : emptyState("You haven't posted any deals", 'Found a great price? Share it with the community.', html`<a class="btn btn-primary" href="/submit">Post a deal</a>`)
    : html`<div class="grid">${data.items.map((d) =>
        dealCard(d, {
          extra:
            tab === 'saved'
              ? html`<button class="btn btn-sm" style="position:relative;z-index:2;margin-top:8px" data-action="unbookmark" data-id="${d.id}">Remove</button>`
              : d.status !== 'active'
                ? html`<span class="badge status-removed" style="margin-top:8px;align-self:flex-start">Removed by moderator</span>`
                : '',
        }),
      )}</div>`;
  setPage('Saved', html`<div class="page-head"><h1>Your deals</h1></div>${tabs}${body}`);
}

// ============================================================ pages: auth

function nextUrl(query) {
  const n = query.get('next') || '/';
  return n.startsWith('/') && !n.startsWith('//') ? n : '/';
}

const OAUTH_ERRORS = {
  cancelled: 'Sign-in was cancelled.',
  expired: 'Your sign-in attempt expired. Please try again.',
  no_email: "We couldn't get an email address from that account. Allow email access, or sign up with email below.",
  unverified: "That account's email address isn't verified yet. Verify it with the provider, or sign up with email.",
  banned: 'This account has been banned.',
  unavailable: "That sign-in option isn't available right now.",
  rate_limited: 'Too many attempts. Please wait a few minutes and try again.',
  failed: 'Something went wrong signing you in. Please try again.',
};

/** "Continue with Google / Facebook" buttons for whichever providers the server has configured. */
function socialAuth(query, verb, intent = 'sign_in') {
  const providers = state.oauth || [];
  if (!providers.length) return '';
  const next = encodeURIComponent(nextUrl(query));
  return html`<div class="social-auth">
      ${providers.includes('google')
        ? html`<a class="btn btn-social btn-google" href="/auth/google/start?next=${next}" data-reload data-provider="google" data-auth-method="google" data-auth-intent="${intent}"><svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>${verb} with Google</a>`
        : ''}
      ${providers.includes('facebook')
        ? html`<a class="btn btn-social btn-facebook" href="/auth/facebook/start?next=${next}" data-reload data-provider="facebook" data-auth-method="facebook" data-auth-intent="${intent}"><svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M24 12.07C24 5.41 18.63 0 12 0S0 5.4 0 12.07C0 18.1 4.39 23.1 10.13 24v-8.44H7.08v-3.49h3.05V9.41c0-3.02 1.79-4.69 4.53-4.69 1.31 0 2.68.24 2.68.24v2.97h-1.51c-1.49 0-1.96.93-1.96 1.89v2.26h3.33l-.53 3.49h-2.8V24C19.62 23.1 24 18.1 24 12.07z"/></svg>${verb} with Facebook</a>`
        : ''}
    </div>
    <div class="or-divider"><span>or use email</span></div>`;
}

function showOAuthError(form, query) {
  const msg = OAUTH_ERRORS[query.get('error')];
  if (!msg) return;
  const box = $('.form-error', form);
  box.textContent = msg;
  box.hidden = false;
}

async function loginPage({ query }) {
  if (state.user) return navigate(nextUrl(query), { replace: true });
  setPage(
    'Sign in',
    html`<div class="panel narrow"><h1 style="margin-top:0">Sign in</h1>
      ${nextUrl(query).startsWith('/submit') ? html`<p class="notice info">Create a free account to post your deal: sign in below, or <a href="/register?next=${encodeURIComponent(nextUrl(query))}">join free</a>.</p>` : ''}
      ${socialAuth(query, 'Continue', 'sign_in')}
      <form id="login-form">
        <div class="form-error" hidden></div>
        <div class="field"><label for="l-login">Email or username</label><input id="l-login" name="login" autocomplete="username" required autofocus></div>
        <div class="field"><label for="l-pw">Password</label><input id="l-pw" name="password" type="password" autocomplete="current-password" required>
          <a class="small" href="/forgot-password" style="display:inline-block;margin-top:6px">Forgot password?</a></div>
        <button class="btn btn-primary" style="width:100%">Sign in</button>
      </form>
      <p class="muted small" style="text-align:center">New here? <a href="/register?next=${encodeURIComponent(nextUrl(query))}">Create an account</a></p>
      ${state.demo ? html`<p class="notice info small">Demo accounts (password <code>password123</code>): <code>admin</code>, <code>mod_priya</code>, <code>rahul</code></p>` : ''}
    </div>`,
  );
  authForm('#login-form', '/api/auth/login', query);
  showOAuthError($('#login-form'), query);
}

async function forgotPasswordPage() {
  setPage(
    'Forgot password',
    html`<div class="panel narrow"><h1 style="margin-top:0">Forgot your password?</h1>
      <p class="muted">Enter your account's email and we'll send you a link to choose a new password.</p>
      <form id="forgot-form">
        <div class="form-error" hidden></div>
        <div class="field"><label for="f-email">Email</label><input id="f-email" name="email" type="email" autocomplete="email" required></div>
        <button class="btn btn-primary" style="width:100%">Send reset link</button>
      </form>
      <p class="muted small" style="text-align:center"><a href="/login">Back to sign in</a></p>
    </div>`,
  );
  const form = $('#forgot-form');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = $('.form-error', form);
    const btn = $('button', form);
    errBox.hidden = true;
    btn.disabled = true;
    try {
      const { message } = await api('/api/auth/forgot', { method: 'POST', body: { email: form.email.value } });
      form.outerHTML = String(html`<p class="notice info">${message}</p>`);
    } catch (err) {
      errBox.hidden = false;
      errBox.textContent = err.message;
      btn.disabled = false;
    }
  });
}

async function resetPasswordPage({ query }) {
  const token = query.get('token') || '';
  setPage(
    'Choose a new password',
    html`<div class="panel narrow"><h1 style="margin-top:0">Choose a new password</h1>
      ${token
        ? html`<form id="reset-form">
            <div class="form-error" hidden></div>
            <div class="field"><label for="r-new">New password</label><input id="r-new" name="password" type="password" autocomplete="new-password" minlength="8" required></div>
            <div class="field"><label for="r-confirm">Confirm new password</label><input id="r-confirm" name="confirm" type="password" autocomplete="new-password" minlength="8" required></div>
            <button class="btn btn-primary" style="width:100%">Set new password</button>
          </form>`
        : html`<p class="form-error">This reset link is incomplete. <a href="/forgot-password">Ask for a new one</a>.</p>`}
    </div>`,
  );
  const form = $('#reset-form');
  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = $('.form-error', form);
    const btn = $('button', form);
    errBox.hidden = true;
    if (form.password.value !== form.confirm.value) {
      errBox.hidden = false;
      errBox.textContent = "The passwords don't match";
      return;
    }
    btn.disabled = true;
    try {
      await api('/api/auth/reset', { method: 'POST', body: { token, password: form.password.value } });
      // Keep the token out of browser history once it's used.
      history.replaceState(null, '', '/reset-password');
      state.user = null;
      renderChrome();
      toast('Password changed. Sign in with your new password.');
      navigate('/login', { replace: true });
    } catch (err) {
      errBox.hidden = false;
      errBox.innerHTML = String(html`${err.message} <a href="/forgot-password">Ask for a new link</a>.`);
      btn.disabled = false;
    }
  });
}

async function registerPage({ query }) {
  if (state.user) return navigate(nextUrl(query), { replace: true });
  setPage(
    'Create account',
    html`<div class="panel narrow"><h1 style="margin-top:0">Create your account</h1>
      ${socialAuth(query, 'Sign up', 'sign_up')}
      <form id="reg-form">
        <div class="form-error" hidden></div>
        <div class="field"><label for="r-email">Email</label><input id="r-email" name="email" type="email" autocomplete="email" required autofocus></div>
        <div class="field"><label for="r-handle">Username</label><input id="r-handle" name="handle" autocomplete="username" required minlength="3" maxlength="24" pattern="[A-Za-z0-9_]+">
          <span class="hint">Shown on your deals and comments. Letters, numbers, underscores.</span></div>
        <div class="field"><label for="r-pw">Password</label><input id="r-pw" name="password" type="password" autocomplete="new-password" required minlength="8"></div>
        <button class="btn btn-primary" style="width:100%">Create account</button>
      </form>
      <p class="muted small" style="text-align:center">By creating an account you agree to the <a href="/terms">Terms</a> and <a href="/privacy">Privacy Policy</a>.</p>
      <p class="muted small" style="text-align:center">Already have an account? <a href="/login?next=${encodeURIComponent(nextUrl(query))}">Sign in</a></p>
    </div>`,
  );
  authForm('#reg-form', '/api/auth/register', query);
}

// ============================================================ pages: account, privacy, terms

async function accountPage() {
  if (!state.user) return goLogin();
  const u = state.user;
  setPage(
    'Your account',
    html`<div class="panel narrow"><h1 style="margin-top:0">Your account</h1>
      <p><strong>@${u.handle}</strong><br><span class="muted">${u.email}</span>${u.role !== 'user' ? html` · <span class="badge">${u.role}</span>` : ''}</p>
      <p class="actions" style="margin:16px 0">
        <a class="btn" href="/saved">Saved deals</a>
        <a class="btn" href="/saved?tab=posts">My posts</a>
        <button class="btn" data-action="logout">Sign out</button>
      </p>
      <h2 style="font-size:18px">Appearance</h2>
      <div class="segmented" role="group" aria-label="Theme">${['system', 'light', 'dark'].map(
        (t) => html`<button type="button" data-action="setTheme" data-value="${t}" aria-pressed="${String(getTheme() === t)}">${t === 'system' ? 'System' : t === 'light' ? 'Light' : 'Dark'}</button>`,
      )}</div>
      <p class="muted small">System matches your device's light or dark setting.</p>
      <hr style="border:0;border-top:1px solid var(--border);margin:24px 0">
      <p class="muted small"><a href="/feedback">Send feedback</a> · <a href="/privacy">Privacy Policy</a> · <a href="/terms">Terms</a> · <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a></p>
      <hr style="border:0;border-top:1px solid var(--border);margin:24px 0">
      <h2 style="font-size:18px">Blocked users</h2>
      <div id="blocked-list"><p class="muted small">Loading…</p></div>
      <hr style="border:0;border-top:1px solid var(--border);margin:24px 0">
      <h2 style="font-size:18px">Change password</h2>
      ${u.hasPassword
        ? html`<form id="password-form">
            <div class="form-error" hidden></div>
            <div class="field"><label for="p-current">Current password</label>
              <input id="p-current" name="current" type="password" autocomplete="current-password" required></div>
            <div class="field"><label for="p-new">New password</label>
              <input id="p-new" name="password" type="password" autocomplete="new-password" minlength="8" required></div>
            <div class="field"><label for="p-confirm">Confirm new password</label>
              <input id="p-confirm" name="confirm" type="password" autocomplete="new-password" minlength="8" required></div>
            <button class="btn">Change password</button>
          </form>`
        : html`<p class="muted small">You sign in with Google or Facebook, so there's no password to change.</p>`}
      <p class="muted small">Your username @${u.handle} can't be changed.</p>
      <hr style="border:0;border-top:1px solid var(--border);margin:24px 0">
      <h2 style="font-size:18px">Delete account</h2>
      <p class="muted small">Permanently delete your account and personal data.</p>
      <a class="btn btn-danger" href="/account/delete">Delete account…</a>
    </div>`,
  );
  bindPasswordForm();
  api('/api/blocks')
    .then(({ items }) => {
      const box = $('#blocked-list');
      if (!box) return;
      box.innerHTML = String(
        items.length
          ? html`<ul class="blocked-list">${items.map(
              (b) => html`<li><span>@${b.handle}</span><button class="btn btn-sm" data-action="unblock" data-user-id="${b.id}" data-handle="${b.handle}">Unblock</button></li>`,
            )}</ul>`
          : html`<p class="muted small">You haven't blocked anyone. To block someone, use "Block" on one of their deals or comments.</p>`,
      );
    })
    .catch(() => {});
}

const DELETE_PHRASE = 'DELETE MY ACCOUNT';

function bindPasswordForm() {
  const form = $('#password-form');
  if (!form) return;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = $('.form-error', form);
    const btn = $('button', form);
    errBox.hidden = true;
    if (form.password.value !== form.confirm.value) {
      errBox.hidden = false;
      errBox.textContent = "The new passwords don't match";
      return;
    }
    btn.disabled = true;
    try {
      await api('/api/me/password', { method: 'POST', body: { current: form.current.value, password: form.password.value } });
      form.reset();
      toast('Password changed. Other devices have been signed out.');
    } catch (err) {
      errBox.hidden = false;
      errBox.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });
}

async function deleteAccountPage() {
  if (!state.user) return goLogin();
  const u = state.user;
  setPage(
    'Delete account',
    html`<div class="panel narrow"><h1 style="margin-top:0">Delete your account</h1>
      <p><a href="/account">← Back to your account</a></p>
      <p><strong>This permanently deletes @${u.handle}</strong>: your email, password and sign-in links, comments, votes and saved deals. Deals and store links you posted stay up for the community, credited to "deleted user". <strong>This can't be undone</strong>, and the account can't be recovered.</p>
      ${u.role === 'admin' ? html`<p class="form-error">Admin accounts can't be deleted. Ask another admin to remove your admin role first.</p>` : ''}
      <form id="delete-form">
        <div class="form-error" hidden></div>
        <label class="field" style="display:flex;gap:8px;align-items:flex-start"><input type="checkbox" name="ack" style="width:auto;margin-top:4px">
          <span>I understand my account and personal data will be permanently deleted and can't be restored.</span></label>
        <div class="field"><label for="d-confirm">Type your username <strong>${u.handle}</strong></label>
          <input id="d-confirm" name="confirm" autocomplete="off" autocapitalize="none" spellcheck="false" required></div>
        <div class="field"><label for="d-phrase">Type <strong>${DELETE_PHRASE}</strong></label>
          <input id="d-phrase" name="phrase" autocomplete="off" spellcheck="false" required></div>
        ${u.hasPassword ? html`<div class="field"><label for="d-pw">Your password</label>
          <input id="d-pw" name="password" type="password" autocomplete="current-password" required></div>` : ''}
        <p class="actions"><a class="btn" href="/account">Cancel</a><button class="btn btn-danger" disabled>Permanently delete my account</button></p>
      </form>
    </div>`,
  );
  const form = $('#delete-form');
  const btn = $('button', form);
  const ready = () =>
    form.ack.checked &&
    form.confirm.value.trim().toLowerCase() === u.handle.toLowerCase() &&
    form.phrase.value.trim().toUpperCase() === DELETE_PHRASE &&
    (!form.password || form.password.value.length > 0);
  form.addEventListener('input', () => (btn.disabled = !ready()));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!ready()) return;
    const errBox = $('.form-error', form);
    errBox.hidden = true;
    btn.disabled = true;
    try {
      await api('/api/me', { method: 'DELETE', body: { confirm: form.confirm.value.trim(), phrase: form.phrase.value.trim(), password: form.password?.value || '' } });
      track('delete_account');
      state.user = null;
      renderChrome();
      toast('Your account has been deleted');
      navigate('/', { replace: true });
    } catch (err) {
      errBox.hidden = false;
      errBox.textContent = err.message;
      btn.disabled = !ready();
    }
  });
}

async function feedbackPage({ query }) {
  const u = state.user;
  setPage(
    'Send feedback',
    html`<div class="panel narrow"><h1 style="margin-top:0">Send feedback</h1>
      <p class="muted">Found a bug, have an idea, or want a store added? Tell us. The ShareDeals team reads every message.</p>
      <form id="feedback-form">
        <div class="form-error" hidden></div>
        <div class="field"><label for="f-msg">Your feedback</label>
          <textarea id="f-msg" name="message" rows="6" maxlength="4000" required minlength="3"></textarea></div>
        ${u
          ? html`<p class="muted small">Sent as @${u.handle}. We may reply to ${u.email}.</p>`
          : html`<div class="field"><label for="f-email">Email (optional, if you'd like a reply)</label>
              <input id="f-email" name="email" type="email" autocomplete="email" maxlength="200"></div>`}
        <button class="btn btn-primary">Send feedback</button>
      </form>
    </div>`,
  );
  const form = $('#feedback-form');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = $('.form-error', form);
    const btn = $('button', form);
    errBox.hidden = true;
    btn.disabled = true;
    try {
      await api('/api/feedback', {
        method: 'POST',
        body: { message: form.message.value, email: form.email?.value || '', page: query.get('from') || document.referrer || '', platform: native ? 'android' : 'web' },
      });
      track('send_feedback');
      $('#app .panel').innerHTML = String(html`<h1 style="margin-top:0">Thanks!</h1><p>Your feedback has been sent.</p><p><a class="btn" href="/">Back to deals</a></p>`);
    } catch (err) {
      errBox.hidden = false;
      errBox.textContent = err.message;
      btn.disabled = false;
    }
  });
}

const legalPage = (title, updated, body) =>
  setPage(title, html`<article class="panel legal"><h1 style="margin-top:0">${title}</h1><p class="muted small">Last updated ${updated}</p>${body}</article>`);

async function privacyPage() {
  legalPage(
    'Privacy Policy',
    '4 November 2026',
    html`
    <p>ShareDeals.in ("ShareDeals", "we") is a community site and Android app where people in India share and discuss deals from online stores. This policy explains what we collect and why, in line with India's Digital Personal Data Protection Act, 2023.</p>
    <h2>What we collect</h2>
    <ul>
      <li><strong>Account details:</strong> email address, username, and a securely hashed password. If you sign in with Google or Facebook, we receive your name, email address and an account identifier from them.</li>
      <li><strong>What you post and do:</strong> deals and store links, prices, comments, votes, saved deals, reports, feedback you send, and the people you block.</li>
      <li><strong>Pages you view:</strong> when you're signed in, we record which deal, category and store pages you open, and when. We use this to personalise "For You" and to decide which new deals to tell you about.</li>
      <li><strong>Alerts:</strong> the search phrases you save as alerts (up to 10), and which new deals have matched them.</li>
      <li><strong>Notifications (Android app):</strong> if you allow notifications, a notification token for your device from Google Firebase Cloud Messaging, linked to your account, and a record of the notifications we've sent you.</li>
      <li><strong>Usage and device data:</strong> we use Google Analytics, which sets cookies and collects pages visited, searches, interactions (including notifications opened), device and browser type, and approximate location. Our servers also see your IP address, used for security and to limit abuse.</li>
    </ul>
    <h2>How we use it</h2>
    <ul>
      <li>To run your account and show your posts, comments and votes.</li>
      <li>To rank and personalise deals, based on what you vote on, save and view.</li>
      <li>To send the notifications you've chosen in the Android app: new deals that match your alerts or your interests (at most 6 a day for interest-based ones). You can turn notifications off at any time in your phone's settings, or by deleting your alerts.</li>
      <li>To send account emails, such as password reset links.</li>
      <li>To hide content from people you've blocked.</li>
      <li>To keep the community safe: moderation, fraud and abuse prevention.</li>
      <li>To understand how the service is used so we can improve it.</li>
    </ul>
    <p>We do not sell your personal data.</p>
    <h2>Who we share it with</h2>
    <ul>
      <li><strong>Service providers</strong> who process data on our behalf: Railway (hosting and database), Google Analytics (usage statistics), Google Firebase Cloud Messaging (delivering notifications), and Zoho ZeptoMail (sending account emails).</li>
      <li><strong>Sign-in providers:</strong> Google or Facebook, if you choose to sign in with them.</li>
      <li><strong>Everyone:</strong> your username and everything you post are public.</li>
      <li><strong>Stores:</strong> when you open a deal, you go to that store's website or app, and its own privacy policy applies. Some store links, such as Amazon's, carry our affiliate tag so the store knows the visit came from ShareDeals; we don't send them your account details.</li>
    </ul>
    <h2>How long we keep it</h2>
    <p>We keep account data while your account exists. Page views are deleted after 60 days. When you delete your account, we delete your email, password, sign-in links, comments, votes, saved deals, viewing history, alerts, notification tokens, block list, feedback and reports. Deals and store links you posted stay up, credited to an anonymous "deleted user". Server logs are kept for a limited time for security.</p>
    <h2>Your rights</h2>
    <p>You can see and correct your information, and delete your account at any time from <a href="/account">Your account</a> (see <a href="/delete-account">how to delete your account</a>). You can also ask us for a summary of your data, a correction or erasure, or raise a grievance, by emailing <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>. We respond within 30 days.</p>
    <h2>Children</h2>
    <p>ShareDeals is not intended for anyone under 18.</p>
    <h2>Changes</h2>
    <p>We'll update this page if this policy changes, and change the date above.</p>
    <h2>Contact</h2>
    <p>Email <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>.</p>`,
  );
}

async function termsPage() {
  legalPage(
    'Terms of Use',
    '2 November 2026',
    html`
    <p>By using ShareDeals.in or the ShareDeals app, you agree to these terms.</p>
    <h2>Your account</h2>
    <p>You must be 18 or older. Keep your sign-in details safe; you're responsible for what is posted from your account.</p>
    <h2>Posting deals and comments</h2>
    <p>Post genuine deals from the approved stores, with accurate prices. You keep ownership of what you post, and you let ShareDeals display it on the site and in the app.</p>
    <p>Do not post:</p>
    <ul>
      <li>spam or misleading prices</li>
      <li>abusive, hateful, sexual or illegal content</li>
      <li>other people's personal information</li>
      <li>malware, or links that don't lead to the product</li>
    </ul>
    <h2>Moderation</h2>
    <p>Anyone can report a deal, store link or comment. Moderators may edit, merge or remove content, and suspend or ban accounts that break these terms.</p>
    <h2>Deals and stores</h2>
    <p>Deals are posted by the community. Prices and availability change, and purchases happen on the store's own site under its terms. ShareDeals isn't responsible for products, prices or orders. Some links may earn ShareDeals or the poster a commission.</p>
    <h2>Changes and contact</h2>
    <p>We may update these terms and will change the date above. Questions: <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>.</p>`,
  );
}

async function deleteAccountInfoPage() {
  legalPage(
    'Delete your ShareDeals account',
    '2 November 2026',
    html`
    <p>You can delete your ShareDeals account and its data at any time, on the website or in the Android app:</p>
    <ol>
      <li>Sign in, then open <a href="/account"><strong>Your account</strong></a>. In the app, tap <strong>Account</strong> in the bottom bar.</li>
      <li>Under <strong>Delete account</strong>, tap <strong>Delete account…</strong>. On the next page, confirm by ticking the box and typing your username, <strong>DELETE MY ACCOUNT</strong> and your password, then tap <strong>Permanently delete my account</strong>.</li>
    </ol>
    <p><strong>Deleted straight away:</strong> your email address, password, Google/Facebook sign-in links, sessions, comments, votes, saved deals, viewing history, alerts, notification tokens, block list, feedback and reports.</p>
    <p><strong>Kept:</strong> deals and store links you posted stay visible for the community, credited to an anonymous "deleted user", with nothing linking them to you. Security logs are kept for a limited time.</p>
    <p>Can't sign in? Email <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> from your account's email address and we'll delete it within 30 days.</p>`,
  );
}

function authForm(sel, endpoint, query) {
  const form = $(sel);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = $('.form-error', form);
    const btn = $('button', form);
    btn.disabled = true;
    // The attempt, not the outcome: the success event below only fires for people who get in.
    track('sign_in_click', { method: 'email', intent: endpoint.endsWith('/register') ? 'sign_up' : 'sign_in' });
    try {
      const { user } = await api(endpoint, { method: 'POST', body: Object.fromEntries(new FormData(form)) });
      state.user = user;
      renderChrome();
      if (user.role !== 'user') window.gtag?.('set', { traffic_type: 'internal' });
      track(endpoint.endsWith('/register') ? 'sign_up' : 'login', { method: 'email' });
      setupDealAlerts();
      toast(`Welcome, @${user.handle}!`);
      navigate(nextUrl(query), { replace: true });
    } catch (err) {
      errBox.hidden = false;
      errBox.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });
}

// ============================================================ pages: Admin Mode (§15)

const ADMIN_TABS = [
  ['reports', 'Reports', false],
  ['expiry', 'Expired deals', false],
  ['deals', 'Deals', false],
  ['comments', 'Comments', false],
  ['users', 'Users & roles', true],
  ['categories', 'Categories', true],
  ['blocked', 'Blocked words', true],
  ['stores', 'Stores', true],
  ['feedback', 'Feedback', false],
  ['audit', 'Audit log', false],
];

async function adminPage({ params, query, alive }) {
  if (!state.user) return goLogin();
  if (!isMod()) {
    return setPage('Admin', emptyState('Moderators only', 'Admin Mode is available to Moderators and Admins.', html`<a class="btn" href="/">Back to home</a>`));
  }
  const tab = ADMIN_TABS.some(([k, , adminOnly]) => k === params[0] && (!adminOnly || isAdmin())) ? params[0] : 'reports';
  const summary = await api('/api/admin/summary');
  if (!alive()) return;
  const shell = (content) =>
    setPage(
      'Admin Mode',
      html`<div class="page-head"><h1>Admin Mode</h1><span class="badge role-${state.user.role}">${state.user.role}</span></div>
      <p class="notice admin-mobile-note">Admin Mode is designed for desktop browsers — some tables may be cramped on small screens.</p>
      ${isAdmin() ? html`<div class="panel" id="adm-monitor" style="margin:0 0 16px">
        <h2 style="margin:0 0 6px;font-size:16px">SEO monitor</h2>
        <p class="small muted" style="margin:0 0 10px">Runs one monitor job now, in the background. It uses the same Google token as the daily run, and the result appears in the Railway logs as a [monitor] line. A job takes a few minutes.</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn" data-monitor-job="ga4">Run GA4</button>
          <button class="btn" data-monitor-job="gsc">Run Search Console</button>
          <button class="btn" data-monitor-job="crawl">Run deal crawl</button>
        </div>
      </div>` : ''}
      <div class="admin">
        <nav class="admin-nav" aria-label="Admin sections">
          ${ADMIN_TABS.filter(([, , adminOnly]) => !adminOnly || isAdmin()).map(
            ([k, label]) =>
              html`<a href="/admin/${k}" class="${k === tab ? 'active' : ''}">${label}${k === 'reports' && summary.openReports ? html`<span class="count">${summary.openReports}</span>` : ''}${k === 'expiry' && summary.expiryReviews ? html`<span class="count">${summary.expiryReviews}</span>` : ''}${k === 'feedback' && summary.newFeedback ? html`<span class="count">${summary.newFeedback}</span>` : ''}</a>`,
          )}
        </nav>
        <div id="admin-body">${content}</div>
      </div>`,
    );
  const reload = () => renderRoute();
  const handlers = { reports: adminReports, expiry: adminExpiry, deals: adminDeals, comments: adminComments, users: adminUsers, categories: adminCategories, blocked: adminBlocked, stores: adminStores, feedback: adminFeedback, audit: adminAudit };
  await handlers[tab]({ shell, query, alive, reload, summary });
}

async function startMonitorJob(job, btn) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Starting…';
  try {
    await api('/api/admin/monitor/run', { method: 'POST', body: { job } });
    toast(`${job} started. Watch the Railway logs for the [monitor] line.`);
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

async function modAction(fn, successMsg, reload) {
  try {
    await fn();
    toast(successMsg);
    reload();
  } catch (err) {
    toast(err.message, 'error');
  }
}

function bindAdminActions(root, map) {
  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-adm]');
    if (b && map[b.dataset.adm]) {
      e.preventDefault();
      // Every admin action reports its own failure: a click that throws or rejects used to vanish
      // silently, which reads as a button that does nothing.
      const failed = (err) => toast((err && err.message) || 'That did not work', 'error');
      try {
        const r = map[b.dataset.adm](b.dataset);
        if (r && typeof r.catch === 'function') r.catch(failed);
      } catch (err) {
        failed(err);
      }
    }
  });
}

async function removeDeal(id, reload) {
  const reason = await askReason({ title: 'Remove this deal?', confirm: 'Remove deal', danger: true, placeholderText: 'e.g. Expired, spam, misleading price' });
  if (reason === null) return;
  await modAction(() => api(`/api/admin/deals/${id}/remove`, { method: 'POST', body: { reason } }), 'Deal removed', reload);
}

async function removeComment(id, reload) {
  const reason = await askReason({ title: 'Remove this comment?', confirm: 'Remove comment', danger: true, placeholderText: 'e.g. Harassment, spam' });
  if (reason === null) return;
  await modAction(() => api(`/api/admin/comments/${id}/remove`, { method: 'POST', body: { reason } }), 'Comment removed', reload);
}

async function adminReports({ shell, alive, reload, summary }) {
  const { items } = await api('/api/admin/reports');
  if (!alive()) return;
  const stats = html`<div class="stats">
    <div class="stat"><div class="muted small">Open reports</div><div class="n">${summary.openReports}</div></div>
    <div class="stat"><div class="muted small">Active deals</div><div class="n">${summary.activeDeals}</div></div>
    <div class="stat"><div class="muted small">Posted (24h)</div><div class="n">${summary.dealsToday}</div></div>
    <div class="stat"><div class="muted small">Users</div><div class="n">${summary.users}</div></div>
  </div>`;
  const card = (r) => {
    if (r.targetType === 'deal') {
      const d = r.deal;
      return html`<div class="report-card">
        <img class="thumb" ${productImg(d?.imageUrl, 80, d?.store)} data-label="${d?.store || ''}" alt="">
        <div class="grow">
          <div class="small muted">Deal · ${r.count} report${r.count > 1 ? 's' : ''} · last ${timeAgo(r.lastAt)}</div>
          <a class="cell-title" href="${dealPath({ id: r.targetId, title: d?.title })}" target="_blank" rel="noopener">${d?.title || `Deal #${r.targetId}`}</a>
          <div class="small muted">${d ? html`${d.store} · ${money(d.price)} · score ${d.score} · by @${d.poster.handle}` : ''}</div>
          <div class="reasons">${r.reasons.map((x) => html`<span class="badge">${x}</span>`)}</div>
        </div>
        <div style="display:flex;flex-direction:column;gap:6px">
          ${d?.status === 'active' ? html`<button class="btn btn-sm btn-danger" data-adm="removeDeal" data-id="${r.targetId}">Remove deal</button>` : html`<span class="badge status-removed">Already removed</span>`}
          <button class="btn btn-sm" data-adm="dismiss" data-type="deal" data-id="${r.targetId}">Dismiss</button>
        </div>
      </div>`;
    }
    const c = r.comment;
    return html`<div class="report-card">
      <div class="grow">
        <div class="small muted">Comment by @${c?.author} · ${r.count} report${r.count > 1 ? 's' : ''} · last ${timeAgo(r.lastAt)} · <a href="/deals/${c?.dealId}" target="_blank" rel="noopener">view deal</a></div>
        <div class="quote">${c?.body}</div>
        <div class="reasons">${r.reasons.map((x) => html`<span class="badge">${x}</span>`)}</div>
      </div>
      <div style="display:flex;flex-direction:column;gap:6px">
        ${c?.status === 'visible' ? html`<button class="btn btn-sm btn-danger" data-adm="removeComment" data-id="${r.targetId}">Remove comment</button>` : html`<span class="badge status-removed">Already removed</span>`}
        ${isAdmin() && c && c.authorRole === 'user'
          ? c.authorStatus === 'banned'
            ? html`<span class="badge status-removed">@${c.author} banned</span>`
            : html`<button class="btn btn-sm btn-danger" data-adm="banUser" data-id="${c.authorId}" data-handle="${c.author}">Ban @${c.author}</button>`
          : ''}
        <button class="btn btn-sm" data-adm="dismiss" data-type="comment" data-id="${r.targetId}">Dismiss</button>
      </div>
    </div>`;
  };
  shell(html`${stats}<h2 style="margin-top:0;font-size:18px">Flagged content</h2>${items.length ? items.map(card) : emptyState('All clear', 'No open reports right now.')}`);
  bindAdminActions($('#admin-body'), {
    removeDeal: ({ id }) => removeDeal(id, reload),
    removeComment: ({ id }) => removeComment(id, reload),
    banUser: async ({ id, handle }) => {
      const reason = await askReason({ title: `Ban @${handle}?`, label: 'Reason', confirm: 'Ban user', danger: true, placeholderText: 'e.g. Repeated abusive comments' });
      if (reason === null) return;
      modAction(() => api(`/api/admin/users/${id}/status`, { method: 'POST', body: { status: 'banned', reason } }), `@${handle} banned`, reload);
    },
    dismiss: ({ type, id }) => modAction(() => api('/api/admin/reports/dismiss', { method: 'POST', body: { targetType: type, targetId: Number(id) } }), 'Reports dismissed', reload),
  });
}

function adminToolbar(query, statuses, placeholderText) {
  return html`<form class="toolbar" id="adm-filter">
    <input class="input" name="q" type="search" placeholder="${placeholderText}" value="${query.get('q') || ''}">
    ${statuses ? html`<select class="input" name="status">${statuses.map(([v, l]) => html`<option value="${v}" ${query.get('status') === v || (!query.get('status') && !v) ? 'selected' : ''}>${l}</option>`)}</select>` : ''}
    <button class="btn">Filter</button>
  </form>`;
}

function bindToolbar() {
  const f = $('#adm-filter');
  const go = () => {
    const p = new URLSearchParams();
    for (const [k, v] of new FormData(f)) if (v) p.set(k, v);
    const sort = new URLSearchParams(location.search).get('sort');
    if (sort) p.set('sort', sort);
    navigate(`${location.pathname}${p.toString() ? `?${p}` : ''}`, { replace: true });
  };
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    go();
  });
  $('select', f)?.addEventListener('change', go);
}

async function adminExpiry({ shell, query, alive, reload, summary }) {
  const expired = query.get('status') === 'expired';
  const { items } = await api(`/api/admin/expiry${expired ? '?status=expired' : ''}`);
  if (!alive()) return;
  const votes = (d) => html`${d.expiredVotes} ${d.expiredVotes === 1 ? 'person' : 'people'} said expired`;
  const how = (d) => (d.expiredByPoster ? `Marked by the poster, @${d.expiredBy}` : d.expiredBy ? `Decided by @${d.expiredBy}` : 'Expired automatically by votes');
  const card = (d) => html`<div class="report-card">
    <img class="thumb" ${productImg(d.imageUrl, 80, d.store)} data-label="${d.store}" alt="">
    <div class="grow">
      <div class="small muted">${expired ? html`${how(d)} · ${timeAgo(d.expiredAt)}${d.expiredVotes ? html` · ${votes(d)}` : ''}` : html`${votes(d)} · last ${timeAgo(d.lastVoteAt)}`}</div>
      <a class="cell-title" href="${dealPath(d)}" target="_blank" rel="noopener">${d.title}</a>
      <div class="small muted">Posted by @${d.poster.handle} · ${timeAgo(d.createdAt)}</div>
      ${(d.offers || []).map(
        (o) => html`<div class="small">${money(o.price)}${o.fullPrice ? html` (MRP ${money(o.fullPrice)})` : ''} on ${o.store} · <a href="${o.url}" target="_blank" rel="noopener noreferrer nofollow">Check price ↗</a></div>`,
      )}
    </div>
    <div style="display:flex;flex-direction:column;gap:6px">
      ${expired ? '' : html`<button class="btn btn-sm btn-danger" data-adm="expire" data-id="${d.id}">Deal has expired</button>`}
      <button class="btn btn-sm" data-adm="keep" data-id="${d.id}">${expired ? 'Bring back: still live' : 'Still live'}</button>
    </div>
  </div>`;
  shell(html`<div class="actions" style="margin-top:0">
      <a class="btn ${expired ? '' : 'btn-primary'}" href="/admin/expiry">To review${summary.expiryReviews ? ` (${summary.expiryReviews})` : ''}</a>
      <a class="btn ${expired ? 'btn-primary' : ''}" href="/admin/expiry?status=expired">Expired</a>
    </div>
    ${items.length
      ? items.map(card)
      : expired
        ? emptyState('No expired deals', 'Deals you or the community expire will show here.')
        : emptyState('All clear', 'No deals waiting for a price check.')}`);
  const decide = (id, value, msg) => modAction(() => api(`/api/deals/${id}/expired`, { method: 'POST', body: { expired: value } }), msg, reload);
  bindAdminActions($('#admin-body'), {
    expire: ({ id }) => decide(id, true, 'Deal marked as expired'),
    keep: ({ id }) => decide(id, false, 'Deal is live'),
  });
}

async function adminDeals({ shell, query, alive, reload }) {
  const sort = query.get('sort') === 'asc' ? 'asc' : 'desc';
  const p = new URLSearchParams({ q: query.get('q') || '', status: query.get('status') || '', sort });
  const { items } = await api(`/api/admin/deals?${p}`);
  const flipped = new URLSearchParams(query);
  if (sort === 'asc') flipped.delete('sort');
  else flipped.set('sort', 'asc');
  if (!alive()) return;
  shell(html`${adminToolbar(query, [['', 'All statuses'], ['active', 'Active'], ['removed', 'Removed']], 'Search title, store, or poster')}
    <div class="table-wrap"><table>
      <thead><tr><th>Deal</th><th>Store</th><th>Poster</th><th class="num">Score</th><th>Status</th><th><a class="th-sort" href="${location.pathname}${flipped.toString() ? `?${flipped}` : ''}" title="${sort === 'asc' ? 'Oldest first' : 'Newest first'}">Posted ${sort === 'asc' ? '▲' : '▼'}</a></th><th></th></tr></thead>
      <tbody>${items.map(
        (d) => html`<tr>
          <td><a class="cell-title" href="${dealPath(d)}" target="_blank" rel="noopener">${d.title}</a></td>
          <td>${d.store}</td><td>@${d.poster.handle}</td><td class="num">${d.score}</td>
          <td><span class="badge status-${d.status}">${d.status}</span></td>
          <td title="${fullDate(d.createdAt)}">${timeAgo(d.createdAt)}</td>
          <td class="actions-cell">${
            d.status === 'active'
              ? html`<button class="btn btn-sm btn-danger" data-adm="remove" data-id="${d.id}">Remove</button>`
              : html`<button class="btn btn-sm" data-adm="restore" data-id="${d.id}">Restore</button>`
          }</td>
        </tr>`,
      )}</tbody>
    </table>${items.length ? '' : emptyState('No deals match', '')}</div>`);
  bindToolbar();
  bindAdminActions($('#admin-body'), {
    remove: ({ id }) => removeDeal(id, reload),
    restore: async ({ id }) => {
      const reason = await askReason({ title: 'Restore this deal?', confirm: 'Restore', required: false });
      if (reason !== null) modAction(() => api(`/api/admin/deals/${id}/restore`, { method: 'POST', body: { reason } }), 'Deal restored', reload);
    },
  });
}

async function adminComments({ shell, query, alive, reload }) {
  const p = new URLSearchParams({ q: query.get('q') || '', status: query.get('status') || '' });
  const { items } = await api(`/api/admin/comments?${p}`);
  if (!alive()) return;
  shell(html`${adminToolbar(query, [['', 'All statuses'], ['visible', 'Visible'], ['removed', 'Removed']], 'Search text or author')}
    <div class="table-wrap"><table>
      <thead><tr><th>Comment</th><th>Author</th><th>On deal</th><th>Status</th><th>Posted</th><th></th></tr></thead>
      <tbody>${items.map(
        (c) => html`<tr>
          <td style="max-width:360px"><div class="quote" style="margin:0">${c.body}</div></td>
          <td>@${c.author}</td>
          <td><a class="cell-title" href="${dealPath({ id: c.dealId, title: c.dealTitle })}" target="_blank" rel="noopener">${c.dealTitle}</a></td>
          <td><span class="badge status-${c.status === 'visible' ? 'active' : 'removed'}">${c.status}</span></td>
          <td title="${fullDate(c.createdAt)}">${timeAgo(c.createdAt)}</td>
          <td class="actions-cell">${
            c.status === 'visible'
              ? html`<button class="btn btn-sm btn-danger" data-adm="remove" data-id="${c.id}">Remove</button>`
              : html`<button class="btn btn-sm" data-adm="restore" data-id="${c.id}">Restore</button>`
          }</td>
        </tr>`,
      )}</tbody>
    </table>${items.length ? '' : emptyState('No comments match', '')}</div>`);
  bindToolbar();
  bindAdminActions($('#admin-body'), {
    remove: ({ id }) => removeComment(id, reload),
    restore: ({ id }) => modAction(() => api(`/api/admin/comments/${id}/restore`, { method: 'POST', body: {} }), 'Comment restored', reload),
  });
}

async function adminUsers({ shell, query, alive, reload }) {
  const { items } = await api(`/api/admin/users?${new URLSearchParams({ q: query.get('q') || '' })}`);
  if (!alive()) return;
  const userActions = (u) => {
    if (u.role === 'admin' || u.id === state.user.id) return html`<span class="muted small">—</span>`;
    return html`
      ${u.role === 'user' ? html`<button class="btn btn-sm" data-adm="role" data-id="${u.id}" data-role="moderator" data-handle="${u.handle}">Make moderator</button>` : html`<button class="btn btn-sm" data-adm="role" data-id="${u.id}" data-role="user" data-handle="${u.handle}">Demote to user</button>`}
      ${u.status === 'active' ? html`<button class="btn btn-sm" data-adm="status" data-id="${u.id}" data-status="suspended" data-handle="${u.handle}">Suspend</button>` : html`<button class="btn btn-sm" data-adm="status" data-id="${u.id}" data-status="active" data-handle="${u.handle}">Reinstate</button>`}
      ${u.status !== 'banned' ? html`<button class="btn btn-sm btn-danger" data-adm="status" data-id="${u.id}" data-status="banned" data-handle="${u.handle}">Ban</button>` : ''}`;
  };
  shell(html`${adminToolbar(query, null, 'Search username or email')}
    <div class="table-wrap"><table>
      <thead><tr><th>User</th><th>Email</th><th>Role</th><th>Status</th><th class="num">Deals</th><th class="num">Removed</th><th class="num">Comments</th><th>Joined</th><th></th></tr></thead>
      <tbody>${items.map(
        (u) => html`<tr>
          <td><strong>@${u.handle}</strong></td><td>${u.email}</td>
          <td><span class="badge role-${u.role}">${u.role}</span></td>
          <td><span class="badge status-${u.status}">${u.status}</span></td>
          <td class="num">${u.dealCount}</td><td class="num">${u.removedCount}</td><td class="num">${u.commentCount}</td>
          <td>${new Date(u.createdAt).toLocaleDateString('en-IN')}</td>
          <td class="actions-cell">${userActions(u)}</td>
        </tr>`,
      )}</tbody>
    </table></div>
    <p class="muted small">Suspended users can browse but not post, vote, or comment. Banned users are signed out and cannot sign in.</p>`);
  bindToolbar();
  bindAdminActions($('#admin-body'), {
    role: async ({ id, role, handle }) => {
      const reason = await askReason({ title: role === 'moderator' ? `Promote @${handle} to Moderator?` : `Demote @${handle} to User?`, confirm: role === 'moderator' ? 'Promote' : 'Demote', required: false });
      if (reason !== null) modAction(() => api(`/api/admin/users/${id}/role`, { method: 'POST', body: { role, reason } }), 'Role updated', reload);
    },
    status: async ({ id, status, handle }) => {
      const titles = { suspended: `Suspend @${handle}?`, banned: `Ban @${handle}?`, active: `Reinstate @${handle}?` };
      const reason = await askReason({ title: titles[status], confirm: status === 'active' ? 'Reinstate' : status === 'banned' ? 'Ban user' : 'Suspend', danger: status !== 'active', required: status !== 'active' });
      if (reason !== null) modAction(() => api(`/api/admin/users/${id}/status`, { method: 'POST', body: { status, reason } }), 'Account updated', reload);
    },
  });
}

async function adminCategories({ shell, alive, reload }) {
  const { items } = await api('/api/admin/categories');
  if (!alive()) return;
  shell(html`<form class="toolbar" id="cat-add"><input class="input" name="name" placeholder="New category name" maxlength="40" required><button class="btn btn-primary">Add category</button></form>
    <div class="table-wrap"><table>
      <thead><tr><th>Name</th><th class="num">Active deals</th><th>Status</th><th></th></tr></thead>
      <tbody>${items.map(
        (c) => html`<tr>
          <td><form class="toolbar" style="margin:0" data-rename="${c.id}"><input class="input" name="name" value="${c.name}" maxlength="40" required><button class="btn btn-sm">Rename</button></form></td>
          <td class="num">${c.dealCount}</td>
          <td><span class="badge status-${c.active ? 'active' : 'removed'}">${c.active ? 'Active' : 'Hidden'}</span></td>
          <td class="actions-cell"><button class="btn btn-sm" data-adm="toggle" data-id="${c.id}" data-active="${c.active ? '0' : '1'}">${c.active ? 'Hide' : 'Show'}</button></td>
        </tr>`,
      )}</tbody>
    </table></div>
    <p class="muted small">Hidden categories can't be chosen for new deals; existing deals keep their category.</p>`);
  const refreshMeta = async () => {
    const meta = await api('/api/meta');
    state.categories = meta.categories;
    reload();
  };
  $('#cat-add').addEventListener('submit', (e) => {
    e.preventDefault();
    modAction(() => api('/api/admin/categories', { method: 'POST', body: { name: e.target.elements.namedItem('name').value } }), 'Category added', refreshMeta);
  });
  for (const f of $$('[data-rename]')) {
    f.addEventListener('submit', (e) => {
      e.preventDefault();
      modAction(() => api(`/api/admin/categories/${f.dataset.rename}`, { method: 'PATCH', body: { name: f.elements.namedItem('name').value } }), 'Category renamed', refreshMeta);
    });
  }
  bindAdminActions($('#admin-body'), {
    toggle: ({ id, active }) => modAction(() => api(`/api/admin/categories/${id}`, { method: 'PATCH', body: { active: active === '1' } }), 'Category updated', refreshMeta),
  });
}

async function adminBlocked({ shell, alive, reload }) {
  const { items } = await api('/api/admin/blocked-terms');
  if (!alive()) return;
  const table = (kind, empty) => {
    const rows = items.filter((t) => t.kind === kind);
    return rows.length
      ? html`<div class="table-wrap"><table>
          <thead><tr><th>${kind === 'block' ? 'Blocked word or phrase' : 'Allowed phrase'}</th><th>Added by</th><th></th></tr></thead>
          <tbody>${rows.map(
            (t) => html`<tr>
              <td><strong>${t.term}</strong></td>
              <td class="muted small">${t.by ? `@${t.by}` : 'Default list'}</td>
              <td class="actions-cell"><button class="btn btn-sm" data-adm="remove" data-id="${t.id}" data-term="${t.term}">Remove</button></td>
            </tr>`,
          )}</tbody>
        </table></div>`
      : html`<p class="muted">${empty}</p>`;
  };
  shell(html`<p class="muted" style="margin-top:0">Deals and store links whose title, details, note or link contain a blocked word can't be posted or edited in. There's no review: the poster sees a message that the product isn't allowed. Words match whole words, plurals included ("pistol" also blocks "pistols"). Deals already on the site aren't changed.</p>
    <form class="toolbar" id="term-add">
      <input class="input" name="term" placeholder="Word or phrase, e.g. pepper spray" minlength="2" maxlength="60" required>
      <select class="input" name="kind" aria-label="Type">
        <option value="block">Block</option>
        <option value="allow">Allow (exception)</option>
      </select>
      <button class="btn btn-primary">Add</button>
    </form>
    <form class="toolbar" id="term-test">
      <input class="input" name="text" placeholder="Test a product title, e.g. Lifelong massage gun" maxlength="2000" required>
      <button class="btn">Test</button>
      <span id="term-test-result" class="small" role="status"></span>
    </form>
    <h2 style="font-size:17px;margin:20px 0 8px">Blocked (${items.filter((t) => t.kind === 'block').length})</h2>
    ${table('block', 'Nothing is blocked.')}
    <h2 style="font-size:17px;margin:20px 0 8px">Allowed exceptions (${items.filter((t) => t.kind === 'allow').length})</h2>
    <p class="muted small" style="margin-top:0">Phrases that are fine even though they contain a blocked word, e.g. "massage gun" or "glue gun" while "gun" is blocked.</p>
    ${table('allow', 'No exceptions.')}`);
  $('#term-add').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target.elements;
    modAction(() => api('/api/admin/blocked-terms', { method: 'POST', body: { term: f.namedItem('term').value, kind: f.namedItem('kind').value } }), f.namedItem('kind').value === 'allow' ? 'Exception added' : 'Word blocked', reload);
  });
  $('#term-test').addEventListener('submit', async (e) => {
    e.preventDefault();
    const out = $('#term-test-result');
    try {
      const { blockedBy } = await api('/api/admin/blocked-terms/test', { method: 'POST', body: { text: e.target.elements.namedItem('text').value } });
      out.textContent = blockedBy ? `Blocked (matches "${blockedBy}")` : 'Allowed';
      out.style.color = blockedBy ? 'var(--danger)' : 'var(--price)';
    } catch (err) {
      out.textContent = err.message;
    }
  });
  bindAdminActions($('#admin-body'), {
    remove: ({ id }) => modAction(() => api(`/api/admin/blocked-terms/${id}`, { method: 'DELETE' }), 'Removed from the list', reload),
  });
}

async function adminStores({ shell, alive, reload }) {
  const { builtIn, items } = await api('/api/admin/stores');
  if (!alive()) return;
  shell(html`<p class="muted" style="margin-top:0">Deals can be posted only from these websites. Add a site to allow deals on it, for example a subscription or app sale like Chess.com Premium. Subdomains are included (adding chess.com also allows www.chess.com). Removing a site stops new deals from it; deals already posted stay up.</p>
    <form class="toolbar" id="store-add">
      <input class="input" name="domain" placeholder="Website, e.g. chess.com" maxlength="200" required>
      <input class="input" name="name" placeholder="Name shown, e.g. Chess.com" minlength="2" maxlength="40" required>
      <button class="btn btn-primary">Add store</button>
    </form>
    <h2 style="font-size:17px;margin:20px 0 8px">Added by admins (${items.length})</h2>
    ${items.length
      ? html`<div class="table-wrap"><table>
          <thead><tr><th>Store</th><th>Website</th><th>Added by</th><th></th></tr></thead>
          <tbody>${items.map(
            (s) => html`<tr>
              <td><strong>${s.name}</strong></td>
              <td>${s.domain}</td>
              <td class="muted small">${s.by ? `@${s.by}` : 'Default list'}</td>
              <td class="actions-cell"><button class="btn btn-sm" data-adm="remove" data-id="${s.id}">Remove</button></td>
            </tr>`,
          )}</tbody>
        </table></div>`
      : html`<p class="muted">No extra stores yet.</p>`}
    <h2 style="font-size:17px;margin:20px 0 8px">Built in (${builtIn.length})</h2>
    <p class="muted small" style="margin-top:0">${builtIn.map((s) => `${s.name} (${s.domain})`).join(', ')}</p>`);
  $('#store-add').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target.elements;
    modAction(() => api('/api/admin/stores', { method: 'POST', body: { domain: f.namedItem('domain').value, name: f.namedItem('name').value } }), 'Store added', reload);
  });
  bindAdminActions($('#admin-body'), {
    remove: ({ id }) => modAction(() => api(`/api/admin/stores/${id}`, { method: 'DELETE' }), 'Store removed', reload),
  });
}

async function adminFeedback({ shell, query, alive, reload }) {
  const page = Number(query.get('page')) || 1;
  const status = query.get('status') || 'new';
  const p = new URLSearchParams({ status: status === 'all' ? '' : status, page });
  const data = await api(`/api/admin/feedback?${p}`);
  if (!alive()) return;
  const link = (params) => `/admin/feedback?${new URLSearchParams({ status, ...params })}`;
  shell(html`<form class="toolbar" id="adm-filter">
      <select class="input" name="status">${[['new', 'New'], ['done', 'Done'], ['all', 'All']].map(([v, l]) => html`<option value="${v}" ${status === v ? 'selected' : ''}>${l}</option>`)}</select>
    </form>
    <div class="table-wrap"><table>
      <thead><tr><th>When</th><th>From</th><th>Feedback</th><th>Where</th><th></th></tr></thead>
      <tbody>${data.items.map(
        (f) => html`<tr>
          <td title="${fullDate(f.createdAt)}">${timeAgo(f.createdAt)}</td>
          <td>${f.handle ? html`@${f.handle}` : html`<span class="muted">guest</span>`}${f.email ? html`<br><a class="small" href="mailto:${f.email}">${f.email}</a>` : ''}</td>
          <td style="white-space:pre-wrap;min-width:280px">${f.message}</td>
          <td class="small"><span class="badge">${f.platform || 'web'}</span>${f.page ? html`<br><span class="muted" title="${f.userAgent || ''}">${f.page}</span>` : ''}</td>
          <td class="actions-cell">${
            f.status === 'new'
              ? html`<button class="btn btn-sm" data-adm="setStatus" data-id="${f.id}" data-status="done">Mark done</button>`
              : html`<button class="btn btn-sm" data-adm="setStatus" data-id="${f.id}" data-status="new">Reopen</button>`
          }</td>
        </tr>`,
      )}</tbody>
    </table>${data.items.length ? '' : emptyState(status === 'new' ? 'All caught up' : 'No feedback', status === 'new' ? 'No new feedback right now.' : '')}</div>
    <div class="load-more">
      ${page > 1 ? html`<a class="btn" href="${link({ page: page - 1 })}">← Newer</a>` : ''}
      ${data.hasMore ? html`<a class="btn" href="${link({ page: page + 1 })}">Older →</a>` : ''}
    </div>`);
  bindToolbar();
  bindAdminActions($('#admin-body'), {
    setStatus: ({ id, status: s }) =>
      modAction(() => api(`/api/admin/feedback/${id}/status`, { method: 'POST', body: { status: s } }), s === 'done' ? 'Marked done' : 'Reopened', reload),
  });
}

async function adminAudit({ shell, query, alive }) {
  const page = Number(query.get('page')) || 1;
  const data = await api(`/api/admin/audit?page=${page}`);
  if (!alive()) return;
  shell(html`<p class="muted">${data.scope === 'all' ? 'All moderation actions across the team.' : 'Moderation actions you have taken.'}</p>
    <div class="table-wrap"><table>
      <thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Target</th><th>Reason</th></tr></thead>
      <tbody>${data.items.map(
        (a) => html`<tr>
          <td title="${fullDate(a.createdAt)}">${timeAgo(a.createdAt)}</td>
          <td>@${a.actor}</td>
          <td><span class="badge">${a.action.replace(/_/g, ' ')}</span></td>
          <td>${a.targetType} #${a.targetId}${a.targetLabel ? html` · <span class="muted">${a.targetLabel}</span>` : ''}</td>
          <td>${a.reason || html`<span class="muted">—</span>`}</td>
        </tr>`,
      )}</tbody>
    </table>${data.items.length ? '' : emptyState('No actions yet', 'Moderation actions will be logged here.')}</div>
    <div class="load-more">
      ${page > 1 ? html`<a class="btn" href="/admin/audit?page=${page - 1}">← Newer</a>` : ''}
      ${data.hasMore ? html`<a class="btn" href="/admin/audit?page=${page + 1}">Older →</a>` : ''}
    </div>`);
}

// ============================================================ boot

(async function boot() {
  try {
    const meta = await api('/api/meta');
    state.user = meta.user;
    state.categories = meta.categories;
    state.oauth = meta.oauth || [];
    state.stores = meta.stores || [];
    state.demo = meta.demo;
    // Staff traffic is marked so GA4 can filter it out of the numbers (the filter itself is
    // defined in the GA4 console).
    if (state.user && state.user.role !== 'user') window.gtag?.('set', { traffic_type: 'internal' });
    state.pushEnabled = !!meta.pushEnabled;
  } catch {
    /* render signed-out */
  }
  renderChrome();
  renderRoute();
  setupDealAlerts();
  initAppBanner();
  // Opened by a link while the app wasn't running. Android keeps reporting the launch link for
  // the app's lifetime, so remember it's been handled (the sign-in hand-off reloads the page).
  if (native) {
    const { url } = (await nativeCall('App', 'getLaunchUrl').catch(() => null)) || {};
    let seen = null;
    try {
      seen = sessionStorage.getItem('launchUrlHandled');
      sessionStorage.setItem('launchUrlHandled', url || '');
    } catch {
      /* no storage: handle it anyway */
    }
    if (url && url !== seen) openAppUrl(url);
  }
})();
