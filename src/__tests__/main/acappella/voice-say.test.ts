/**
 * @file voice-say.test.ts
 * @description `maestro-cli voice say`: one typed line through the Operator's
 * planner and executor with no session. A dry run never reaches the executor, a
 * plan that asks first runs only on yes, a terminal run is typed and held unless
 * yes was given, and a line that is not a command runs nothing.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { sayOperatorLine } from '../../../main/acappella/voice-say';
import {
	OperatorPaletteCache,
	PALETTE_COMMANDS_FIRST_READ_MS,
	carryOutOperatorPlan,
} from '../../../main/acappella/operator-line';
import {
	VoiceDispatchError,
	type VoiceOperatorExecutor,
} from '../../../main/acappella/voice-session-service';
import {
	VOICE_SAY_NOT_A_COMMAND,
	VOICE_SAY_RUN_HELD,
	VOICE_SAY_SEND_HELD,
} from '../../../shared/acappella/voice-control';
import type { OperatorAction, OperatorResult } from '../../../shared/acappella/operator';
import type { RosterAgent } from '../../../shared/acappella/protocol';
import type { PaletteCommandInfo } from '../../../shared/interfaceNavigation';

const ROSTER: RosterAgent[] = [
	{ sessionId: 'a-backend', name: 'Backend', agentType: 'claude-code', cwd: '/repo', tabs: [] },
];

const COMMANDS: PaletteCommandInfo[] = [{ id: 'closeAll', label: 'Close All Tabs' }];

function door(operate: VoiceOperatorExecutor, commands: PaletteCommandInfo[] = COMMANDS) {
	return {
		getRoster: () => ROSTER,
		palette: new OperatorPaletteCache(async () => commands),
		operate,
	};
}

/** An executor that succeeds quietly and records what it was asked to do. */
function recordingExecutor() {
	const performed: OperatorAction[] = [];
	const operate = vi.fn(
		async (
			action: OperatorAction,
			_context: { roster: RosterAgent[] }
		): Promise<OperatorResult> => {
			performed.push(action);
			return { ok: true, spoken: `Did ${action.kind}.`, quiet: true };
		}
	);
	return { operate, performed };
}

describe('sayOperatorLine', () => {
	it('runs nothing for a line that is not a command, and says so', async () => {
		const { operate } = recordingExecutor();

		const result = await sayOperatorLine(
			'can you refactor the authentication module so the login tests stop failing on windows',
			door(operate)
		);

		expect(result).toEqual({
			plan: null,
			summary: null,
			outcome: 'not-a-command',
			steps: [],
			line: VOICE_SAY_NOT_A_COMMAND,
		});
		expect(operate).not.toHaveBeenCalled();
	});

	it('reads "again" as no command: a typed line has no last plan to repeat', async () => {
		const { operate } = recordingExecutor();

		const first = await sayOperatorLine('next tab', door(operate));
		const again = await sayOperatorLine('again', door(operate));

		expect(first.outcome).toBe('ran');
		expect(again.outcome).toBe('not-a-command');
		expect(operate).toHaveBeenCalledTimes(1);
	});

	it('returns the plan of a dry run and never calls the executor', async () => {
		const { operate } = recordingExecutor();

		const result = await sayOperatorLine('collapse the left panel', door(operate), {
			dryRun: true,
		});

		expect(result.outcome).toBe('planned');
		expect(result.summary).toBe('panel');
		expect(result.plan).toEqual({
			kind: 'run',
			actions: [{ kind: 'panel', side: 'left', mode: 'close' }],
		});
		expect(result.steps).toEqual([]);
		expect(operate).not.toHaveBeenCalled();
	});

	it('runs each step of a certain plan in order and reports each line', async () => {
		const { operate, performed } = recordingExecutor();

		const result = await sayOperatorLine(
			'collapse the left panel and then open the right panel',
			door(operate)
		);

		expect(result.outcome).toBe('ran');
		expect(result.summary).toBe('panel+panel');
		expect(performed.map((action) => action.kind)).toEqual(['panel', 'panel']);
		expect(result.steps).toEqual([
			{ action: 'panel', ok: true, line: 'Did panel.' },
			{ action: 'panel', ok: true, line: 'Did panel.' },
		]);
		// The roster the plan was made against is the one the executor is handed.
		expect(operate.mock.calls[0][1]).toEqual({ roster: ROSTER });
	});

	it('asks instead of running a plan that needs a yes', async () => {
		const { operate } = recordingExecutor();

		const result = await sayOperatorLine('close all tabs', door(operate));

		expect(result.outcome).toBe('question');
		expect(result.summary).toBe('confirm');
		expect(result.line).toBe('Close All Tabs. Say yes to confirm.');
		expect(result.steps).toEqual([]);
		expect(operate).not.toHaveBeenCalled();
	});

	it('runs a plan that needs a yes when yes was given', async () => {
		const { operate, performed } = recordingExecutor();

		const result = await sayOperatorLine('close all tabs', door(operate), { yes: true });

		expect(result.outcome).toBe('ran');
		expect(performed).toEqual([{ kind: 'run-command', id: 'closeAll', label: 'Close All Tabs' }]);
		expect(result.steps).toHaveLength(1);
	});

	it('types a terminal run and holds it without yes, as a spoken one waits for "yes"', async () => {
		const { operate, performed } = recordingExecutor();

		const result = await sayOperatorLine('run git status in the terminal', door(operate));

		expect(performed).toEqual([expect.objectContaining({ kind: 'terminal-input', submit: false })]);
		expect(result.outcome).toBe('question');
		expect(result.line).toBe(VOICE_SAY_RUN_HELD);
		expect(result.steps[0]).toMatchObject({ action: 'terminal-input', ok: true, held: true });
	});

	it('types dictated words and holds the send without yes: no prompt reaches an agent', async () => {
		const { operate, performed } = recordingExecutor();

		const held = await sayOperatorLine('dictate ship it and send it', door(operate));
		expect(performed).toEqual([
			expect.objectContaining({ kind: 'composer-input', text: 'ship it', submit: false }),
		]);
		expect(held.outcome).toBe('question');
		expect(held.line).toBe(VOICE_SAY_SEND_HELD);

		const sent = await sayOperatorLine('dictate ship it and send it', door(operate), { yes: true });
		expect(performed[1]).toMatchObject({ kind: 'composer-input', text: 'ship it', submit: true });
		expect(sent.outcome).toBe('ran');
	});

	it('submits a terminal run when yes was given', async () => {
		const { operate, performed } = recordingExecutor();

		const result = await sayOperatorLine('run git status in the terminal', door(operate), {
			yes: true,
		});

		expect(performed).toEqual([expect.objectContaining({ kind: 'terminal-input', submit: true })]);
		expect(result.outcome).toBe('ran');
		expect(result.steps[0].held).toBeUndefined();
	});

	it('ends the sequence at a step that fails with a known dispatch error', async () => {
		const operate = vi.fn(async () => {
			throw new VoiceDispatchError('Maestro window is not available');
		});

		const result = await sayOperatorLine(
			'collapse the left panel and then open the right panel',
			door(operate)
		);

		expect(result.outcome).toBe('failed');
		expect(result.steps).toEqual([
			{ action: 'panel', ok: false, line: 'Maestro window is not available' },
		]);
		expect(operate).toHaveBeenCalledTimes(1);
	});

	it('lets an unknown error through, because that one is a bug', async () => {
		const operate = vi.fn(async () => {
			throw new Error('boom');
		});

		await expect(sayOperatorLine('collapse the left panel', door(operate))).rejects.toThrow('boom');
	});
});

describe('carryOutOperatorPlan', () => {
	it('stops a run at the first step that resolves false', async () => {
		const step = vi.fn(async () => false);
		const steps = { step, confirm: vi.fn(), ask: vi.fn(), refuse: vi.fn() };

		const ran = await carryOutOperatorPlan(
			{
				kind: 'run',
				actions: [{ kind: 'dismiss' }, { kind: 'close-tab' }],
			},
			steps
		);

		expect(ran).toBe(false);
		expect(step).toHaveBeenCalledTimes(1);
		expect(step).toHaveBeenCalledWith({ kind: 'dismiss' }, true);
	});

	it('reports a run that finished every step, which is what "again" repeats', async () => {
		const step = vi.fn(async () => true);
		const steps = { step, confirm: vi.fn(), ask: vi.fn(), refuse: vi.fn() };

		const ran = await carryOutOperatorPlan(
			{ kind: 'run', actions: [{ kind: 'dismiss' }, { kind: 'close-tab' }] },
			steps
		);

		expect(ran).toBe(true);
		expect(step).toHaveBeenCalledTimes(2);
	});

	it('hands each other plan kind to its own handler, and none of them counts as run', async () => {
		const steps = { step: vi.fn(), confirm: vi.fn(), ask: vi.fn(), refuse: vi.fn() };
		const refuse = { kind: 'refuse', spoken: 'No.', tentative: true } as const;

		const ran = await carryOutOperatorPlan(refuse, steps);

		expect(ran).toBe(false);
		expect(steps.refuse).toHaveBeenCalledWith(refuse);
		expect(steps.step).not.toHaveBeenCalled();
	});
});

describe('OperatorPaletteCache', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('waits for the first read, then plans with its rows', async () => {
		const palette = new OperatorPaletteCache(async () => COMMANDS);

		await palette.ready();

		expect(palette.commands).toEqual(COMMANDS);
	});

	it('gives up on a window that never answers the first read', async () => {
		const palette = new OperatorPaletteCache(() => new Promise(() => {}));

		const ready = palette.ready();
		await vi.advanceTimersByTimeAsync(PALETTE_COMMANDS_FIRST_READ_MS);
		await ready;

		expect(palette.commands).toEqual([]);
	});

	it('keeps the same array while the rows do not change', async () => {
		const read = vi.fn(async () => [...COMMANDS]);
		const palette = new OperatorPaletteCache(read);

		await palette.refresh();
		const first = palette.commands;
		await palette.refresh();

		expect(read).toHaveBeenCalledTimes(2);
		expect(palette.commands).toBe(first);
	});
});

describe('sayOperatorLine: a press the window holds back', () => {
	const held: OperatorResult = {
		ok: false,
		spoken: 'Delete. Say yes to confirm.',
		confirm: { kind: 'press', request: { action: 'press', name: 'delete', confirm: true } },
	};
	const operate = () =>
		vi.fn(
			async (action: OperatorAction): Promise<OperatorResult> =>
				action.kind === 'press' && action.request.confirm
					? { ok: true, spoken: 'Pressed Delete.' }
					: held
		);

	it('asks without yes, and presses with it', async () => {
		const asked = operate();
		expect(await sayOperatorLine('press delete', door(asked))).toMatchObject({
			outcome: 'question',
			line: held.spoken,
		});
		expect(asked).toHaveBeenCalledTimes(1);

		const pressed = operate();
		expect(await sayOperatorLine('press delete', door(pressed), { yes: true })).toMatchObject({
			outcome: 'ran',
		});
		expect(pressed).toHaveBeenLastCalledWith(held.confirm, expect.anything());
	});
});
