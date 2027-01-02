import { describe, expect, it, vi } from 'vitest';

import type { TurnRefusal } from '../../../modelRefusal';
import {
	createUnattendedSideStep,
	runSideSteppedTurn,
	type EndedAttempt,
	type SideStepAttempt,
	type UnattendedTurn,
	provesNoTool,
} from '../unattended';

const SETTINGS: Record<string, unknown> = {
	refusalSideStepEnabled: true,
	refusalSideStepContext: 'auto',
	modelMap: { refusal: { type: 'provider', agentId: 'claude-code', modelId: 'claude-sonnet-5-6' } },
};

function refusal(overrides: Partial<TurnRefusal> = {}): TurnRefusal {
	return {
		refusal: { model: 'claude-opus-5-6', category: 'cyber', eventId: 'row-1' },
		recovered: false,
		...overrides,
	};
}

function plan(overrides: Partial<UnattendedTurn> & { settings?: Record<string, unknown> } = {}) {
	const { settings, ...turn } = overrides;
	const values = { ...SETTINGS, ...settings };
	return createUnattendedSideStep({
		read: (key) => values[key],
		turn: { provider: 'claude-code', model: 'claude-opus-5-6' },
		prompt: 'scan the host',
		where: {},
		...turn,
	});
}

const refused = (overrides: Partial<TurnRefusal> = {}): EndedAttempt => ({
	refusal: refusal(overrides),
	succeeded: false,
	stopped: false,
	sessionId: 'sess-refused',
});

describe('createUnattendedSideStep', () => {
	it.each([
		['the setting is off', { settings: { refusalSideStepEnabled: false } }],
		['no Refusal model is set', { settings: { modelMap: {} } }],
		['the provider reports no refusal', { turn: { provider: 'codex' } }],
		[
			'the turn already runs on the Refusal model',
			{ turn: { provider: 'claude-code', model: 'claude-sonnet-5-6' } },
		],
	])('leaves the turn alone when %s', (_why, overrides) => {
		expect(plan(overrides)).toBeNull();
	});

	it('asks a refused turn that did nothing again in a clean session', async () => {
		const recordOutcome = vi.fn();
		const steps = plan({ recordOutcome })!;
		expect(steps.first).toMatchObject({ kind: 'own', disableProviderFallback: true });

		const next = await steps.next(refused());
		expect(next).toMatchObject({
			kind: 'refusal-model',
			prompt: 'scan the host',
			target: { provider: 'claude-code', model: 'claude-sonnet-5-6' },
		});
		expect(next?.resumeSessionId).toBeUndefined();

		expect(await steps.next({ succeeded: true, stopped: false })).toBeNull();
		expect(recordOutcome).toHaveBeenCalledExactlyOnceWith('row-1', 'side-stepped');
	});

	it('resumes the refused session when the turn had worked in it', async () => {
		const next = await plan({ prompt: '/audit now' })!.next(
			refused({ toolCalls: [{ name: 'Bash', input: { command: 'git push' } }] })
		);
		expect(next?.resumeSessionId).toBe('sess-refused');
		// A slash command is read only at the start of a request.
		expect(next?.prompt.startsWith('/audit now\n')).toBe(true);
		expect(next?.prompt).toContain('do not repeat a step');
	});

	it('sends what was done as a list when the Refusal model cannot hold the session', async () => {
		const next = await plan()!.next(
			refused({
				contextTokens: 190_000,
				toolCalls: [{ name: 'Bash', input: { command: 'git push origin main' } }],
			})
		);
		expect(next?.kind).toBe('refusal-model');
		expect(next?.resumeSessionId).toBeUndefined();
		expect(next?.prompt).toContain('git push origin main');
	});

	it('goes to the own model when the turn leans on a conversation the Refusal model cannot get', async () => {
		const recordOutcome = vi.fn();
		const next = await plan({
			resumeSessionId: 'sess-old',
			settings: { refusalSideStepContext: 'relevant' },
			recordOutcome,
		})!.next(refused());
		expect(next).toMatchObject({
			kind: 'own-fallback',
			disableProviderFallback: false,
			resumeSessionId: 'sess-refused',
		});
		expect(recordOutcome).toHaveBeenCalledExactlyOnceWith('row-1', 'side-step-failed');
	});

	it.each([
		['fails', { succeeded: false, stopped: false }],
		['refuses too', { refusal: refusal(), succeeded: false, stopped: false }],
	])(
		'ends on the own model with its own fallback when the Refusal model %s',
		async (_how, ended) => {
			const steps = plan()!;
			await steps.next(refused());
			const last = await steps.next(ended);
			expect(last).toMatchObject({ kind: 'own-fallback', disableProviderFallback: false });
			expect(last?.target).toBeUndefined();
			// Whatever that attempt comes to is the turn's result.
			expect(await steps.next(refused())).toBeNull();
		}
	);

	describe('with more than one Refusal model', () => {
		const slot = (agentId: string, modelId: string) => ({ type: 'provider', agentId, modelId });
		const models = (...refusal: object[]) => ({ settings: { modelMap: { refusal } } });
		const two = models(slot('claude-code', 'claude-sonnet-5-6'), slot('codex', 'gpt'));
		const answered = { succeeded: true, stopped: false, reply: "I can't help with that." };
		const declined = async () => ({ status: 'declined', step: 's', quote: 'q' }) as const;

		it.each([
			['fails', { succeeded: false, stopped: false }],
			['refuses too', { refusal: refusal(), succeeded: false, stopped: false }],
		])('asks the next one when one %s, then the own model', async (_how, ended) => {
			const recordOutcome = vi.fn();
			const steps = plan({ ...two, recordOutcome })!;
			await steps.next(refused());
			const second = await steps.next(ended);
			expect(second).toMatchObject({ kind: 'refusal-model', target: { provider: 'codex' } });
			expect(recordOutcome).not.toHaveBeenCalled();
			expect((await steps.next(ended))?.kind).toBe('own-fallback');
			expect(recordOutcome).toHaveBeenCalledExactlyOnceWith('row-1', 'side-step-failed');
		});

		it('passes over the model that refused and one the caller cannot run', async () => {
			const steps = plan({
				...models(
					slot('claude-code', 'claude-opus-5-6'),
					slot('codex', 'gpt'),
					slot('claude-code', 'claude-sonnet-5-6')
				),
				cannotRun: (target) => (target.provider === 'codex' ? 'Not here.' : null),
			})!;
			expect(await steps.next(refused())).toMatchObject({
				target: { provider: 'claude-code', model: 'claude-sonnet-5-6' },
			});
			expect((await steps.next({ succeeded: false, stopped: false }))?.kind).toBe('own-fallback');
		});

		it('asks the next one when a reply declines in prose and nothing was done', async () => {
			const steps = plan({ ...two, judge: declined })!;
			await steps.next(refused());
			expect(await steps.next({ ...answered, usedTools: false })).toMatchObject({
				kind: 'refusal-model',
				target: { provider: 'codex' },
			});
			// The last one's reply stands, whatever it says.
			expect(await steps.next({ ...answered, usedTools: false })).toBeNull();
		});

		it.each([
			['ran a tool', { usedTools: true }],
			['may have run a tool', {}],
		])('keeps a declining reply of a turn that %s', async (_why, ended) => {
			const judge = vi.fn(declined);
			const steps = plan({ ...two, judge })!;
			await steps.next(refused());
			expect(await steps.next({ ...answered, ...ended })).toBeNull();
			expect(judge).not.toHaveBeenCalled();
		});

		it('keeps a reply the judge does not call a decline', async () => {
			const judge = async () => ({ status: 'clear', reason: 'blocked' }) as const;
			const steps = plan({ ...two, judge })!;
			await steps.next(refused());
			expect(await steps.next({ ...answered, usedTools: false })).toBeNull();
		});
	});

	describe('a Refusal model that did something before it was passed on from', () => {
		const settings = {
			modelMap: {
				refusal: [
					{ type: 'provider', agentId: 'claude-code', modelId: 'claude-sonnet-5-6' },
					{ type: 'provider', agentId: 'claude-code', modelId: 'claude-haiku-5-5' },
				],
			},
		};

		it('has its steps listed for the next one', async () => {
			const steps = plan({ settings })!;
			await steps.next(refused());
			const next = await steps.next(
				refused({ toolCalls: [{ name: 'Bash', input: { command: 'git push origin main' } }] })
			);
			expect(next).toMatchObject({ target: { model: 'claude-haiku-5-5' } });
			expect(next?.prompt).toContain('git push origin main');
		});

		it('is said to have done more than is listed when that is not known', async () => {
			const steps = plan({ settings })!;
			await steps.next(refused());
			const next = await steps.next({ succeeded: false, stopped: false });
			expect(next?.prompt).toContain('steps that are not listed');
		});

		it('adds nothing when it ran no tool', async () => {
			const steps = plan({ settings })!;
			await steps.next(refused());
			const next = await steps.next({ succeeded: false, stopped: false, usedTools: false });
			expect(next?.prompt).toBe('scan the host');
		});
	});

	it('takes no word for it that a provider which reports no tools ran none', () => {
		expect(provesNoTool('claude-code', false)).toBe(true);
		expect(provesNoTool('claude-code', undefined)).toBe(false);
		expect(provesNoTool('factory-droid', false)).toBe(false);
	});

	it('says why a target the caller cannot run was passed over', async () => {
		const notify = vi.fn();
		const next = await plan({ cannotRun: () => 'No room here.', notify })!.next(refused());
		expect(next?.kind).toBe('own-fallback');
		expect(notify).toHaveBeenCalledWith(expect.stringContaining('No room here.'));
	});

	it.each([
		['codex', 'readonly', 'refusal-model'],
		['codex', 'standard', 'refusal-model'],
		['codex', 'full', 'refusal-model'],
		// Takes read-only as an instruction only.
		['gemini-cli', 'readonly', 'own-fallback'],
		// Bypass approvals in every batch turn.
		['antigravity', 'standard', 'own-fallback'],
		['copilot-cli', 'standard', 'own-fallback'],
		['copilot-cli', 'full', 'refusal-model'],
	] as const)('hands a turn to %s in %s mode: %s', async (agentId, mode, kind) => {
		const next = await plan({
			settings: { modelMap: { refusal: { type: 'provider', agentId, modelId: 'm' } } },
			permissionMode: async () => mode,
		})!.next(refused());
		expect(next?.kind).toBe(kind);
	});

	it('never falls back to the provider for an agent that runs on its own source', async () => {
		const steps = plan({
			turn: {
				provider: 'claude-code',
				runOn: { type: 'source', endpointId: 'ep-1', model: 'qwen', contextTokens: 64_000 },
			},
		})!;
		expect((await steps.next(refused()))?.kind).toBe('refusal-model');
		expect(await steps.next({ succeeded: false, stopped: false })).toBeNull();
	});

	it.each([
		['was stopped', { ...refused(), stopped: true }],
		['answered', { succeeded: true, stopped: false }],
		['failed without a refusal', { succeeded: false, stopped: false }],
		[
			'was answered by the provider fallback',
			{ refusal: refusal({ recovered: true }), succeeded: true, stopped: false },
		],
	])('does nothing after a turn that %s', async (_how, ended) => {
		expect(await plan()!.next(ended)).toBeNull();
	});

	it('reads the settings again at the refusal', async () => {
		const values = { ...SETTINGS };
		const steps = createUnattendedSideStep({
			read: (key) => values[key],
			turn: { provider: 'claude-code' },
			prompt: 'p',
			where: {},
		})!;
		values.refusalSideStepEnabled = false;
		expect((await steps.next(refused()))?.kind).toBe('own-fallback');
	});
});

describe('runSideSteppedTurn', () => {
	it('returns the result of the last attempt', async () => {
		const ran: SideStepAttempt['kind'][] = [];
		const result = await runSideSteppedTurn(
			plan(),
			async (step) => {
				ran.push(step!.kind);
				return step!.kind;
			},
			(kind) =>
				kind === 'own' ? refused() : { succeeded: kind === 'own-fallback', stopped: false }
		);
		expect(ran).toEqual(['own', 'refusal-model', 'own-fallback']);
		expect(result).toBe('own-fallback');
	});
});
