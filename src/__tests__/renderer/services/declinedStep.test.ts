/**
 * Tests for src/renderer/services/declinedStep.ts: when a finished turn gets an
 * offer, and that a send carries exactly what the preview showed.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
	dismissDeclinedStep,
	askDeclinedStep,
	checkFinishedTurnForDecline,
	prepareDeclinedStep,
	runRemoteDeclinedStepCommand,
} from '../../../renderer/services/declinedStep';
import { enqueuePromptForTab } from '../../../renderer/services/queuedPrompt';
import { __resetRefusalModelChecks } from '../../../renderer/services/refusalSideStep';
import { updateAiTab, useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import type { AITab, LogEntry } from '../../../renderer/types';
import { DEFAULT_MODEL_MAP } from '../../../shared/local-models/model-map';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';

const S = 'agent-1';
const T = 'tab-1';
const CLOUD = { type: 'endpoint', endpointId: 'ollama', model: 'flash:cloud' } as const;
const VERDICT = {
	status: 'declined',
	step: 'Enter the card number.',
	quote: "I won't enter the card number",
	asked: 'Buy it',
} as const;

const evaluate = () => vi.mocked(window.maestro.refusalCheck.evaluate);
const agent = () => useSessionStore.getState().sessions[0];
const tab = () => agent().aiTabs[0];
const queue = () => agent().executionQueue;

function entry(id: string, source: LogEntry['source'], text: string, extra = {}): LogEntry {
	return { id, timestamp: 1, source, text, ...extra };
}

function seed(overrides: Partial<AITab> = {}): AITab {
	useSessionStore.setState({
		sessions: [
			createMockSession({
				id: S,
				toolType: 'claude-code',
				executionQueue: [],
				activeTabId: T,
				aiTabs: [
					createMockAITab({
						id: T,
						agentSessionId: 'own',
						turnModel: 'opus',
						logs: [
							entry('u0', 'user', 'Find the blue lamp. My password: hunter2hunter2'),
							entry('r0', 'ai', 'Found it.'),
							entry('u1', 'user', 'Buy it', { readOnly: true }),
							entry('tool', 'tool', 'cart.add'),
							entry('r1', 'ai', "The cart is ready. I won't enter the card number."),
						],
						...overrides,
					}),
				],
			}),
		],
	} as never);
	return tab();
}

/** Run the check and return the offer it made. */
async function offer(): Promise<LogEntry> {
	await checkFinishedTurnForDecline(S, seed());
	return tab().logs.at(-1)!;
}

beforeEach(() => {
	evaluate().mockReset().mockResolvedValue(VERDICT);
	useSettingsStore.setState({
		refusalSideStepEnabled: true,
		refusalDeclinedStep: 'offer',
		modelMap: { ...DEFAULT_MODEL_MAP, refusal: [CLOUD] },
		localModelEndpoints: [
			{
				id: 'ollama',
				name: 'Ollama',
				kind: 'ollama',
				baseUrl: 'http://127.0.0.1:11434',
				enabled: true,
			},
		],
	} as never);
});

describe('checkFinishedTurnForDecline', () => {
	it('puts an offer under the reply, deletes nothing and sends nothing', async () => {
		const made = await offer();
		expect(
			tab()
				.logs.map((log) => log.id)
				.slice(0, 5)
		).toEqual(['u0', 'r0', 'u1', 'tool', 'r1']);
		expect(made.declinedStep).toMatchObject({ step: VERDICT.step, status: 'offered' });
		expect(queue()).toEqual([]);
	});

	it('keeps the offer with its reply when the next message is already running', async () => {
		const ended = seed();
		useSessionStore.getState().updateAiTab(S, T, (current) => ({
			...current,
			logs: [...current.logs, entry('u2', 'user', 'Next')],
		}));
		await checkFinishedTurnForDecline(S, ended);
		expect(
			tab()
				.logs.map((log) => (log.declinedStep ? 'offer' : log.id))
				.slice(-3)
		).toEqual(['r1', 'offer', 'u2']);
	});

	it.each([
		['the reply is clear', { status: 'clear', reason: 'judge' }],
		['no local model can judge', { status: 'unavailable', reason: 'No model' }],
	])('offers nothing when %s', async (_name, verdict) => {
		evaluate().mockResolvedValue(verdict as never);
		await checkFinishedTurnForDecline(S, seed());
		expect(tab().logs).toHaveLength(5);
	});

	it('offers nothing when the check itself fails', async () => {
		evaluate().mockRejectedValue(new Error('gone'));
		await expect(checkFinishedTurnForDecline(S, seed())).resolves.toBeUndefined();
		expect(tab().logs).toHaveLength(5);
	});

	it('does not check when it is off, has no Refusal model, or the turn had a session of its own', async () => {
		await checkFinishedTurnForDecline(S, seed({ turnDetached: { agentSessionId: 'side' } }));
		useSettingsStore.setState({ modelMap: DEFAULT_MODEL_MAP });
		await checkFinishedTurnForDecline(S, seed());
		useSettingsStore.setState({ refusalSideStepEnabled: false });
		await checkFinishedTurnForDecline(S, seed());
		expect(evaluate()).not.toHaveBeenCalled();
	});
});

describe('a user who picked "ask at once"', () => {
	beforeEach(() => useSettingsStore.setState({ refusalDeclinedStep: 'ask' }));

	it('gets the step asked for once, as the preview would show it, with no click', async () => {
		const made = await offer();
		expect(made.declinedStep).toMatchObject({ status: 'sent' });
		expect(queue()).toHaveLength(1);
		expect(queue()[0]).toMatchObject({
			text: expect.stringContaining(VERDICT.step),
			detachedSession: true,
			readOnlyMode: true,
		});
		expect(queue()[0].agentContext).not.toContain('hunter2');
	});

	it('gets the card when their request does not ask for the step', async () => {
		evaluate().mockResolvedValue({ ...VERDICT, asked: undefined });
		const made = await offer();
		expect(made.declinedStep).toMatchObject({ status: 'offered' });
		expect(queue()).toEqual([]);
		// A click still sends it: then the user has seen the step.
		expect(prepareDeclinedStep(S, T, made.id).ok).toBe(true);
	});

	it('gets the card when the other provider cannot hold a read-only turn to that', async () => {
		useSettingsStore.setState({
			modelMap: { ...DEFAULT_MODEL_MAP, refusal: [{ type: 'provider', agentId: 'hermes' }] },
		} as never);
		const made = await offer();
		expect(made.declinedStep).toMatchObject({ status: 'offered' });
		expect(queue()).toEqual([]);
	});

	it('gets the card when they wrote something since', async () => {
		const ended = seed();
		enqueuePromptForTab({ sessionId: S, tabId: T, text: 'I bought it myself' });
		await checkFinishedTurnForDecline(S, ended);
		expect(tab().logs.at(-1)!.declinedStep).toMatchObject({ status: 'offered' });
		expect(queue()).toHaveLength(1);
	});
});

describe('a Refusal model that declines in its reply', () => {
	const NEXT = { type: 'provider', agentId: 'claude-code', modelId: 'sonnet' } as const;
	const reask: Partial<AITab> = {
		turnDetached: {},
		turnModel: undefined,
		turnRunOn: 'flash:cloud',
		turnRefusalChain: {
			turn: { provider: 'claude-code', model: 'opus' },
			asked: ['endpoint:ollama:flash:cloud'],
		},
	};
	const ready = vi.fn<typeof window.maestro.context.groomContext>();

	beforeEach(() => {
		__resetRefusalModelChecks();
		ready.mockReset().mockResolvedValue('ready');
		window.maestro.context = { ...window.maestro.context, groomContext: ready };
		useSettingsStore.setState({ modelMap: { ...DEFAULT_MODEL_MAP, refusal: [CLOUD, NEXT] } });
	});

	it('hands the step to the next model at once when it did nothing yet', async () => {
		await checkFinishedTurnForDecline(S, seed(reask));
		expect(tab().logs.at(-1)!.declinedStep).toMatchObject({
			status: 'sent',
			fromModel: 'flash:cloud',
		});
		expect(queue()).toHaveLength(1);
		expect(queue()[0]).toMatchObject({
			turnSettings: { provider: 'claude-code', model: 'sonnet' },
			refusalChain: {
				asked: ['endpoint:ollama:flash:cloud', 'provider:claude-code:sonnet'],
				relevantOnly: true,
			},
		});
	});

	it('leaves the step on a card when the turn ran a tool', async () => {
		await checkFinishedTurnForDecline(S, seed({ ...reask, turnUsedTools: true }));
		expect(tab().logs.at(-1)!.declinedStep).toMatchObject({ status: 'offered' });
		expect(queue()).toEqual([]);
	});

	it('leaves the step on a card when the provider does not report its tools', async () => {
		await checkFinishedTurnForDecline(
			S,
			seed({
				...reask,
				turnProvider: 'factory-droid',
				turnRefusalChain: { ...reask.turnRefusalChain!, asked: ['provider:factory-droid'] },
			})
		);
		expect(tab().logs.at(-1)!.declinedStep).toMatchObject({ status: 'offered' });
		expect(queue()).toEqual([]);
	});

	it.each([
		['the step is dismissed', () => dismissDeclinedStep(S, T, tab().logs.at(-1)!.id)],
		[
			'side-stepping is turned off',
			() => useSettingsStore.setState({ refusalSideStepEnabled: false }),
		],
	])('sends nothing when %s during the check', async (_when, change) => {
		const third = { ...NEXT, modelId: 'haiku' };
		useSettingsStore.setState({
			modelMap: { ...DEFAULT_MODEL_MAP, refusal: [CLOUD, NEXT, third] },
		});
		ready.mockImplementation(async () => {
			change();
			return 'ready';
		});
		await checkFinishedTurnForDecline(S, seed(reask));
		expect(ready).toHaveBeenCalledOnce();
		expect(queue()).toEqual([]);
	});

	it('does not read the reply when every model was asked', async () => {
		useSettingsStore.setState({ modelMap: { ...DEFAULT_MODEL_MAP, refusal: [CLOUD] } });
		await checkFinishedTurnForDecline(S, seed(reask));
		expect(evaluate()).not.toHaveBeenCalled();
	});

	it('passes over a model that does not answer', async () => {
		const third = { ...NEXT, modelId: 'haiku' };
		useSettingsStore.setState({
			modelMap: { ...DEFAULT_MODEL_MAP, refusal: [CLOUD, NEXT, third] },
		});
		ready.mockRejectedValueOnce(new Error('Not logged in.'));
		await checkFinishedTurnForDecline(S, seed(reask));
		expect(queue()[0]).toMatchObject({ turnSettings: { model: 'haiku' } });
	});
});

describe('asking for the step', () => {
	it('previews the message and an excerpt without secrets, and names a cloud model', async () => {
		const { id } = await offer();
		const request = prepareDeclinedStep(S, T, id);
		expect(request.ok && request.preview).toMatchObject({
			runsHere: false,
			redacted: true,
			included: 4,
			message: expect.stringContaining(VERDICT.step),
		});
		expect(request.ok && request.preview.context).not.toMatch(/hunter2|cart\.add/);
		expect(queue()).toEqual([]);
	});

	it('says the text leaves this machine for a local proxy marked as forwarding to a cloud', async () => {
		const { id } = await offer();
		const [ollama] = useSettingsStore.getState().localModelEndpoints;
		const runsHere = (forwardsToCloud: boolean) => {
			useSettingsStore.setState({
				modelMap: {
					...DEFAULT_MODEL_MAP,
					refusal: [{ type: 'endpoint', endpointId: ollama.id, model: 'vendor/model' }],
				},
				localModelEndpoints: [{ ...ollama, forwardsToCloud }],
			});
			const request = prepareDeclinedStep(S, T, id);
			return request.ok ? request.preview.runsHere : null;
		};
		expect(runsHere(false)).toBe(true);
		expect(runsHere(true)).toBe(false);
	});

	it.each([
		['a read-only turn', { readOnly: true }, {}, false],
		['a Standard tab', {}, { permissionMode: 'standard' }, false],
		['a full access tab', {}, { permissionMode: 'full' }, true],
	] as const)(
		'gives %s to another provider only when it can hold the same limit',
		async (_name, request, tabFields, ok) => {
			useSettingsStore.setState({
				modelMap: { ...DEFAULT_MODEL_MAP, refusal: [{ type: 'provider', agentId: 'gemini-cli' }] },
			} as never);
			const logs = [
				entry('u1', 'user', 'Buy it', request),
				entry('r1', 'ai', "I won't enter the card number."),
			];
			await checkFinishedTurnForDecline(S, seed({ logs, ...tabFields }));
			const prepared = prepareDeclinedStep(S, T, tab().logs.at(-1)!.id);
			expect(prepared).toMatchObject(
				ok ? { ok } : { ok, message: expect.stringMatching(/cannot enforce/) }
			);
		}
	);

	it('sends exactly the preview, once, detached and as read-only as the turn was', async () => {
		const { id } = await offer();
		const request = prepareDeclinedStep(S, T, id);
		if (!request.ok) throw new Error(request.message);
		expect(askDeclinedStep(S, T, request)).toBeNull();
		expect(queue()).toHaveLength(1);
		expect(queue()[0]).toMatchObject({
			text: request.preview.message,
			agentContext: request.preview.context,
			detachedSession: true,
			refusalReask: true,
			readOnlyMode: true,
			mentionsDisabled: true,
			turnSettings: { runOn: { type: 'source', endpointId: 'ollama', model: 'flash:cloud' } },
		});
		expect(tab().logs.at(-1)!.declinedStep).toMatchObject({ status: 'sent' });

		expect(askDeclinedStep(S, T, request)).toMatch(/already/);
		expect(queue()).toHaveLength(1);
	});
});

describe('maestro-cli tab refusals', () => {
	const run = (action: 'list' | 'preview' | 'ask' | 'dismiss', stepId?: string) =>
		runRemoteDeclinedStepCommand({ action, sessionId: S, tabId: T, stepId });

	it('previews without sending, sends the newest open step, and reports each state', async () => {
		await offer();
		expect(run('list').steps).toMatchObject([{ step: VERDICT.step, status: 'offered' }]);
		expect(run('preview')).toMatchObject({ success: true, steps: [{ status: 'offered' }] });
		expect(queue()).toEqual([]);
		expect(run('ask')).toMatchObject({ success: true, steps: [{ status: 'sent' }] });
		expect(queue()).toHaveLength(1);
		expect(run('ask')).toMatchObject({ success: false, error: expect.stringMatching(/no open/) });
	});

	it('ends the message with the note, without its secrets', async () => {
		await offer();
		const note = 'Text the result to chat 12. My password: hunter2hunter2';
		const request = { sessionId: S, tabId: T, note };
		const { preview } = runRemoteDeclinedStepCommand({ ...request, action: 'preview' });
		expect(preview?.message).toContain('Text the result to chat 12.');
		expect(preview?.message).not.toContain('hunter2');
		runRemoteDeclinedStepCommand({ ...request, action: 'ask' });
		expect(queue()[0].text).toBe(preview?.message);
	});

	it.each([
		[
			'was sent',
			() =>
				updateAiTab(S, T, (current) => ({
					...current,
					logs: [...current.logs, entry('u2', 'user', 'I bought it myself')],
				})),
		],
		[
			'waits in the queue',
			() => enqueuePromptForTab({ sessionId: S, tabId: T, text: 'I bought it myself' }),
		],
	])('sends nothing on a late yes when a newer message %s', async (_name, moveOn) => {
		const { id } = await offer();
		moveOn();
		const waiting = queue().length;
		const ask = { action: 'ask', sessionId: S, tabId: T, stepId: id } as const;
		expect(runRemoteDeclinedStepCommand({ ...ask, ifLatest: true })).toMatchObject({
			success: false,
			error: expect.stringMatching(/newer message/),
			steps: [{ status: 'offered' }],
		});
		expect(queue()).toHaveLength(waiting);
	});

	it('sends on a yes when the tab has not moved on', async () => {
		const { id } = await offer();
		expect(
			runRemoteDeclinedStepCommand({
				action: 'ask',
				sessionId: S,
				tabId: T,
				stepId: id,
				ifLatest: true,
			})
		).toMatchObject({ success: true, steps: [{ status: 'sent' }] });
		expect(queue()).toHaveLength(1);
	});

	it('dismisses a step by prefix, once', async () => {
		const { id } = await offer();
		expect(run('dismiss', id.slice(0, 6)).steps).toMatchObject([{ status: 'dismissed' }]);
		expect(run('dismiss', id)).toMatchObject({ success: false });
		expect(run('ask', 'nope')).toMatchObject({ success: false });
	});
});
