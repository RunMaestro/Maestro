/**
 * The release that waits for the branch cascade.
 *
 * `release.mjs kickoff` parks its request here when the branches are not in step
 * yet, and `cascade.mjs` starts it once every branch is. On 2026-12-26 a release
 * was kicked off by hand two minutes into a cascade, with 6 main commits not yet
 * in rc. Only the check in `release.mjs tag` kept them from being left out.
 */

import fs from 'node:fs';
import path from 'node:path';

/** The kickoff options that survive the wait. */
const KEPT = ['scope', 'mainAgent', 'rcAgent', 'siteAgent', 'moderator', 'supervisor', 'supervise'];

const queueFile = (root) => path.join(root, '.maestro', 'queued-release.json');

/**
 * Why a release must wait for a cascade, or null when it can start now.
 * @param {{ cascadePid: number | null, mainMissing?: number }} state
 *   mainMissing: main commits that rc lacks; undefined when rc is not in scope
 */
export function cascadeReason({ cascadePid, mainMissing = 0 }) {
	if (cascadePid) return `a cascade is running (pid ${cascadePid})`;
	if (mainMissing > 0) return `${mainMissing} origin/main commit(s) are not in rc`;
	return null;
}

/** @returns {{ queuedAt: string, options: Record<string, string | boolean> } | null} */
export function readQueuedRelease(root) {
	try {
		return JSON.parse(fs.readFileSync(queueFile(root), 'utf-8'));
	} catch (error) {
		if (error.code === 'ENOENT') return null;
		throw error;
	}
}

/** Park a kickoff. A second one replaces the first: there is one next release. */
export function queueRelease(root, options) {
	const kept = Object.fromEntries(
		KEPT.filter((key) => options[key] !== undefined).map((key) => [key, options[key]])
	);
	fs.mkdirSync(path.dirname(queueFile(root)), { recursive: true });
	fs.writeFileSync(
		queueFile(root),
		`${JSON.stringify({ queuedAt: new Date().toISOString(), options: kept }, null, '\t')}\n`
	);
}

/** Take the parked kickoff out of the queue, so it can start only once. */
export function takeQueuedRelease(root) {
	const queued = readQueuedRelease(root);
	if (queued) fs.rmSync(queueFile(root), { force: true });
	return queued;
}

/** The `release.mjs` arguments that start a parked kickoff. */
export function kickoffArgs({ options }) {
	const flags = Object.entries(options).flatMap(([key, value]) => {
		const flag = key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
		if (value === false) return [`--no-${flag}`];
		return value === true ? [`--${flag}`] : [`--${flag}`, String(value)];
	});
	return ['kickoff', ...flags, '--after-cascade'];
}
