/**
 * One Operator sentence: planned against the roster and the command palette,
 * then carried out step by step.
 *
 * Two doors share it. A spoken line in Conductor mode reaches it through
 * `VoiceSessionService.runTurn()`, and `maestro-cli voice say` reaches it with a
 * typed line, no microphone and no session (`voice-say.ts`). Both plan with
 * {@link planOperatorLine} against an {@link OperatorPaletteCache} and walk the
 * plan with {@link carryOutOperatorPlan}, so a sentence said and the same
 * sentence typed cannot be read or run differently. What each door does around
 * a step (speak it, or print it) is its own.
 *
 * The session's early look, which may end an utterance at a pause, reads the
 * words so far with {@link instantOperatorLine} against the same context.
 */

import {
	instantCommandPlan,
	planOperatorIntent,
	type OperatorIntentContext,
	type OperatorPlan,
} from '../../shared/acappella/operator-intent';
import type { OperatorAction } from '../../shared/acappella/operator';
import type { RosterAgent } from '../../shared/acappella/protocol';
import type { PaletteCommandInfo } from '../../shared/interfaceNavigation';
import { logger } from '../utils/logger';

const LOG_CONTEXT = 'ACappella';

/** How long the command palette's rows are planned against before they are read again. */
export const PALETTE_COMMANDS_FRESH_MS = 5_000;

/** The longest a plan waits for the FIRST read of the command palette. */
export const PALETTE_COMMANDS_FIRST_READ_MS = 1_500;

/** The longest a turn waits for a read of the window. It answers in a few milliseconds. */
export const WINDOW_READ_MS = 250;

/**
 * A read of the window that a turn can do without: null when it fails or takes
 * longer than {@link WINDOW_READ_MS}, so a window that is stuck holds up nothing.
 */
export async function readBriefly<T>(
	read: () => Promise<T | null>,
	what: string
): Promise<T | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			read(),
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), WINDOW_READ_MS);
			}),
		]);
	} catch (error) {
		logger.warn(
			`Could not read ${what} for the Operator: ${(error as Error).message}`,
			LOG_CONTEXT
		);
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The command palette's rows, as the planner sees them.
 *
 * The rows change with the agent in front ("View Agent Memories for X") and with
 * what is running, so every plan asks for a fresh read. A plan never waits on
 * the answer once one is held: a command is run by id against the window's own
 * live list, so a stale row costs a wrong label, never a wrong action.
 */
/** What a sentence can call the modal on top, and the tabs inside it. */
export interface OpenModalNames {
	name: string;
	tabs: readonly string[];
}

export class OperatorPaletteCache {
	/**
	 * The rows as last read. The array is replaced only when its content changes:
	 * the planner caches its index on this identity.
	 */
	private rows: readonly PaletteCommandInfo[] = [];
	private rowsKey = '';
	private readAt = 0;
	private refreshing: Promise<void> | null = null;
	private openModal: OpenModalNames | null = null;

	/**
	 * @param read The window's palette, or null when it cannot answer. Absent: no palette.
	 * @param readModal The modal on top. Absent: none is planned against.
	 */
	constructor(
		private readonly read?: () => Promise<PaletteCommandInfo[] | null>,
		private readonly readModal?: () => Promise<OpenModalNames | null>
	) {}

	/** The modal on top, as last read. */
	get modal(): OpenModalNames | null {
		return this.openModal;
	}

	/**
	 * Read the modal on top again. Unlike the palette this is waited for every
	 * time, briefly: a modal opens and closes between two sentences, and a tab
	 * that is gone must not be planned against.
	 */
	private async refreshModal(): Promise<void> {
		if (!this.readModal) return;
		this.openModal = await readBriefly(this.readModal, 'the modal on top');
	}

	/** The rows to plan with. Empty until the window has answered once. */
	get commands(): readonly PaletteCommandInfo[] {
		return this.rows;
	}

	/** Read the rows again, in the background. Concurrent calls share one read. */
	refresh(): Promise<void> {
		if (!this.read) return Promise.resolve();
		this.refreshing ??= this.read()
			.then((commands) => {
				if (!commands) return;
				const key = JSON.stringify(commands);
				if (key !== this.rowsKey) {
					this.rowsKey = key;
					this.rows = commands;
				}
				this.readAt = Date.now();
			})
			.catch((error: unknown) => {
				logger.warn(
					`Could not read the command palette for the Operator: ${(error as Error).message}`,
					LOG_CONTEXT
				);
			})
			.finally(() => {
				this.refreshing = null;
			});
		return this.refreshing;
	}

	/**
	 * Rows good enough to plan with. The first read is waited for (briefly: a
	 * window that does not answer must not hold a command hostage); every later
	 * one refreshes behind the caller.
	 */
	async ready(): Promise<void> {
		await Promise.all([this.readyCommands(), this.refreshModal()]);
	}

	private async readyCommands(): Promise<void> {
		if (!this.read) return;
		if (Date.now() - this.readAt < PALETTE_COMMANDS_FRESH_MS) return;
		const refresh = this.refresh();
		if (this.readAt > 0) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			refresh,
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, PALETTE_COMMANDS_FIRST_READ_MS);
			}),
		]);
		clearTimeout(timer);
	}
}

/** What a sentence is read against: the roster, the palette as last read, and what "again" repeats. */
function lineContext(
	roster: readonly RosterAgent[],
	palette: OperatorPaletteCache,
	lastActions?: readonly OperatorAction[]
): OperatorIntentContext {
	return {
		roster,
		commands: palette.commands,
		...(palette.modal ? { modalName: palette.modal.name, modalTabs: palette.modal.tabs } : {}),
		...(lastActions?.length ? { lastActions } : {}),
	};
}

/**
 * What a sentence asks of the interface, against the roster and the palette as
 * last read. `lastActions` is what "again" repeats: a voice session passes the
 * last plan it ran, `maestro-cli voice say` has none.
 */
export function planOperatorLine(
	text: string,
	roster: readonly RosterAgent[],
	palette: OperatorPaletteCache,
	lastActions?: readonly OperatorAction[]
): OperatorPlan | null {
	return planOperatorIntent(text, lineContext(roster, palette, lastActions));
}

/**
 * The plan of a sentence that may end the moment its speaker pauses
 * (`instantCommandPlan`), read against exactly what {@link planOperatorLine}
 * reads it against, so the early look and the turn it ends cannot disagree.
 */
export function instantOperatorLine(
	text: string,
	roster: readonly RosterAgent[],
	palette: OperatorPaletteCache,
	lastActions?: readonly OperatorAction[]
): OperatorPlan | null {
	return instantCommandPlan(text, lineContext(roster, palette, lastActions));
}

/** What a door does with each kind of plan. */
export interface OperatorPlanSteps {
	/**
	 * Perform one action. `more` is true when more actions follow in the same
	 * breath. Resolves false to end the sequence (the step failed, or asked).
	 */
	step(action: OperatorAction, more: boolean): Promise<boolean>;
	/** One action that needs a yes first. */
	confirm(plan: Extract<OperatorPlan, { kind: 'confirm' }>): Promise<void>;
	/** Two or more things fit: the options to pick from. */
	ask(plan: Extract<OperatorPlan, { kind: 'ask' }>): Promise<void>;
	/** About the interface, but nothing in it can be done. */
	refuse(plan: Extract<OperatorPlan, { kind: 'refuse' }>): Promise<void>;
}

/**
 * Carry out what the planner read: run it, ask before it, or say there is no
 * such control. Several actions said in one breath run in order, and the first
 * step that resolves false ends the sequence.
 *
 * @returns true when a `run` plan ran every one of its steps. A question, a
 *          refusal, or a sequence cut short is false.
 */
export async function carryOutOperatorPlan(
	plan: OperatorPlan,
	steps: OperatorPlanSteps
): Promise<boolean> {
	switch (plan.kind) {
		case 'run':
			for (const [index, action] of plan.actions.entries()) {
				if (!(await steps.step(action, index < plan.actions.length - 1))) return false;
			}
			return true;
		case 'confirm':
			await steps.confirm(plan);
			return false;
		case 'ask':
			await steps.ask(plan);
			return false;
		case 'refuse':
			await steps.refuse(plan);
			return false;
	}
}
