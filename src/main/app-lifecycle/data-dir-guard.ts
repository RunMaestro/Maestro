/**
 * Desktop guard for the data directory (requirement CO-5).
 *
 * A headless runtime (a TUI hosting in process, or a detached `maestro-cli host`)
 * is the only writer of the data directory while it runs. If the desktop loaded
 * its stores on top of one, the desktop's next flush would overwrite the
 * runtime's writes. So the desktop takes the same lock the runtime takes, in
 * mode `desktop`, before it touches a store, and does not load when a headless
 * runtime already holds the directory: it opens the hand-over window instead.
 *
 * It acquires rather than only checks (RT2): the desktop publishes
 * `cli-server.json` seconds after its stores load, and only the lock closes that
 * start race for a TUI launching in the gap.
 *
 * Design: `Plans/maestro-tui-runtime.md` section 4.4.
 */

import {
	acquireDataDirLock,
	type DataDirLock,
	type DataDirLockResult,
	type DataDirRefusal,
} from '../../shared/maestro-lib/runtime/data-dir-lock';
import { clearTakeover } from '../../shared/maestro-lib/runtime/takeover-reservation';
import { resolveMaestroPaths } from '../../shared/maestro-lib/paths/resolve';

export type DataDirClaim =
	/** This process holds the lock. Call `release` on quit. */
	| { outcome: 'claimed'; release: () => void }
	/**
	 * A headless runtime holds the directory. The desktop must not load: it asks the host to hand
	 * over instead (`src/main/host-takeover/`). A TUI serves nothing, so it cannot be asked.
	 */
	| { outcome: 'blocked'; holder: DataDirHolder }
	/**
	 * Carry on without the lock: another desktop owns it (the single-instance lock
	 * quits this one and focuses that one), or the lock could not be taken at all
	 * (a read-only directory must not brick the app).
	 */
	| { outcome: 'proceed'; reason: string };

export interface DataDirHolder {
	kind: 'host' | 'tui';
	pid: number;
	/** Epoch ms, when known. */
	startedAt?: number;
	/** The computer a TUI says it runs on. */
	computer?: string;
}

export interface DataDirGuardDeps {
	acquire?: typeof acquireDataDirLock;
	/** Called once, with the reason, if the lock is taken over while the desktop runs. */
	onLost?: (reason: string) => void;
}

/** Who has the directory, when a refusal means "a headless runtime has it", or null for any other. */
function headlessHolder(refusal: DataDirRefusal): DataDirHolder | null {
	const started = (at: string | number | undefined): { startedAt?: number } => {
		const time = typeof at === 'string' ? Date.parse(at) : at;
		return time && Number.isFinite(time) ? { startedAt: time } : {};
	};
	if (refusal.reason === 'held') {
		const { holder } = refusal;
		return {
			kind: 'tui',
			pid: holder.pid,
			...started(holder.startedAt),
			...(holder.host ? { computer: holder.host } : {}),
		};
	}
	if (refusal.reason === 'host-running' && refusal.host.kind === 'headless') {
		return { kind: 'host', pid: refusal.host.pid ?? 0, ...started(refusal.host.startedAt) };
	}
	return null;
}

/**
 * Take the data directory for the desktop, or say why not. Pure of Electron:
 * the caller opens the hand-over window, so a test needs neither.
 */
export function claimDataDirForDesktop(
	userDataDir: string,
	deps: DataDirGuardDeps = {}
): DataDirClaim {
	const acquire = deps.acquire ?? acquireDataDirLock;
	// This runs at module load, before the stores exist. A guard that throws (an unreadable
	// bootstrap file, a lock file it cannot write) must never be the reason the app does not
	// open: the desktop then starts as it did before there was a guard.
	let result: DataDirLockResult;
	try {
		const paths = resolveMaestroPaths({ env: { MAESTRO_USER_DATA: userDataDir } });
		result = acquire(paths, 'desktop');
	} catch (error) {
		return {
			outcome: 'proceed',
			reason: `the lock could not be checked (${error instanceof Error ? error.message : String(error)})`,
		};
	}

	if (!result.ok) {
		const holder = headlessHolder(result.refusal);
		if (holder) return { outcome: 'blocked', holder };
		return { outcome: 'proceed', reason: result.refusal.message };
	}

	const lock: DataDirLock = result.lock;
	try {
		// The lock says it from here on.
		clearTakeover(userDataDir);
	} catch {
		// It expires by itself within the minute.
	}
	const stopHeartbeat = lock.startHeartbeat((reason) => deps.onLost?.(reason));
	return {
		outcome: 'claimed',
		release: () => {
			stopHeartbeat();
			lock.release();
		},
	};
}
