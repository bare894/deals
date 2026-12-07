// SEO monitor scheduler: runs the jobs in scripts/seo-monitor.mjs on a fixed IST
// schedule, inside the app process on Railway (approved by the user, 7 Dec 2026).
// GitHub's cron fired 7+ hours late for days and skipped the weekly crawl, so the
// Actions workflow is now a manual backup only. Enabled only when SEO_MONITOR_CRON=1;
// the three GOOGLE_* env vars must be set (same values as the Actions secrets).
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

// Jobs due at this IST minute that have not already run on this date.
export function dueJobsAt({ date, hh, mm, dow }, lastRun = {}) {
  return JOBS
    .filter((j) => j.hh === hh && j.mm === mm && (j.dow === undefined || j.dow === dow) && lastRun[j.name] !== date)
    .map((j) => j.name);
}

export function startMonitorCron({ log = console.log, spawnFn = spawn, intervalMs = 30_000 } = {}) {
  if (process.env.SEO_MONITOR_CRON !== '1') return null;
  const missing = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN'].filter((k) => !process.env[k]);
  if (missing.length) {
    log(`[monitor] SEO_MONITOR_CRON=1 but env is missing ${missing.join(', ')} - scheduler not started`);
    return null;
  }
  const lastRun = {};
  const run = (name) => {
    lastRun[name] = istParts().date; // mark at start so slow jobs never overlap
    log(`[monitor] starting ${name}`);
    const child = spawnFn(process.execPath, [path.join(root, 'scripts', 'seo-monitor.mjs'), name], { cwd: root, env: process.env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', (e) => log(`[monitor] ${name} failed to start: ${e.message}`));
    child.on('close', (code) => log(`[monitor] ${name} exited ${code}${out.trim() ? `: ${out.trim().slice(-300)}` : ''}`));
  };
  const tick = () => { for (const name of dueJobsAt(istParts(), lastRun)) run(name); };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  log('[monitor] scheduler started (IST: crawl Mon 04:37, ga4 05:32, gsc 05:41)');
  return timer;
}
