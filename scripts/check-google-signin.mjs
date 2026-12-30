// Does Google accept the sign-in request sharedeals.in actually sends?
//
// The app builds its redirect_uri at request time (PUBLIC_URL, else the request's host), and Google only
// accepts the exact URI registered on the OAuth client. On 30 Dec the client had /oauth-callback (the SEO
// monitor's) but not /auth/google/callback, so every sign-in died on "Access blocked: redirect_uri_mismatch"
// and nothing caught it: the site's own health check only proves the server is up.
//
// So this asks the app for the URL it would send, then asks Google what it thinks of it. A pass is Google
// showing a sign-in page (302 to the account chooser, or 200) rather than 400 with "Access blocked".
// Nothing is signed in and no account is touched.
//
//   node scripts/check-google-signin.mjs [base-url]
// Exits 0 on pass, 1 on failure, printing one JSON line either way.
const BASE = (process.argv[2] || process.env.SITE_URL || 'https://www.sharedeals.in').replace(/\/$/, '');
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

async function main() {
  const out = { base: BASE };
  let start;
  try {
    start = await fetch(`${BASE}/auth/google/start?next=/deals`, { redirect: 'manual', headers: { 'user-agent': UA }, signal: AbortSignal.timeout(20_000) });
  } catch (err) {
    return { ...out, verdict: 'FAIL', why: `the app did not answer: ${err.message}` };
  }
  const location = start.headers.get('location') || '';
  if (start.status !== 302 || !location.includes('accounts.google.com')) {
    return { ...out, verdict: 'FAIL', why: `expected a 302 to Google, got ${start.status} ${location.slice(0, 120)}`, status: start.status };
  }
  const authorize = new URL(location);
  const redirectUri = authorize.searchParams.get('redirect_uri');
  const clientId = authorize.searchParams.get('client_id');
  out.redirectUri = redirectUri;
  out.clientId = clientId ? `${clientId.slice(0, 24)}…` : null;
  if (!redirectUri || !clientId) return { ...out, verdict: 'FAIL', why: 'the authorize URL has no redirect_uri or client_id' };

  let google;
  try {
    google = await fetch(location, { redirect: 'manual', headers: { 'user-agent': UA }, signal: AbortSignal.timeout(20_000) });
  } catch (err) {
    return { ...out, verdict: 'FAIL', why: `Google did not answer: ${err.message}` };
  }
  out.googleStatus = google.status;
  out.googleLocation = (google.headers.get('location') || '').slice(0, 160) || null;
  // A rejected request comes back as a redirect to Google's OAuth error page (authError=…), which the
  // browser then renders as "Access blocked: This app's request is invalid, Error 400: redirect_uri_mismatch".
  // Both shapes count as a failure here: the redirect, and the rendered page if Google ever answers it directly.
  const body = google.status >= 300 ? '' : await google.text().catch(() => '');
  const googleLocation = google.headers.get('location') || '';
  const refused =
    google.status >= 400 ||
    /\/signin\/oauth\/error|authError=/i.test(googleLocation) ||
    /redirect_uri_mismatch|Access blocked|invalid_request/i.test(body);
  if (refused) {
    const decoded = (() => {
      const m = googleLocation.match(/authError=([^&]+)/);
      if (!m) return '';
      try {
        return Buffer.from(decodeURIComponent(m[1]), 'base64').toString('utf8').replace(/[^\x20-\x7e]+/g, ' ').slice(0, 120);
      } catch {
        return '';
      }
    })();
    const detail = decoded || (body.match(/Error 400[^<]{0,120}|redirect_uri_mismatch|Access blocked/i) || [])[0] || '';
    return { ...out, verdict: 'FAIL', why: `Google refused the request (${google.status}) ${detail}`.trim() };
  }
  const toSignIn = /accounts\.google\.com\/(v3\/signin|signin)/.test(googleLocation) || google.status === 200;
  if (!toSignIn) return { ...out, verdict: 'FAIL', why: `unexpected answer from Google: ${google.status} ${googleLocation.slice(0, 100)}` };
  return { ...out, verdict: 'PASS', why: 'Google showed its sign-in page for this redirect_uri' };
}

main()
  .then((r) => {
    console.log(JSON.stringify(r));
    process.exit(r.verdict === 'PASS' ? 0 : 1);
  })
  .catch((err) => {
    console.log(JSON.stringify({ verdict: 'FAIL', why: err.message }));
    process.exit(1);
  });
