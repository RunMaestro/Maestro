#!/usr/bin/env node
// Refuse a pre-push run on a Mac whose file-event service has stalled.
//
// Usage: node scripts/check-fsevents-latency.mjs
//
// Why this exists: about ten suites (Auto Run, Document Graph, Dataview, Cue,
// Pianola scope) wait on REAL directory events. On macOS those come from
// fseventsd. After weeks of uptime it can bloat (23 GB RSS, 100%+ CPU seen on
// 2026-11-30) and deliver each event 6-15 s late, while a kqueue file watch on
// the same file still fires in ~50 ms. Every one of those suites then fails, the
// 13-minute pre-push run reads as a code regression, and pushes went out with
// --no-verify on that misreading. This probe names the real cause in about a
// second instead. It skips no test: once the service is healthy the full suite
// runs as before.
//
// Only macOS is checked. Elsewhere, and when the probe sees an event in time,
// it exits 0 silently. MAESTRO_SKIP_FSEVENTS_CHECK=1 skips the probe (the test
// suite still runs and still fails on a stalled service).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A healthy service delivers in ~100-300 ms. The suites wait 1-15 s per event,
// so a service that misses 2 s on most attempts fails some of them. A stalled
// service still lands the odd event fast, so judge by majority: two timely
// deliveries pass, two misses block. One slow moment never blocks a push.
const BUDGET_MS = 2000;
const ATTEMPTS = 3;
const MISSES_TO_BLOCK = 2;

/** Milliseconds until a directory watch sees a write, or null past the budget. */
function probeOnce() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-fsevents-probe-'));
	const file = path.join(dir, 'probe.txt');
	return new Promise((resolve) => {
		let start = 0;
		const finish = (ms) => {
			watcher.close();
			clearTimeout(timer);
			fs.rmSync(dir, { recursive: true, force: true });
			resolve(ms);
		};
		// fs.watch on a DIRECTORY is FSEvents on macOS (libuv); on a file it is kqueue.
		// Ignore anything before the timed write.
		const watcher = fs.watch(dir, () => {
			if (start) finish(Date.now() - start);
		});
		const timer = setTimeout(() => finish(null), BUDGET_MS + 100);
		setTimeout(() => {
			start = Date.now();
			fs.writeFileSync(file, 'probe');
		}, 100);
	});
}

function fseventsdFootprint() {
	const ps = spawnSync('ps', ['-Ao', 'pid=,rss=,pcpu=,etime=,comm='], { encoding: 'utf8' });
	const line = (ps.stdout || '').split('\n').find((row) => row.trim().endsWith('/fseventsd'));
	if (!line) return null;
	const [pid, rssKb, cpu, uptime] = line.trim().split(/\s+/);
	return { pid, rssGb: (Number(rssKb) / 1024 / 1024).toFixed(1), cpu, uptime };
}

if (process.platform !== 'darwin' || process.env.MAESTRO_SKIP_FSEVENTS_CHECK === '1') {
	process.exit(0);
}

const results = [];
let misses = 0;
for (let attempt = 0; attempt < ATTEMPTS && misses < MISSES_TO_BLOCK; attempt++) {
	const ms = await probeOnce();
	const missed = ms === null || ms > BUDGET_MS;
	if (missed) misses++;
	results.push(ms === null ? `>${BUDGET_MS} ms` : `${ms} ms`);
	if (results.length - misses > ATTEMPTS - MISSES_TO_BLOCK) process.exit(0);
}

const daemon = fseventsdFootprint();
console.error('[pre-push] BLOCKED: macOS file events are stalled on this machine.');
console.error(`[pre-push]   Directory watches took ${results.join(', ')} to see a write.`);
if (daemon) {
	console.error(
		`[pre-push]   fseventsd (pid ${daemon.pid}): ${daemon.rssGb} GB RSS, ${daemon.cpu}% CPU, up ${daemon.uptime}.`
	);
}
console.error('[pre-push]   The real-watcher suites (Auto Run, Document Graph, Dataview, Cue,');
console.error('[pre-push]   Pianola scope) cannot pass until it recovers. This is the machine,');
console.error('[pre-push]   not the branch. Restart the service, then push again:');
console.error('[pre-push]     sudo killall fseventsd     (launchd starts a fresh one)');
console.error('[pre-push]   A reboot also clears it.');
process.exit(1);
