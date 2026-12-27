import test from 'node:test';
import assert from 'node:assert/strict';
import { dueJobsAt, istParts } from '../src/monitor-cron.js';

test('monitor cron: a job runs at its IST slot and catches up if the app was restarting', () => {
  // Monday. The crawl's slot is 04:37, ga4 05:32, gsc 05:41, and a slot stays due for six hours.
  assert.deepEqual(dueJobsAt({ date: '2026-12-07', hh: 4, mm: 37, dow: 1 }), ['crawl']);
  assert.deepEqual(dueJobsAt({ date: '2026-12-07', hh: 5, mm: 32, dow: 1 }), ['crawl', 'ga4']);
  assert.deepEqual(dueJobsAt({ date: '2026-12-07', hh: 5, mm: 41, dow: 1 }), ['crawl', 'ga4', 'gsc']);
  assert.deepEqual(dueJobsAt({ date: '2026-12-08', hh: 4, mm: 37, dow: 2 }), []); // crawl is Mondays only
  // The weekly crawl was lost for a whole week when the 21 Dec 04:37 slot fell on a restart, so a slot
  // now stays due for six hours: a restart at 06:00 still runs what the day has passed.
  assert.deepEqual(dueJobsAt({ date: '2026-12-07', hh: 6, mm: 0, dow: 1 }), ['crawl', 'ga4', 'gsc']);
  assert.deepEqual(dueJobsAt({ date: '2026-12-07', hh: 10, mm: 36, dow: 1 }), ['crawl', 'ga4', 'gsc']);
  assert.deepEqual(dueJobsAt({ date: '2026-12-07', hh: 10, mm: 37, dow: 1 }), ['ga4', 'gsc']); // the crawl's six hours are up
  assert.deepEqual(dueJobsAt({ date: '2026-12-07', hh: 20, mm: 0, dow: 1 }), []); // a Monday-evening restart does not crawl
  assert.deepEqual(dueJobsAt({ date: '2026-12-07', hh: 3, mm: 0, dow: 1 }), []); // before every slot
});

test('monitor cron: a job does not repeat on the same date', () => {
  assert.deepEqual(dueJobsAt({ date: '2026-12-07', hh: 5, mm: 32, dow: 1 }, { ga4: '2026-12-07' }), ['crawl']);
  assert.deepEqual(dueJobsAt({ date: '2026-12-08', hh: 5, mm: 32, dow: 2 }, { ga4: '2026-12-07' }), ['ga4']);
});

test('istParts converts UTC instants to IST wall clock', () => {
  const a = istParts(new Date('2026-12-07T00:02:00Z')); // Mon 05:32 IST
  assert.deepEqual(a, { date: '2026-12-07', hh: 5, mm: 32, dow: 1 });
  const b = istParts(new Date('2026-12-06T23:07:00Z')); // Mon 04:37 IST
  assert.deepEqual(b, { date: '2026-12-07', hh: 4, mm: 37, dow: 1 });
  const c = istParts(new Date('2026-12-05T19:00:00Z')); // Sun 00:30 IST
  assert.deepEqual(c, { date: '2026-12-06', hh: 0, mm: 30, dow: 0 });
});
