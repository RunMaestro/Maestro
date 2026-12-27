/**
 * @file release-queue.test.ts
 * @description Guards how a release waits for the branch cascade: when it must
 * wait, that a parked kickoff starts once with the same options, and that the
 * lock tells a running cascade from a dead one.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	releaseCascadeLock,
	runningCascadePid,
	takeCascadeLock,
} from '../../../scripts/lib/cascade-lock.mjs';
import { agentsIn } from '../../../scripts/lib/checkout-agents.mjs';
import {
	cascadeReason,
	kickoffArgs,
	queueRelease,
	readQueuedRelease,
	takeQueuedRelease,
} from '../../../scripts/lib/release-queue.mjs';

let dir: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-queue-'));
});
afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

describe('cascadeReason', () => {
	it('waits for a running cascade, whatever the scope', () => {
		expect(cascadeReason({ cascadePid: 42 })).toContain('pid 42');
	});

	it('waits when rc lacks main commits', () => {
		expect(cascadeReason({ cascadePid: null, mainMissing: 6 })).toContain('6 origin/main');
	});

	it('lets a release start when the branches are in step', () => {
		expect(cascadeReason({ cascadePid: null, mainMissing: 0 })).toBeNull();
		expect(cascadeReason({ cascadePid: null })).toBeNull();
	});
});

describe('queued release', () => {
	it('hands the parked options over once', () => {
		queueRelease(dir, { scope: 'all', supervisor: 'agent-1', supervise: undefined, _: [] });
		expect(readQueuedRelease(dir)?.options).toEqual({ scope: 'all', supervisor: 'agent-1' });
		expect(takeQueuedRelease(dir)?.options.scope).toBe('all');
		expect(takeQueuedRelease(dir)).toBeNull();
	});

	it('keeps only the latest request', () => {
		queueRelease(dir, { scope: 'main' });
		queueRelease(dir, { scope: 'all' });
		expect(readQueuedRelease(dir)?.options.scope).toBe('all');
	});

	it('rebuilds the kickoff command and marks it as past the cascade', () => {
		const options = { scope: 'all', rcAgent: 'rc-1', supervise: false };
		expect(kickoffArgs({ options })).toEqual([
			'kickoff',
			'--scope',
			'all',
			'--rc-agent',
			'rc-1',
			'--no-supervise',
			'--after-cascade',
		]);
	});
});

// `kill -0` is the liveness probe, and the cascade itself is macOS-only.
describe.skipIf(process.platform === 'win32')('cascade lock', () => {
	it('reports the holder while it lives, and nothing after release', () => {
		const lock = path.join(dir, 'lock');
		expect(runningCascadePid(lock)).toBeNull();
		expect(takeCascadeLock(lock)).toBeNull();
		expect(runningCascadePid(lock)).toBe(process.pid);
		expect(takeCascadeLock(lock)).toBe(process.pid);
		releaseCascadeLock(lock);
		expect(runningCascadePid(lock)).toBeNull();
	});

	it('takes over a lock left by a dead process', () => {
		const lock = path.join(dir, 'lock');
		fs.writeFileSync(lock, '99999999');
		expect(runningCascadePid(lock)).toBeNull();
		expect(takeCascadeLock(lock)).toBeNull();
		expect(fs.readFileSync(lock, 'utf-8')).toBe(String(process.pid));
	});
});

describe('agentsIn', () => {
	it('picks the Claude Code agent when a second provider shares the checkout', () => {
		const claude = { id: 'rc', cwd: '/w/rc', toolType: 'claude-code' };
		const other = { id: 'ag', cwd: '/w/rc/', toolType: 'antigravity' };
		const elsewhere = { id: 'main', cwd: '/w/main', toolType: 'claude-code' };
		expect(agentsIn('/w/rc', [other, claude, elsewhere])).toEqual({
			runners: [claude],
			neighbors: [other],
		});
		expect(agentsIn(null, [claude]).runners).toEqual([]);
	});
});
