// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import type * as fsp from 'fs/promises';
import * as path from 'path';
import { watch } from 'chokidar';

vi.mock('chokidar', () => ({
	watch: vi.fn(() => Object.assign(new EventEmitter(), { close: vi.fn() })),
}));
vi.mock('../../../main/utils/sentry', () => ({ captureException: vi.fn() }));
/** Reads the reconciliation has asked the disk for and not been answered yet. */
const disk = vi.hoisted(() => ({ pending: 0 }));
vi.mock('fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof fsp>();
	const counted = <A extends unknown[], R>(read: (...args: A) => Promise<R>) =>
		((...args: A) => {
			disk.pending += 1;
			return read(...args).finally(() => (disk.pending -= 1));
		}) as typeof read;
	const mocked = {
		...actual,
		stat: counted(actual.stat as (...args: unknown[]) => Promise<unknown>),
		readFile: counted(actual.readFile as (...args: unknown[]) => Promise<unknown>),
	};
	return { ...mocked, default: mocked };
});

import {
	readCueConfigFile,
	watchCueConfigFile,
} from '../../../main/cue/config/cue-config-repository';
import { logger } from '../../../main/utils/logger';
import { writeCueYamlAtomicSync } from '../../../main/cue/cue-yaml-write';

describe('YAML reconciliation when native notifications are lost', () => {
	let root: string;
	let config: string;
	let cleanup: () => void;
	const realSetTimeout = globalThis.setTimeout;
	beforeEach(() => {
		fs.mkdirSync('.build', { recursive: true });
		root = fs.mkdtempSync(path.resolve('.build/cue-reconcile-test-'));
		fs.mkdirSync(path.join(root, '.maestro'));
		config = path.join(root, '.maestro/cue.yaml');
		fs.writeFileSync(config, 'subscriptions: []\n');
		vi.useFakeTimers();
	});
	afterEach(() => {
		cleanup?.();
		vi.useRealTimers();
		vi.restoreAllMocks();
		fs.rmSync(root, { recursive: true, force: true });
	});
	/** Until every read is answered, and none follows from the last answer. */
	const diskIdle = async () => {
		for (let quiet = 0; quiet < 2; quiet = disk.pending === 0 ? quiet + 1 : 0) {
			await new Promise<void>((resolve) => realSetTimeout(resolve, 0));
		}
	};
	// `reconcile()` performs real async fs/promises I/O, so under fake timers we
	// advance past the reconcile schedule, wait for that I/O, then advance past
	// the 1s debounce window.
	const tickReconcileAndDebounce = async (reconcileMs = 33_000) => {
		await vi.advanceTimersByTimeAsync(reconcileMs);
		await diskIdle();
		await vi.advanceTimersByTimeAsync(1_000);
	};

	it('recovers changed bytes despite equal size and timestamp, once, with an informational log', async () => {
		fs.writeFileSync(config, 'subscriptions: [a]\n');
		const stamp = fs.statSync(config).mtime;
		const info = vi.spyOn(logger, 'info');
		const onChange = vi.fn();
		const onWarning = vi.fn();
		cleanup = watchCueConfigFile(root, onChange, { onWarning });
		writeCueYamlAtomicSync(config, 'subscriptions: [b]\n');
		fs.utimesSync(config, stamp, stamp);
		await tickReconcileAndDebounce();
		expect(onChange).toHaveBeenCalledTimes(1);
		expect(onWarning).not.toHaveBeenCalled();
		expect(info).toHaveBeenCalledWith(expect.stringContaining('Missed config change'), 'CueConfig');
		await tickReconcileAndDebounce(60_000);
		expect(onChange).toHaveBeenCalledTimes(1);
	});

	it('detects creation/deletion and stops health polling on teardown', async () => {
		fs.unlinkSync(config);
		const onChange = vi.fn();
		cleanup = watchCueConfigFile(root, onChange);
		writeCueYamlAtomicSync(config, 'subscriptions: []\n');
		await tickReconcileAndDebounce();
		expect(onChange).toHaveBeenCalledTimes(1);
		fs.unlinkSync(config);
		await tickReconcileAndDebounce();
		expect(onChange).toHaveBeenCalledTimes(2);
		cleanup();
		writeCueYamlAtomicSync(config, 'subscriptions: [a]\n');
		await tickReconcileAndDebounce(60_000);
		expect(onChange).toHaveBeenCalledTimes(2);
	});

	it('retries a failed reload rather than marking stale runtime content reconciled', async () => {
		const onChange = vi.fn().mockImplementationOnce(() => {
			throw new Error('reload unavailable');
		});
		const onWarning = vi.fn();
		cleanup = watchCueConfigFile(root, onChange, { onWarning });
		writeCueYamlAtomicSync(config, 'subscriptions: [a]\n');
		await tickReconcileAndDebounce();
		expect(onWarning).toHaveBeenCalledWith(expect.stringContaining('Config reload failed'));
		await tickReconcileAndDebounce();
		expect(onChange).toHaveBeenCalledTimes(2);
	});
	it('alarms on watcher errors while retaining missed-change recovery', async () => {
		const onChange = vi.fn();
		const onWarning = vi.fn();
		cleanup = watchCueConfigFile(root, onChange, { onWarning });
		const watcher = vi.mocked(watch).mock.results.at(-1)!.value;
		watcher.emit('error', new Error('ENOSPC: watcher unavailable'));
		expect(onWarning).toHaveBeenCalledWith(expect.stringContaining('Config watcher unhealthy'));
		writeCueYamlAtomicSync(config, 'subscriptions: [a]\n');
		await tickReconcileAndDebounce();
		expect(onChange).toHaveBeenCalledTimes(1);
		expect(onWarning).toHaveBeenCalledTimes(1);
	});
	it('ignores a late native notification for loaded YAML using chokidar path separators', async () => {
		const loaded = readCueConfigFile(root);
		const onChange = vi.fn();
		cleanup = watchCueConfigFile(root, onChange, { getLoadedConfigFile: () => loaded });
		const watcher = vi.mocked(watch).mock.results.at(-1)!.value;
		watcher.emit('change', config.replace(/\\/g, '/'));
		await vi.advanceTimersByTimeAsync(1000);
		expect(onChange).not.toHaveBeenCalled();
	});

	it('compares disk bytes against runtime loaded snapshot even when file stat is unchanged', async () => {
		const staleLoaded = { filePath: config, raw: 'subscriptions: [old]\n' };
		const onChange = vi.fn();
		// Disk already holds 'subscriptions: []\n', whose stat never changes after watch starts.
		cleanup = watchCueConfigFile(root, onChange, {
			getLoadedConfigFile: () => staleLoaded,
		});

		await tickReconcileAndDebounce();

		expect(onChange).toHaveBeenCalledTimes(1);
	});
});
