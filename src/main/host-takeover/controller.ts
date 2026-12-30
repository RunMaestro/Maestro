/**
 * Taking the data directory over from a headless host, without the window: what to ask the host,
 * when, and what to show. Pure of Electron.
 *
 * An idle host is asked to stop at once and the person sees only a short card. A busy one refuses,
 * and the person chooses: wait for its work, or stop it now. A wait asks again every second with
 * `hold`, so the host starts nothing new and the wait ends; a person who goes back simply stops
 * asking, and the host goes on (`HAND_OVER_HOLD_MS`).
 *
 * Each ask first reserves the directory (`takeover-reservation.ts`), so nobody starts another host
 * in the gap between this one's exit and the app's own claim.
 */

import {
	describeTakeoverHost,
	mergeTakeoverRows,
	takeoverWorkRows,
	type TakeoverAction,
	type TakeoverView,
	type TakeoverWorkRow,
} from '../../shared/hostTakeover';
import type { HostStatusReport, HostStopReply } from '../../shared/maestro-lib/client/host-control';
import { errorText } from '../../shared/serializeError';
import type { DataDirHolder } from '../app-lifecycle/data-dir-guard';

/** How often a wait asks the host again. Well inside `HAND_OVER_HOLD_MS`. */
export const WAIT_POLL_MS = 1_000;
/** How often an undecided window reads the work again, and a TUI's directory is looked at. */
export const IDLE_POLL_MS = 2_000;
/** A stopped host records how its turns ended before it goes. Past this something is wrong. */
export const HOST_EXIT_TIMEOUT_MS = 60_000;
const EXIT_POLL_MS = 200;

export interface TakeoverDeps {
	requestStop(input: { force?: boolean; hold?: boolean }): Promise<HostStopReply>;
	requestStatus(): Promise<HostStatusReport>;
	/** Take the directory's lock if nobody has it. Kept until this process ends. */
	tryClaim(): boolean;
	reserve(): void;
	unreserve(): void;
	show(view: TakeoverView): void;
	/** The directory is this process's: open the app. */
	open(): void;
	/** Open the app beside the host, which goes on. */
	attach(): void;
	quit(): void;
	sleep(ms: number): Promise<void>;
	now(): number;
}

export interface TakeoverController {
	start(): void;
	act(action: TakeoverAction): void;
}

export function createTakeoverController(
	holder: DataDirHolder,
	deps: TakeoverDeps
): TakeoverController {
	/** Each action starts a new flow and ends the one before it at its next step. */
	let flow = 0;
	let rows: TakeoverWorkRow[] = [];
	/** The host agreed to stop: there is no way back from here. */
	let stopping = false;

	const begin = (run: (current: () => boolean) => Promise<void>): void => {
		const id = ++flow;
		const current = () => flow === id;
		run(current).catch((error: unknown) => {
			if (current()) fail(errorText(error));
		});
	};

	const fail = (message: string): void => {
		if (!stopping) deps.unreserve();
		deps.show({ phase: 'failed', message });
	};

	const openApp = (): void => {
		flow += 1;
		// Renewed last: from here the reservation covers the restart.
		deps.reserve();
		deps.open();
	};

	const waitForExit = async (current: () => boolean): Promise<void> => {
		stopping = true;
		deps.show({ phase: 'taking-over' });
		const deadline = deps.now() + HOST_EXIT_TIMEOUT_MS;
		while (current()) {
			if (deps.tryClaim()) return openApp();
			if (deps.now() >= deadline) {
				return fail(
					`The background host (pid ${holder.pid}) agreed to stop but is still running. Try again in a moment.`
				);
			}
			deps.reserve();
			await deps.sleep(EXIT_POLL_MS);
		}
	};

	/** Ask the host to stop. A host that is gone by now is as good as one that agreed. */
	const ask = async (input: { force?: boolean; hold?: boolean }): Promise<HostStopReply> => {
		deps.reserve();
		try {
			return await deps.requestStop(input);
		} catch (error) {
			if (deps.tryClaim()) return { stopping: true };
			throw error;
		}
	};

	/** Show the work and keep it current until the person decides. */
	const choose = async (current: () => boolean, first?: TakeoverWorkRow[]): Promise<void> => {
		deps.unreserve();
		if (first) rows = first;
		if (first) deps.show({ phase: 'choose', rows });
		while (current()) {
			try {
				const status = await deps.requestStatus();
				if (!current()) return;
				rows = takeoverWorkRows(status.work);
				deps.show({
					phase: 'choose',
					// This window's own question is not a client.
					about: describeTakeoverHost({ ...status, clients: Math.max(0, status.clients - 1) }),
					rows,
				});
			} catch (error) {
				if (!current()) return;
				if (deps.tryClaim()) return openApp();
				throw error;
			}
			await deps.sleep(IDLE_POLL_MS);
		}
	};

	const takeOver = async (current: () => boolean): Promise<void> => {
		deps.show({ phase: 'taking-over' });
		const reply = await ask({});
		if (reply.stopping) return waitForExit(current);
		if (current()) await choose(current, takeoverWorkRows(reply.work));
	};

	const whenFinished = async (current: () => boolean): Promise<void> => {
		deps.show({ phase: 'waiting', rows });
		while (current()) {
			const reply = await ask({ hold: true });
			// It agreed, so it goes, whatever the person pressed meanwhile.
			if (reply.stopping) return begin(waitForExit);
			if (!current()) return;
			rows = mergeTakeoverRows(rows, takeoverWorkRows(reply.work));
			deps.show({ phase: 'waiting', rows });
			await deps.sleep(WAIT_POLL_MS);
		}
	};

	const now = async (): Promise<void> => {
		deps.show({ phase: 'taking-over' });
		await ask({ force: true });
		begin(waitForExit);
	};

	const waitForTui = async (current: () => boolean): Promise<void> => {
		deps.show({
			phase: 'tui',
			pid: holder.pid,
			...(holder.computer ? { computer: holder.computer } : {}),
		});
		while (current()) {
			if (deps.tryClaim()) return openApp();
			await deps.sleep(IDLE_POLL_MS);
		}
	};

	const start = (): void => {
		if (holder.kind === 'tui') begin(waitForTui);
		else if (stopping) begin(waitForExit);
		else begin(takeOver);
	};

	return {
		start,
		act(action) {
			if (action === 'quit') {
				flow += 1;
				if (!stopping) deps.unreserve();
				deps.quit();
				return;
			}
			if (action === 'retry') return start();
			if (stopping || holder.kind === 'tui') return;
			if (action === 'attach') {
				flow += 1;
				deps.unreserve();
				deps.attach();
				return;
			}
			if (action === 'when-finished') begin(whenFinished);
			else if (action === 'now') begin(now);
			else if (action === 'back') begin((current) => choose(current));
		},
	};
}
