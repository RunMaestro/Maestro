/**
 * The mode of one live ACP session, and Read-Only on top of it.
 *
 * ACP v1 has no read-only setting that a client can enforce. The nearest thing is a mode
 * that the agent's vendor documents as read-only, which the preset names. So a Read-Only
 * turn sets that mode before its prompt, runs only when the agent confirmed it, and ends
 * if the agent leaves the mode while it works.
 */

import type { ClientConnection } from '@agentclientprotocol/sdk';
import type { AcpModeChoice } from '../../../acp/capabilities';
import { getAcpPreset } from '../../../acp/presets';
import type { OmpLiveConfigOption } from '../../../ompWorkbench';
import { asRecord, nonEmptyString } from '../../../typeGuards';
import {
	AcpSetupError,
	isAcpRefusal,
	setAcpConfigOption,
	setAcpSessionMode,
	type AcpSdk,
	type AcpSetupProblem,
} from './client';
import { findAcpModeOption, parseAcpConfigOptions } from './session-config';
import type { AcpSessionRecord } from './session-record';

/** Runs a turn's prompt, and fails it when the session stops being what the turn needs. */
export type AcpTurnGuard = <T>(work: () => Promise<T>) => Promise<T>;

export class AcpSessionMode {
	/** The mode the session is in, as the agent last said. */
	current?: string;
	/** The modes the session offers. */
	offered: readonly AcpModeChoice[] = [];
	/** The config option that holds the mode, in a session that has no `modes`. */
	configId?: string;
	/** Hears of every mode the session says it is in. */
	onReport?: (modeId: string) => void;
	/** What a Read-Only turn changed, until the session is in another mode again. */
	private changed?: { readOnly: string; before: string };
	/** Counts what the agent said about its mode, so a caller can see that it said more. */
	reports = 0;
	private hasModeList = false;
	private optionValue?: string;
	/** The mode that Read-Only turns of this session use, once one asked for it. */
	private readOnlyId?: string;
	private held?: { modeId: string; fail: (error: AcpSetupError) => void };

	/** Read the answer that opened the session. */
	open(response: unknown): void {
		const answer = asRecord(response);
		const state = asRecord(answer?.modes);
		const current = nonEmptyString(state?.currentModeId);
		const options = parseAcpConfigOptions(answer?.configOptions);
		// Without the current mode there is nothing to go back to, so none can be offered.
		if (!current || !Array.isArray(state?.availableModes)) {
			this.reportOptions(options);
			return;
		}
		this.hasModeList = true;
		this.optionValue = findAcpModeOption(options)?.currentValue;
		this.offered = state.availableModes.flatMap((mode) => {
			const { id, name } = asRecord(mode) ?? {};
			const modeId = nonEmptyString(id);
			return modeId ? { id: modeId, name: nonEmptyString(name) ?? modeId } : [];
		});
		this.report(current);
	}

	/** The agent sent its config options, all of them. Often another option is what changed. */
	reportOptions(options: readonly OmpLiveConfigOption[]): void {
		const option = findAcpModeOption(options);
		if (this.hasModeList) {
			this.watchOption(option?.currentValue);
			return;
		}
		if (option) {
			this.configId = option.id;
			this.reports += 1;
			this.offered = option.options.map(({ value, name }) => ({ id: value, name }));
			if (option.currentValue !== this.current) this.report(option.currentValue);
		} else if (this.configId) {
			// The mode is gone, so nobody can say that the session is still read-only.
			this.configId = undefined;
			this.reports += 1;
			this.offered = [];
			this.current = undefined;
			this.held?.fail(leftReadOnly(undefined));
		}
	}

	/**
	 * Read an answer when an update about the mode came during its request. Nothing tells which
	 * is newer, so where they differ, the one that is not read-only counts.
	 */
	reportContested(options: readonly OmpLiveConfigOption[]): void {
		const inReadOnly = this.current !== undefined && this.current === this.readOnlyId;
		if (inReadOnly) this.reportOptions(options);
	}

	/**
	 * An agent with a mode list can have the option as well, and tell a change there only. An
	 * option that did not move says nothing, because the agent may not keep it up to date.
	 */
	private watchOption(value: string | undefined): void {
		const moved = value !== this.optionValue;
		this.optionValue = value;
		if (!value || !moved || value === this.current) return;
		// Any move away from read-only counts, also to a mode that the list does not have.
		if (this.current === this.readOnlyId || this.offers(value)) this.report(value);
	}

	offers(modeId: string): boolean {
		return this.offered.some(({ id }) => id === modeId);
	}

	/** A Read-Only turn is running, and ends if the mode changes. */
	get isHeld(): boolean {
		return this.held !== undefined;
	}

	/** The session is in this mode now. */
	report(modeId: string): void {
		this.current = modeId;
		this.reports += 1;
		// Whoever left the read-only mode chose the new one, so nothing is left to undo.
		if (this.changed && this.changed.readOnly !== modeId) this.changed = undefined;
		if (this.held && this.held.modeId !== modeId) this.held.fail(leftReadOnly(modeId));
		this.onReport?.(modeId);
	}

	/** Enter the read-only mode, and remember the mode it replaces. */
	async enterReadOnly(modeId: string, request: () => Promise<unknown>): Promise<boolean> {
		const before = this.current;
		this.readOnlyId = modeId;
		const entered = await this.change(modeId, request);
		if (entered && before && before !== modeId) this.changed = { readOnly: modeId, before };
		return entered;
	}

	/** The mode to go back to, or undefined when Maestro did not set the one it is in. */
	get modeBeforeReadOnly(): string | undefined {
		return this.changed && this.changed.readOnly === this.current ? this.changed.before : undefined;
	}

	/** Change the mode. False when the agent accepted the request and then said otherwise. */
	async change(modeId: string, request: () => Promise<unknown>): Promise<boolean> {
		const { reports, configId } = this;
		const answer = asRecord(await request());
		// The answer confirms the mode, unless the agent itself just named the mode it is in.
		const named = configId !== undefined && Array.isArray(answer?.configOptions);
		if (!named && this.reports === reports) this.report(modeId);
		return this.current === modeId;
	}

	/** Run `work`, and fail as soon as the session is in another mode. */
	async during<T>(modeId: string, work: () => Promise<T>): Promise<T> {
		this.readOnlyId = modeId;
		if (this.current !== modeId) throw leftReadOnly(this.current);
		const left = Promise.withResolvers<never>();
		this.held = { modeId, fail: left.reject };
		try {
			return await Promise.race([work(), left.promise]);
		} finally {
			this.held = undefined;
		}
	}
}

function leftReadOnly(modeId: string | undefined): AcpSetupError {
	return new AcpSetupError('read-only-left', `the agent changed to mode ${modeId ?? 'unknown'}`);
}

/** Ask for another mode in the way the session offers them. For {@link AcpSessionMode.change}. */
export async function requestAcpMode(
	sdk: AcpSdk,
	connection: ClientConnection,
	session: {
		sessionId: string;
		record: Pick<AcpSessionRecord, 'mode' | 'changeOption'>;
		limitMs?: number;
	},
	modeId: string
): Promise<unknown> {
	const { sessionId, record, limitMs } = session;
	const { configId } = record.mode;
	if (!configId) return setAcpSessionMode(sdk, connection, sessionId, modeId, limitMs);
	return record.changeOption(() =>
		setAcpConfigOption(sdk, connection, sessionId, configId, modeId, limitMs)
	);
}

/**
 * Put the session in the mode a turn needs, after it opened and before the prompt.
 *
 * A Read-Only turn gets a guard to run its prompt under, or throws the reason it cannot
 * run. Any other turn undoes what an earlier Read-Only turn changed. It never touches a
 * mode that Maestro did not set: the user or the agent chose that one.
 */
export async function applyAcpTurnMode(
	sdk: AcpSdk,
	connection: ClientConnection,
	turn: {
		sessionId: string;
		record: Pick<AcpSessionRecord, 'mode' | 'changeOption'>;
		readOnly: boolean;
		presetId?: unknown;
		limitMs?: number;
	}
): Promise<AcpTurnGuard | undefined> {
	const { mode } = turn.record;
	const request = (modeId: string) => () => requestAcpMode(sdk, connection, turn, modeId);

	if (!turn.readOnly) {
		const before = mode.modeBeforeReadOnly;
		if (!before) return undefined;
		const restored = await orRefuse('read-only-stuck', mode.change(before, request(before)));
		if (!restored) throw new AcpSetupError('read-only-stuck', NOT_CONFIRMED);
		return undefined;
	}

	const modeId = getAcpPreset(turn.presetId)?.readOnlyModeId;
	if (!modeId) {
		throw new AcpSetupError('read-only-unknown', 'Maestro knows no read-only mode for it');
	}
	if (!mode.offers(modeId)) {
		throw new AcpSetupError('read-only-unknown', `it does not offer its "${modeId}" mode`);
	}
	const entered = await orRefuse(
		'read-only-unavailable',
		mode.enterReadOnly(modeId, request(modeId))
	);
	if (!entered) throw new AcpSetupError('read-only-unavailable', NOT_CONFIRMED);
	return (work) => mode.during(modeId, work);
}

/**
 * Open the session in a mode the agent settings name. Returns what to tell the user when
 * the agent does not offer it or refuses it: the turn then runs in the agent's own mode.
 */
export async function applyAcpNamedMode(
	sdk: AcpSdk,
	connection: ClientConnection,
	session: {
		sessionId: string;
		record: Pick<AcpSessionRecord, 'mode' | 'changeOption'>;
		limitMs?: number;
	},
	modeId: string
): Promise<string[]> {
	const { mode } = session.record;
	if (mode.current === modeId) return [];
	if (mode.offers(modeId)) {
		try {
			const entered = await mode.change(modeId, () =>
				requestAcpMode(sdk, connection, session, modeId)
			);
			if (entered) return [];
		} catch (error) {
			if (!isAcpRefusal(error)) throw error;
		}
	}
	const used = mode.current ? `"${mode.current}"` : 'its own default';
	return [`The agent could not open as "${modeId}", so this message runs as ${used}.`];
}

const NOT_CONFIRMED = 'it did not confirm the change of mode';

/** Name an error the agent answered with. A lost process or sign-in explains itself. */
async function orRefuse<T>(problem: AcpSetupProblem, change: Promise<T>): Promise<T> {
	try {
		return await change;
	} catch (error) {
		if (!isAcpRefusal(error)) throw error;
		throw new AcpSetupError(problem, 'it refused the change of mode', error);
	}
}
