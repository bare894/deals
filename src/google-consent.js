// One-time Google consent for the SEO monitor (GET /oauth-callback).
//
// The monitor's refresh token is granted by hand, rarely, and the consent screen used to hand back
// a code for someone to copy into a chat. Codes expire in ten minutes, so that handoff failed more
// often than it worked. The callback now finishes the job itself: exchange the code for a refresh
// token, check the token can actually open the monitor's sheet, store it in the database
// (seo_monitor_cred, migration 18) and show which Google account connected. The monitor's scheduler
// reads the stored token before each job (src/monitor-cron.js), so a new consent takes effect on the
// next run with no redeploy and no pasted secret.
//
// The token is never printed, returned or logged: the page shows the account email only, and a
// token that cannot open the sheet is refused rather than stored, so a consent granted on the wrong
// Google account (which has happened) shows up immediately instead of as a broken monitor later.
import { existsSync, readFileSync } from 'node:fs';
import { HttpError, clientIp, escapeHtml } from './http.js';

export const CONSENT_PATH = '/oauth-callback';
// The link a person is given: short enough to survive a chat app, and it builds the Google URL here,
// so the client id never travels through a message where a character can be lost.
export const CONSENT_START_PATH = '/connect-monitor';
const SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/analytics.readonly',
  'https://www.googleapis.com/auth/webmasters.readonly',
];
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';

const CFG_PATH = new URL('../scripts/seo-monitor.config.json', import.meta.url);

/** The sheet the monitor writes to: SEO_SHEET_ID, else the monitor's own config file. */
export function monitorSheetId(env = process.env) {
  if (env.SEO_SHEET_ID) return String(env.SEO_SHEET_ID);
  try {
    return existsSync(CFG_PATH) ? String(JSON.parse(readFileSync(CFG_PATH, 'utf8')).sheetId || '') : '';
  } catch {
    return '';
  }
}

/** The email claim of an id_token. The token came straight from Google's token endpoint over TLS. */
export function emailFromIdToken(idToken) {
  const part = String(idToken || '').split('.')[1];
  if (!part) return null;
  try {
    const claims = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return typeof claims.email === 'string' && claims.email.includes('@') ? claims.email : null;
  } catch {
    return null;
  }
}

/** The Google consent screen for the monitor, built from the client this server actually holds. */
export function authorizeUrl({ clientId, redirectUri, loginHint = '' }) {
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
  });
  if (loginHint) q.set('login_hint', loginHint);
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i;

const istTime = (ms) => new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });

function page(title, lines) {
  const body = lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('\n');
  return `<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<body style="font-family:system-ui,sans-serif;max-width:640px;margin:0 auto;padding:32px 20px;line-height:1.5">
<h1 style="font-size:20px">${escapeHtml(title)}</h1>
${body}
</body>`;
}

export function createGoogleConsent({
  db,
  config = {},
  baseUrl = () => 'https://www.sharedeals.in',
  rateLimit = () => {},
  fetchImpl = fetch,
  sheetId = monitorSheetId(),
  log = console.error,
} = {}) {
  const redirectUri = (req) => `${baseUrl(req)}${CONSENT_PATH}`;

  async function post(url, init) {
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(15_000) });
    const body = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, body };
  }

  /** True when this access token can read the monitor's sheet. Anything else is the wrong account. */
  async function canOpenSheet(accessToken) {
    if (!sheetId) return true; // nothing to check against (local runs); the token still gets stored
    try {
      const res = await fetchImpl(`${SHEETS}/${sheetId}/values/State!A1:B2`, {
        headers: { authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(15_000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * One line per visit to the link and the callback: which page was reached and what it answered.
   * Best effort, because a log write must never be the reason a consent page fails.
   */
  async function note(outcome, { email = null, detail = null } = {}) {
    try {
      await db.run(
        'INSERT INTO google_consent_log (at, outcome, account_email, detail) VALUES (?, ?, ?, ?)',
        Date.now(), outcome, email || null, detail ? String(detail).slice(0, 200) : null,
      );
      await db.run('DELETE FROM google_consent_log WHERE at < ?', Date.now() - 90 * 864e5);
    } catch {
      /* never let the record break the page */
    }
  }

  async function save({ refreshToken, email, scopes }) {
    const prev = await db.get('SELECT account_email FROM seo_monitor_cred WHERE id = 1').catch(() => undefined);
    await db.run(
      `INSERT INTO seo_monitor_cred (id, refresh_token, account_email, scopes, updated_at) VALUES (1, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET refresh_token = excluded.refresh_token, account_email = excluded.account_email,
         scopes = excluded.scopes, updated_at = excluded.updated_at`,
      refreshToken, email || null, scopes || null, Date.now(),
    );
    return prev?.account_email || null;
  }

  /** GET /connect-monitor: sends the browser to Google's consent screen for this monitor. */
  async function start(req, res, url, send) {
    const html = (status, title, lines) =>
      send(res, status, page(title, lines), { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' });
    const google = config.google;
    if (!google?.clientId || !google?.clientSecret) {
      await note('link_opened_not_configured');
      return html(500, 'Not configured', ['The Google client is not configured on this server, so there is nothing to connect yet.']);
    }
    // ?as=someone@example.com only preselects the account on Google's screen, so the wrong one is not
    // picked by accident. Anything that is not an email address is ignored.
    const as = String(url.searchParams.get('as') || '').trim();
    const loginHint = EMAIL_RE.test(as) ? as : '';
    await note('link_opened', { email: loginHint || null });
    return send(res, 302, '', {
      location: authorizeUrl({ clientId: google.clientId, redirectUri: redirectUri(req), loginHint }),
      'cache-control': 'no-store',
    });
  }

  async function handle(req, res, url, send) {
    const html = (status, title, lines) =>
      send(res, status, page(title, lines), { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' });
    const refused = String(url.searchParams.get('error') || '').replace(/[^A-Za-z0-9._-]/g, '');
    const code = String(url.searchParams.get('code') || '').replace(/[^A-Za-z0-9._/-]/g, '');
    if (!code) {
      await note(refused ? 'cancelled' : 'no_code', { detail: refused || null });
      return html(200, 'Authorisation code', refused
        ? [`Google returned: ${refused}`, 'Nothing was saved, so the monitor keeps using the token it already had.']
        : ['No code in this link.', 'Nothing was saved, so the monitor keeps using the token it already had.']);
    }
    const google = config.google;
    if (!google?.clientId || !google?.clientSecret) {
      await note('callback_not_configured');
      return html(500, 'Not configured', ['The Google client is not configured on this server, so the code could not be exchanged.']);
    }
    try {
      rateLimit('googleConsent', clientIp(req));
    } catch (err) {
      if (err instanceof HttpError) {
        await note('rate_limited');
        return html(429, 'Too many tries', ['Wait a few minutes, then open the consent link again.']);
      }
      throw err;
    }

    const tok = await post(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code, client_id: google.clientId, client_secret: google.clientSecret,
        redirect_uri: redirectUri(req), grant_type: 'authorization_code',
      }),
    });
    const refreshToken = tok.body?.refresh_token;
    if (!tok.ok || !refreshToken) {
      log(`[google-consent] exchange failed: ${tok.status} ${JSON.stringify(tok.body?.error || tok.body).slice(0, 200)}`);
      await note('exchange_failed', { detail: String(tok.body?.error || tok.status) });
      return html(400, 'Could not connect', [
        `Google did not issue a token (${String(tok.body?.error || tok.status).replace(/[^A-Za-z0-9._-]/g, '')}).`,
        'Nothing was saved. Open the consent link again to retry; codes are single use and expire in about ten minutes.',
      ]);
    }

    let email = emailFromIdToken(tok.body.id_token);
    if (!email) {
      const me = await post(USERINFO_URL, { headers: { authorization: `Bearer ${tok.body.access_token}` } }).catch(() => ({ ok: false, body: {} }));
      email = me.ok && typeof me.body?.email === 'string' ? me.body.email : null;
    }

    if (!(await canOpenSheet(tok.body.access_token))) {
      log(`[google-consent] refused: ${email || 'unknown account'} cannot open sheet ${sheetId || '(none)'}`);
      await note('wrong_account', { email });
      return html(403, 'Wrong Google account', [
        `This consent was granted on ${email || 'an account that could not be identified'}, which cannot open the SEO monitor's sheet.`,
        'Nothing was saved and the monitor keeps the token it already had. Open the consent link again and pick the account that owns the sheet.',
      ]);
    }

    const previous = await save({ refreshToken, email, scopes: tok.body.scope });
    await note('connected', { email });
    const lines = [
      `The SEO monitor is connected as ${email || 'the account you approved'}.`,
      `Saved ${istTime(Date.now())} IST. It starts using this the next time a job runs, and today's missing days can be backfilled from the next run.`,
    ];
    if (previous && previous !== email) lines.push(`This replaced the previous connection (${previous}).`);
    return html(200, 'SEO monitor connected', lines);
  }

  return { handle, start, redirectUri, canOpenSheet };
}
