// Price-drop emails: when a deal's best price falls, every member who saved the deal gets one
// email (plain text, in the same style as the other ShareDeals mail). At most one email per
// member per deal every 72 hours, so a jittery price can't spam anyone.
//
// repo.refreshDealPricing calls onPriceDrop whenever a recompute lowers the best price. That
// call can happen inside a transaction, so the notifier waits a beat and then re-reads the
// saved price: a rolled-back (or already-bounced-back) drop mails no one. Sending never blocks
// or fails the price update itself.

const DEDUPE_MS = 72 * 3_600_000;

const inr = (cents) => `₹${(cents / 100).toLocaleString('en-IN')}`;

export function createPriceDropNotifier({ db, mailer, baseUrl, delayMs = 2_000, log = console }) {
  return function onPriceDrop({ dealId, oldPrice }) {
    const timer = setTimeout(() => {
      // The timer inherits the caller's async context, which can still hold the (now closed)
      // transaction connection: run the notifier outside it so its queries use a live one.
      db.runOutsideTx(() => {
        (async () => {
          const deal = await db.get("SELECT id, title, best_price_cents, best_store FROM deals WHERE id = ? AND status = 'active'", dealId);
          if (!deal || deal.best_price_cents == null || deal.best_price_cents >= oldPrice) return;
          const cutoff = Date.now() - DEDUPE_MS;
          const rows = await db.all(
            `SELECT u.id, u.email, u.handle FROM bookmarks b JOIN users u ON u.id = b.user_id
              WHERE b.deal_id = ? AND u.status = 'active'
                AND NOT EXISTS (SELECT 1 FROM price_drop_mails p WHERE p.user_id = b.user_id AND p.deal_id = b.deal_id AND p.sent_at > ?)`,
            dealId, cutoff,
          );
          if (!rows.length) return;
          const pct = Math.round((1 - deal.best_price_cents / oldPrice) * 100);
          const url = `${baseUrl()}/deals/${deal.id}`;
          for (const u of rows) {
            const text = `Hi @${u.handle},

A deal you saved on ShareDeals just dropped in price.

${deal.title}
${deal.best_store}: ${inr(deal.best_price_cents)} (was ${inr(oldPrice)}, ${pct}% lower)

See the deal: ${url}

You're getting this email because you saved the deal. Your saved deals: ${baseUrl()}/saved
`;
            await mailer.send({ to: u.email, subject: `Price drop: ${deal.title} now ${inr(deal.best_price_cents)}`, text });
            await db.run(
              'INSERT INTO price_drop_mails (user_id, deal_id, sent_at) VALUES (?, ?, ?) ON CONFLICT (user_id, deal_id) DO UPDATE SET sent_at = EXCLUDED.sent_at',
              u.id, dealId, Date.now(),
            );
          }
        })().catch((err) => log.error(`[mail] price-drop notice failed: ${err.message}`));
      });
    }, delayMs);
    timer.unref?.();
  };
}
