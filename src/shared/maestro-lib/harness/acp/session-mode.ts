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
import { asRecord, nonEmptyString } from '../../../typeGuards';
import {
	AcpSetupError,
	isAcpRefusal,
	setAcpSessionMode,
	type AcpSdk,
	type AcpSetupProblem,
} from './client';

/** Runs a turn's prompt, and fails it when the session stops being what the turn needs. */
export type AcpTurnGuard = <T>(work: () => Promise<T>) => Promise<T>;

export class AcpSessionMode {
	/** The mode the session is in, as the agent last said. */
	current?: string;
	/** The modes the session offers. */
	offered: readonly AcpModeChoice[] = [];
	/** Hears of every mode the session says it is in. */
	onReport?: (modeId: string) => void;
	/** What a Read-Only turn changed, until the session is in another mode again. */
	private changed?: { readOnly: string; before: string };
	private reports = 0;
	private held?: { modeId: string; fail: (error: AcpSetupError) => void };

	/** Read `modes` of the answer that opened the session. */
	open(modes: unknown): void {
		const state = asRecord(modes);
		const current = nonEmptyString(state?.currentModeId);
		// Without the current mode there is nothing to go back to, so none can be offered.
		if (!current || !Array.isArray(state?.availableModes)) return;
		this.offered = state.availableModes.flatMap((mode) => {
			const { id, name } = asRecord(mode) ?? {};
			const modeId = nonEmptyString(id);
			return modeId ? { id: modeId, name: nonEmptyString(name) ?? modeId } : [];
		});
		this.report(current);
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
		const { reports } = this;
		await request();
		// The answer confirms the mode, unless the agent itself just named the mode it is in.
		if (this.reports === reports) this.report(modeId);
		return this.current === modeId;
	}

	/** Run `work`, and fail as soon as the session is in another mode. */
	async during<T>(modeId: string, work: () => Promise<T>): Promise<T> {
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
		mode: AcpSessionMode;
		readOnly: boolean;
		presetId?: unknown;
		limitMs?: number;
	}
): Promise<AcpTurnGuard | undefined> {
	const { mode } = turn;
	const request = (modeId: string) => () =>
		setAcpSessionMode(sdk, connection, turn.sessionId, modeId, turn.limitMs);

	if (!turn.readOnly) {
		const before = mode.modeBeforeReadOnly;
		if (!before) return undefined;
		const restored = await orRefuse('read-only-stuck', mode.change(before, request(before)));
		if (!restored) throw new AcpSetupError('read-only-stuck', NOT_CONFIRMED);
		return undefined;
	}

	const modeId = getAcpPreset(turn.presetId)?.readOnlyModeId;
	if (!modeId) {
		throw new AcpSetupError('read-only-unavailable', 'Maestro knows no read-only mode for it');
	}
	if (!mode.offers(modeId)) {
		throw new AcpSetupError('read-only-unavailable', `it does not offer its "${modeId}" mode`);
	}
	const entered = await orRefuse(
		'read-only-unavailable',
		mode.enterReadOnly(modeId, request(modeId))
	);
	if (!entered) throw new AcpSetupError('read-only-unavailable', NOT_CONFIRMED);
	return (work) => mode.during(modeId, work);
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
