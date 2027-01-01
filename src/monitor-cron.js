// SEO monitor scheduler: runs the jobs in scripts/seo-monitor.mjs on a fixed IST
// schedule, inside the app process on Railway (approved by the user, 7 Dec 2026).
// GitHub's cron fired 7+ hours late for days and skipped the weekly crawl, so the
// Actions workflow is now a manual backup only. Enabled only when SEO_MONITOR_CRON=1;
// the three GOOGLE_* env vars must be set (same values as the Actions secrets), and a
// refresh token stored by the consent flow (src/google-consent.js) takes precedence.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TZ = 'Asia/Kolkata';

// IST wall-clock times. dow: 0-6, Sunday first; undefined = every day.
const JOBS = [
  { name: 'crawl', hh: 4, mm: 37, dow: 1 },
  { name: 'ga4', hh: 5, mm: 32 },
  { name: 'gsc', hh: 5, mm: 41 },
];

const DOW = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function istParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  });
  const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hh: Number(p.hour), mm: Number(p.minute), dow: DOW[p.weekday] };
}

// A job whose slot passed while the app was restarting used to be lost for the day, and for the weekly
// crawl that meant a whole week: State's last_crawl stayed at 13 Dec because the 21 Dec 04:37 slot fell
// on a restart. So a slot stays due for CATCH_UP_MINUTES after its time, once per date.
const CATCH_UP_MINUTES = 6 * 60;

// Jobs due now that have not already run on this date: at or after their IST slot, within the catch-up
// window, on their weekday when they have one.
export function dueJobsAt({ date, hh, mm, dow }, lastRun = {}) {
  const now = hh * 60 + mm;
  return JOBS
    .filter((j) => {
      if (j.dow !== undefined && j.dow !== dow) return false;
      if (lastRun[j.name] === date) return false;
      const at = j.hh * 60 + j.mm;
      return now >= at && now < at + CATCH_UP_MINUTES;
    })
    .map((j) => j.name);
}

/**
 * The refresh token a job should use: the one a completed consent stored in the database, else the
 * env var. A database from before migration 18, or with no row yet, simply falls through.
 */
export async function monitorRefreshToken(db, env = process.env) {
  if (db) {
    try {
      const row = await db.get('SELECT refresh_token FROM seo_monitor_cred WHERE id = 1');
      if (row?.refresh_token) return row.refresh_token;
    } catch {
      /* no such table yet: keep using the env var */
    }
  }
  return env.GOOGLE_REFRESH_TOKEN || '';
}

const running = new Set();

/** Jobs this process is running right now, so a manual run never overlaps a scheduled one. */
export function monitorJobsRunning() {
  return [...running];
}

/**
 * Start one monitor job in a child process. The scheduler and the admin "run now" route both come
 * through here, so they resolve the refresh token the same way (database first, env var second) and
 * write the same "[monitor] <job> exited <code>" line the daily check reads in the Railway logs.
 * Returns as soon as the child is spawned; the outcome arrives in the log when it closes.
 */
export async function runMonitorJob({ db = null, env = process.env, name, spawnFn = spawn, log = console.log, manual = false } = {}) {
  if (!JOBS.some((j) => j.name === name)) throw new Error(`unknown monitor job: ${name}`);
  if (running.has(name)) return { started: false, message: `${name} is already running` };
  running.add(name);
  log(`[monitor] starting ${name}${manual ? ' (manual)' : ''}`);
  const refreshToken = await monitorRefreshToken(db, env);
  const child = spawnFn(process.execPath, [path.join(root, 'scripts', 'seo-monitor.mjs'), name], {
    cwd: root, env: refreshToken ? { ...env, GOOGLE_REFRESH_TOKEN: refreshToken } : env,
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  child.on('error', (e) => {
    running.delete(name);
    log(`[monitor] ${name} failed to start: ${e.message}`);
  });
  child.on('close', (code) => {
    running.delete(name);
    log(`[monitor] ${name} exited ${code}${out.trim() ? `: ${out.trim().slice(-300)}` : ''}`);
  });
  return { started: true, job: name };
}

export function startMonitorCron({ log = console.log, spawnFn = spawn, intervalMs = 30_000, db = null } = {}) {
  if (process.env.SEO_MONITOR_CRON !== '1') return null;
  const missing = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'].filter((k) => !process.env[k]);
  if (missing.length || (!db && !process.env.GOOGLE_REFRESH_TOKEN)) {
    log(`[monitor] SEO_MONITOR_CRON=1 but env is missing ${[...missing, ...(db || process.env.GOOGLE_REFRESH_TOKEN ? [] : ['GOOGLE_REFRESH_TOKEN'])].join(', ')} - scheduler not started`);
    return null;
  }
  const lastRun = {};
  // A consent completed at /oauth-callback lands in the database; it wins over the env var, so a
  // fresh token takes effect on the next job without touching Railway variables.
  const run = async (name) => {
    lastRun[name] = istParts().date; // mark at start so slow jobs never overlap
    const started = await runMonitorJob({ db, name, spawnFn, log });
    if (!started.started) log(`[monitor] ${name} skipped: ${started.message}`);
  };
  const tick = () => { for (const name of dueJobsAt(istParts(), lastRun)) run(name).catch((e) => log(`[monitor] ${name} could not start: ${e.message}`)); };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  log('[monitor] scheduler started (IST: crawl Mon 04:37, ga4 05:32, gsc 05:41)');
  return timer;
}
