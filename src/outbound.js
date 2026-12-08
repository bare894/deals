// Member-only outbound links: GET /r/<dealId>/<offerId> logs the click, then 302s to the store
// link (with the Amazon tag, when one is configured). Signed-out visitors are sent to sign in
// first, same as the deal page's "Sign in to get the deal" button, and come back here after
// (the login page honours ?next=). Keeping clicks behind our own redirect is what lets us count
// them (outbound_clicks) alongside the GA4 get_deal event.
import { SESSION_COOKIE, parseCookies, userForToken } from './auth.js';
import { buyUrl } from './affiliate.js';

const NO_STORE = { 'cache-control': 'private, no-store' };

export function createOutbound({ db, amazonTag }) {
  return async function outbound(req, res, url, send) {
    const m = url.pathname.match(/^\/r\/(\d+)\/(\d+)$/);
    if (!m) return send(res, 404, { error: 'Not found' });
    const dealId = Number(m[1]);
    const offerId = Number(m[2]);
    const user = await userForToken(db, parseCookies(req.headers.cookie)[SESSION_COOKIE]).catch(() => null);
    if (!user) return send(res, 302, '', { location: `/login?next=${encodeURIComponent(url.pathname)}`, ...NO_STORE });
    const offer = await db.get("SELECT id, store, source_url, canonical_url FROM offers WHERE id = ? AND deal_id = ? AND status = 'active'", offerId, dealId);
    // A stale or edited link goes back to the deal page rather than nowhere.
    if (!offer) return send(res, 302, '', { location: `/deals/${dealId}`, ...NO_STORE });
    await db.run('INSERT INTO outbound_clicks (deal_id, offer_id, store, user_id, created_at) VALUES (?, ?, ?, ?, ?)', dealId, offer.id, offer.store, user.id, Date.now());
    return send(res, 302, '', { location: buyUrl(offer.source_url, offer.canonical_url, { amazonTag }), ...NO_STORE });
  };
}
