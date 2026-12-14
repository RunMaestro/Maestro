/**
 * Read-modify-write coordination across every cue.yaml writer (issue #2259).
 *
 * The bug: a writer read cue.yaml, another writer changed it, and the first
 * wrote its stale copy back over that change. Both reported success. These
 * tests run against real temp project roots and land the competing write in
 * the exact window between a writer's read and its write.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as yaml from 'js-yaml';

vi.mock('../../../main/utils/sentry', () => ({
	captureException: vi.fn(),
}));

import {
	assertCueYamlUnchanged,
	CueYamlConflictError,
	CUE_YAML_UPDATE_MAX_ATTEMPTS,
	CueYamlLockBusyError,
	guardedCueYamlWriteSync,
	readCurrentCueYaml,
	updateCueYaml,
	withCueYamlLock,
} from '../../../main/cue/cue-yaml-write';
import {
	patchSubscriptionInYaml,
	setSubscriptionTurnSettings,
} from '../../../main/cue/cue-subscription-edit';
import {
	appendSubscriptionsToYaml,
	updateScheduledTask,
} from '../../../main/cue/cue-scheduled-tasks';
import { removeSubscriptionFromYaml } from '../../../main/cue/cue-self-destruct';

const HEADER = '# Pipeline: Tasks (color: #06b6d4)\n\n';

const task = {
	name: 'task-daily-0900-abc',
	event: 'time.scheduled',
	schedule_times: ['09:00'],
	prompt: 'Morning brief',
	agent_id: 'agent-alpha',
};
const once = {
	name: 'task-once-xyz',
	event: 'time.once',
	fire_at: '2030-01-01T00:00:00.000Z',
	prompt: 'Ping',
	agent_id: 'agent-alpha',
};
/** What a Memory Agent setup adds while another edit is in flight. */
const memorySubs = [
	{
		name: 'memory-heartbeat',
		event: 'time.heartbeat',
		interval_minutes: 60,
		prompt: 'heartbeat',
		agent_id: 'agent-memory',
	},
	{
		name: 'memory-dream',
		event: 'time.scheduled',
		schedule_times: ['03:00'],
		prompt: 'dream',
		agent_id: 'agent-memory',
	},
];

function canonicalPath(root: string): string {
	return path.join(root, '.maestro', 'cue.yaml');
}
function legacyPath(root: string): string {
	return path.join(root, 'maestro-cue.yaml');
}

function writeCanonical(root: string, subscriptions: Record<string, unknown>[]): void {
	fs.mkdirSync(path.join(root, '.maestro'), { recursive: true });
	fs.writeFileSync(canonicalPath(root), HEADER + yaml.dump({ subscriptions }));
}
function writeLegacy(root: string, subscriptions: Record<string, unknown>[]): void {
	fs.writeFileSync(legacyPath(root), HEADER + yaml.dump({ subscriptions }));
}

function subsAt(file: string): Record<string, unknown>[] {
	const parsed = yaml.load(fs.readFileSync(file, 'utf-8')) as {
		subscriptions: Record<string, unknown>[];
	};
	return parsed.subscriptions;
}
function names(file: string): string[] {
	return subsAt(file).map((sub) => sub.name as string);
}

describe('cue.yaml write coordination', () => {
	let root = '';

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-yaml-coord-'));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		fs.rmSync(root, { recursive: true, force: true });
	});

	describe('assertCueYamlUnchanged', () => {
		it('passes when the canonical file still holds what was read', () => {
			writeCanonical(root, [task]);
			const raw = fs.readFileSync(canonicalPath(root), 'utf-8');
			expect(() => assertCueYamlUnchanged(root, raw)).not.toThrow();
		});

		it('throws a conflict when the file changed after the read', () => {
			writeCanonical(root, [task]);
			const raw = fs.readFileSync(canonicalPath(root), 'utf-8');
			writeCanonical(root, [task, once]);
			expect(() => assertCueYamlUnchanged(root, raw)).toThrow(CueYamlConflictError);
		});

		it('checks the legacy file when it is the one Cue reads', () => {
			writeLegacy(root, [task]);
			const raw = fs.readFileSync(legacyPath(root), 'utf-8');
			expect(readCurrentCueYaml(root)).toBe(raw);
			expect(() => assertCueYamlUnchanged(root, raw)).not.toThrow();
		});

		it('throws when a canonical file appears over the legacy one that was read', () => {
			writeLegacy(root, [task]);
			const raw = fs.readFileSync(legacyPath(root), 'utf-8');
			writeCanonical(root, [task, once]);
			expect(() => assertCueYamlUnchanged(root, raw)).toThrow(CueYamlConflictError);
		});

		it('treats "no file" as a base: passes while absent, throws once one exists', () => {
			expect(() => assertCueYamlUnchanged(root, null)).not.toThrow();
			writeCanonical(root, [task]);
			expect(() => assertCueYamlUnchanged(root, null)).toThrow(CueYamlConflictError);
		});
	});

	describe('updateCueYaml / withCueYamlLock', () => {
		it('re-runs an attempt that hit a conflict and returns the later result', async () => {
			let calls = 0;
			const result = await updateCueYaml(root, () => {
				calls++;
				if (calls === 1) throw new CueYamlConflictError(root);
				return 'done';
			});
			expect(result).toBe('done');
			expect(calls).toBe(2);
		});

		it('gives up after the attempt limit and throws the conflict', async () => {
			let calls = 0;
			await expect(
				updateCueYaml(root, () => {
					calls++;
					throw new CueYamlConflictError(root);
				})
			).rejects.toBeInstanceOf(CueYamlConflictError);
			expect(calls).toBe(CUE_YAML_UPDATE_MAX_ATTEMPTS);
		});

		it('does not retry an error that is not a conflict', async () => {
			let calls = 0;
			await expect(
				updateCueYaml(root, () => {
					calls++;
					throw new Error('boom');
				})
			).rejects.toThrow('boom');
			expect(calls).toBe(1);
		});

		it('runs work for one project root strictly one at a time', async () => {
			const log: string[] = [];
			let release!: () => void;
			const gate = new Promise<void>((resolve) => (release = resolve));
			const first = withCueYamlLock(root, async () => {
				log.push('first:start');
				await gate;
				log.push('first:end');
			});
			// Same root spelled differently still shares the lock.
			const second = withCueYamlLock(path.join(root, '.'), () => {
				log.push('second');
			});
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(log).toEqual(['first:start']);
			release();
			await Promise.all([first, second]);
			expect(log).toEqual(['first:start', 'first:end', 'second']);
		});

		it('does not hold up a different project root', async () => {
			const other = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-yaml-coord-other-'));
			try {
				let release!: () => void;
				const gate = new Promise<void>((resolve) => (release = resolve));
				const blocked = withCueYamlLock(root, () => gate);
				await expect(withCueYamlLock(other, () => 'free')).resolves.toBe('free');
				release();
				await blocked;
			} finally {
				fs.rmSync(other, { recursive: true, force: true });
			}
		});
	});

	describe('a scheduled-task edit racing Memory Agent subscription creation', () => {
		it('keeps both: the Memory Agent subscriptions and the edit', async () => {
			writeCanonical(root, [task]);

			// Land the Memory Agent write between the edit's read and its write.
			let raced = false;
			const result = await patchSubscriptionInYaml(root, task.name, (target) => {
				if (!raced) {
					raced = true;
					appendSubscriptionsToYaml(root, memorySubs);
				}
				target.prompt = 'Edited brief';
				return null;
			});

			expect(result).toEqual({ updated: true });
			expect(names(canonicalPath(root))).toEqual([task.name, 'memory-heartbeat', 'memory-dream']);
			expect(subsAt(canonicalPath(root))[0].prompt).toBe('Edited brief');
			expect(fs.readFileSync(canonicalPath(root), 'utf-8').startsWith(HEADER)).toBe(true);
		});

		it('keeps both when the project still uses the legacy maestro-cue.yaml', async () => {
			writeLegacy(root, [task]);

			let raced = false;
			const result = await patchSubscriptionInYaml(root, task.name, (target) => {
				if (!raced) {
					raced = true;
					// Migrates legacy -> canonical on the same write.
					appendSubscriptionsToYaml(root, memorySubs);
				}
				target.prompt = 'Edited brief';
				return null;
			});

			expect(result).toEqual({ updated: true });
			// The stale legacy copy was never written back next to the canonical file.
			expect(fs.existsSync(legacyPath(root))).toBe(false);
			expect(names(canonicalPath(root))).toEqual([task.name, 'memory-heartbeat', 'memory-dream']);
			expect(subsAt(canonicalPath(root))[0].prompt).toBe('Edited brief');
		});

		it('edits the legacy file in place when nothing races it', async () => {
			writeLegacy(root, [task]);

			const result = await updateScheduledTask(root, task.name, { prompt: 'Edited brief' });

			expect(result).toEqual({ updated: true });
			expect(fs.existsSync(canonicalPath(root))).toBe(false);
			expect(subsAt(legacyPath(root))[0].prompt).toBe('Edited brief');
		});

		it('reports a refusal instead of success when every attempt is raced', async () => {
			writeCanonical(root, [task]);
			let n = 0;

			const result = await patchSubscriptionInYaml(root, task.name, (target) => {
				appendSubscriptionsToYaml(root, [{ ...once, name: `racer-${n++}` }]);
				target.prompt = 'Edited brief';
				return null;
			});

			expect(result.updated).toBe(false);
			expect(result.reason).toMatch(/changed on disk/);
			// Every racer survived; the edit never overwrote them.
			expect(names(canonicalPath(root))).toEqual([
				task.name,
				...Array.from({ length: CUE_YAML_UPDATE_MAX_ATTEMPTS }, (_, i) => `racer-${i}`),
			]);
			expect(subsAt(canonicalPath(root))[0].prompt).toBe(task.prompt);
		});
	});

	describe('self-destruct racing another writer', () => {
		it('removes its subscription without dropping one written mid-flight', async () => {
			writeCanonical(root, [task, once]);
			const realReadFile = fs.promises.readFile.bind(fs.promises);
			let raced = false;
			vi.spyOn(fs.promises, 'readFile').mockImplementation((async (
				...args: Parameters<typeof fs.promises.readFile>
			) => {
				const text = await realReadFile(...args);
				if (!raced) {
					raced = true;
					appendSubscriptionsToYaml(root, memorySubs);
				}
				return text;
			}) as typeof fs.promises.readFile);

			const result = await removeSubscriptionFromYaml(root, once.name);

			expect(result).toEqual({ removed: true });
			expect(names(canonicalPath(root))).toEqual([task.name, 'memory-heartbeat', 'memory-dream']);
		});
	});

	describe('concurrent async writers on one file', () => {
		it('lands every change: an edit, a turn-settings change, and a self-destruct', async () => {
			const review = { ...task, name: 'review', event: 'time.heartbeat', interval_minutes: 5 };
			delete (review as Record<string, unknown>).schedule_times;
			writeCanonical(root, [task, once, review]);

			const results = await Promise.all([
				updateScheduledTask(root, task.name, { label: 'Morning' }),
				setSubscriptionTurnSettings(root, 'review', { effort: 'low' }),
				removeSubscriptionFromYaml(root, once.name),
			]);

			expect(results).toEqual([{ updated: true }, { updated: true }, { removed: true }]);
			const subs = subsAt(canonicalPath(root));
			expect(subs.map((sub) => sub.name)).toEqual([task.name, 'review']);
			expect(subs[0].label).toBe('Morning');
			expect(subs[1].effort).toBe('low');
		});
	});

	describe('the cross-process file lock on cue.yaml', () => {
		const lockFile = () => path.join(root, '.maestro', 'cue.yaml.lock');

		it('writes under the lock and releases it afterwards', () => {
			writeCanonical(root, [task]);
			const raw = readCurrentCueYaml(root);
			let wrote = false;
			guardedCueYamlWriteSync(root, raw, () => {
				wrote = true;
				expect(fs.existsSync(lockFile())).toBe(true);
			});
			expect(wrote).toBe(true);
			expect(fs.existsSync(lockFile())).toBe(false);
		});

		it('refuses a stale read under the lock and leaves the lock released', () => {
			writeCanonical(root, [task]);
			const stale = readCurrentCueYaml(root);
			writeCanonical(root, [task, once]);
			const write = vi.fn();
			expect(() => guardedCueYamlWriteSync(root, stale, write)).toThrow(CueYamlConflictError);
			expect(write).not.toHaveBeenCalled();
			expect(fs.existsSync(lockFile())).toBe(false);
		});

		it('takes over a lock left behind by a writer that died', () => {
			writeCanonical(root, [task]);
			fs.writeFileSync(lockFile(), '');
			const old = new Date(Date.now() - 60_000);
			fs.utimesSync(lockFile(), old, old);
			const raw = readCurrentCueYaml(root);
			const write = vi.fn();
			guardedCueYamlWriteSync(root, raw, write);
			expect(write).toHaveBeenCalledOnce();
			expect(fs.existsSync(lockFile())).toBe(false);
		});

		it('takes the lock on a first save when the .maestro folder does not exist yet', () => {
			// Two first saves (both expecting no file) must run one after the other,
			// so the second sees the first's file and is refused. That needs the
			// lock even when there is no .maestro folder to put it in yet.
			expect(fs.existsSync(path.join(root, '.maestro'))).toBe(false);
			let lockedDuringWrite = false;
			guardedCueYamlWriteSync(root, null, () => {
				lockedDuringWrite = fs.existsSync(lockFile());
				writeCanonical(root, [task]);
			});
			expect(lockedDuringWrite).toBe(true);
			expect(fs.existsSync(lockFile())).toBe(false);
			const second = vi.fn();
			expect(() => guardedCueYamlWriteSync(root, null, second)).toThrow(CueYamlConflictError);
			expect(second).not.toHaveBeenCalled();
		});

		it('refuses to write while another process holds a fresh lock', () => {
			writeCanonical(root, [task]);
			fs.writeFileSync(lockFile(), '');
			const raw = readCurrentCueYaml(root);
			const write = vi.fn();
			expect(() => guardedCueYamlWriteSync(root, raw, write)).toThrow(CueYamlLockBusyError);
			expect(write).not.toHaveBeenCalled();
			expect(fs.existsSync(lockFile())).toBe(true);
		}, 10_000);
	});
});
