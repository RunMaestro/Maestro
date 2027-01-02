import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
	accumulateCrossAgentChunk,
	buildCrossAgentLogEntry,
	buildConsultHistoryEntry,
	buildConsultTabName,
	ensureConsultTab,
	releaseConsultTab,
	sendCrossAgentRequest,
	applyCrossAgentChunk,
	useCrossAgentDispatch,
} from '../../../renderer/hooks/agent/useCrossAgentDispatch';
import { useCrossAgentInFlightStore } from '../../../renderer/stores/crossAgentInFlightStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import {
	buildUnifiedTabs,
	getNavigableTabs,
	revealAiTab,
} from '../../../renderer/utils/tabHelpers';
import { switchTabProvider } from '../../../renderer/utils/providerTabSessions';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import type { CrossAgentResponseChunk } from '../../../shared/crossAgentTypes';
import { REMOTE_ASKER_SESSION_PREFIX } from '../../../shared/crossAgentTypes';
import { MAX_CONSULT_TABS_PER_AGENT } from '../../../shared/maestro-lib/agents/rules';
import type { ToolType } from '../../../shared/types';

/**
 * Isolated tests for the pure chunk-accumulation logic behind
 * useCrossAgentDispatch - no IPC or React needed. The hook itself just wires
 * these into an updateSessionWith call.
 */

function chunk(overrides: Partial<CrossAgentResponseChunk> = {}): CrossAgentResponseChunk {
	return {
		requestId: 'r1',
		sourceSessionId: 'src',
		sourceTabId: 'tab',
		targetSessionId: 'tgt',
		targetAgentName: 'Codex',
		targetToolType: 'codex',
		chunk: '',
		done: false,
		...overrides,
	};
}

describe('accumulateCrossAgentChunk', () => {
	it('appends chunk text to the prior accumulation', () => {
		const result = accumulateCrossAgentChunk('Hello', chunk({ chunk: ' world' }));
		expect(result.accumulated).toBe('Hello world');
		expect(result.displayText).toBe('Hello world');
	});

	it('accumulates across multiple streamed chunks', () => {
		let acc = '';
		for (const piece of ['a', 'b', 'c']) {
			acc = accumulateCrossAgentChunk(acc, chunk({ chunk: piece })).accumulated;
		}
		expect(acc).toBe('abc');
	});

	it('treats a missing chunk field as empty (no NaN / "undefined")', () => {
		const result = accumulateCrossAgentChunk('x', chunk({ chunk: undefined as unknown as string }));
		expect(result.accumulated).toBe('x');
		expect(result.displayText).toBe('x');
	});

	it('surfaces a failure note when an error chunk carries no accumulated text', () => {
		const result = accumulateCrossAgentChunk('', chunk({ done: true, error: 'boom' }));
		expect(result.displayText).toContain('Codex');
		expect(result.displayText).toContain('boom');
	});

	it('keeps BOTH the partial answer and the failure reason when a consult dies mid-answer', () => {
		const result = accumulateCrossAgentChunk(
			'partial answer',
			chunk({ done: true, error: 'went silent for 10 minutes' })
		);
		// The reason must reach the bubble body: the attribution header only exposes
		// `error` to screen readers, so text-only would hide WHY the consult failed.
		expect(result.displayText).toContain('partial answer');
		expect(result.displayText).toContain('went silent for 10 minutes');
		// The raw accumulation stays clean - the note is presentation, not content.
		expect(result.accumulated).toBe('partial answer');
	});

	it('reports a stopped consult as stopped, never as the target failing', () => {
		const result = accumulateCrossAgentChunk(
			'partial answer',
			chunk({ done: true, canceled: true })
		);
		expect(result.displayText).toContain('partial answer');
		expect(result.displayText).toContain('was stopped');
		// "could not respond" blames the target for a decision the user made.
		expect(result.displayText).not.toContain('could not respond');
		expect(result.accumulated).toBe('partial answer');
	});

	it('shows a standalone stop note when the consult said nothing before Stop', () => {
		const result = accumulateCrossAgentChunk('', chunk({ done: true, canceled: true }));
		expect(result.displayText).toContain('Codex');
		expect(result.displayText).toContain('was stopped');
	});
});

describe('buildCrossAgentLogEntry', () => {
	it('builds an ai-source entry stamped with crossAgent provenance', () => {
		const entry = buildCrossAgentLogEntry(
			'e1',
			123,
			'the answer',
			chunk({ chunk: 'the answer', done: true })
		);
		expect(entry.id).toBe('e1');
		expect(entry.timestamp).toBe(123);
		expect(entry.source).toBe('ai');
		expect(entry.text).toBe('the answer');
		expect(entry.metadata?.crossAgent).toEqual({
			requestId: 'r1',
			fromSessionId: 'tgt',
			fromAgentName: 'Codex',
			fromToolType: 'codex',
			streaming: false,
		});
	});

	it('marks the entry as streaming until the terminal chunk lands', () => {
		const midStream = buildCrossAgentLogEntry('e1', 123, 'partial', chunk({ done: false }));
		expect(midStream.metadata?.crossAgent?.streaming).toBe(true);

		const finalChunk = buildCrossAgentLogEntry('e1', 123, 'complete', chunk({ done: true }));
		expect(finalChunk.metadata?.crossAgent?.streaming).toBe(false);
	});

	it('stamps the error on the metadata for a failed consult (Phase 05)', () => {
		const errored = buildCrossAgentLogEntry(
			'e1',
			123,
			'⚠️ could not respond',
			chunk({ done: true, error: 'boom' })
		);
		expect(errored.metadata?.crossAgent?.error).toBe('boom');
	});

	it('omits the error field on a normal (non-error) entry', () => {
		const ok = buildCrossAgentLogEntry('e1', 123, 'done', chunk({ done: true }));
		expect(ok.metadata?.crossAgent?.error).toBeUndefined();
	});

	it('carries the consult tab id (fromTabId) so the jump arrow can deep-link to it', () => {
		const entry = buildCrossAgentLogEntry(
			'e1',
			123,
			'answer',
			chunk({ done: true, targetTabId: 'consult-tab-1' })
		);
		expect(entry.metadata?.crossAgent?.fromTabId).toBe('consult-tab-1');
	});
});

describe('buildConsultTabName', () => {
	it('labels the consult tab with an inbound marker and the caller name', () => {
		expect(buildConsultTabName('Scratch')).toBe('↩ Scratch');
	});

	it('puts the subject after the caller name', () => {
		expect(buildConsultTabName('Scratch', 'export timeout')).toBe('↩ Scratch export timeout');
	});
});

describe('ensureConsultTab', () => {
	it('resolves an existing consult pin independently of the target active tab and default', () => {
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'target',
					toolType: 'claude-code',
					activeTabId: 'active',
					aiTabs: [
						createMockAITab({ id: 'active', agentSessionId: 'active-id' }),
						createMockAITab({
							id: 'consult',
							tabProvider: 'codex',
							agentSessionId: 'codex-id',
							consultOrigin: { sourceSessionId: 'src', sourceTabId: 'src-tab' },
						}),
					],
				}),
			],
		});
		expect(
			ensureConsultTab({
				targetSessionId: 'target',
				sourceSessionId: 'src',
				sourceTabId: 'src-tab',
				sourceAgentName: 'Source',
				question: 'q',
			})
		).toMatchObject({
			targetTabId: 'consult',
			targetProvider: 'codex',
			resumeAgentSessionId: 'codex-id',
		});
	});

	it('creates hidden consults with the target default even when its active tab is pinned', () => {
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'target',
					toolType: 'claude-code',
					aiTabs: [createMockAITab({ id: 'active', tabProvider: 'codex' })],
					activeTabId: 'active',
				}),
			],
		});
		const result = ensureConsultTab({
			targetSessionId: 'target',
			sourceSessionId: 'src',
			sourceTabId: 'src-tab',
			sourceAgentName: 'Source',
			question: 'q',
		})!;
		expect(result.targetProvider).toBe('claude-code');
		const target = useSessionStore.getState().sessions[0];
		expect(target.aiTabs.find((tab) => tab.id === result.targetTabId)?.tabProvider).toBeUndefined();
		expect(target.activeTabId).toBe('active');
	});
	beforeEach(() => {
		useSessionStore.setState({ sessions: [] } as never);
	});

	const seedTarget = (): void => {
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'target',
					name: 'Maestro Marketing',
					activeTabId: 'main-tab',
					aiTabs: [
						{
							id: 'main-tab',
							agentSessionId: null,
							name: 'Main',
							starred: false,
							logs: [],
							inputValue: '',
							stagedImages: [],
							createdAt: 0,
							state: 'idle',
						},
					],
				}),
			],
		} as never);
	};

	it('creates a consult tab tagged with its origin and appends the question, without stealing focus', () => {
		seedTarget();
		const result = ensureConsultTab({
			targetSessionId: 'target',
			sourceSessionId: 'scratch',
			sourceTabId: 'scratch-tab-1',
			sourceAgentName: 'Scratch',
			question: 'what is the status?',
		});
		expect(result).not.toBeNull();

		const target = useSessionStore.getState().sessions.find((s) => s.id === 'target')!;
		// Focus must NOT move to the new consult tab.
		expect(target.activeTabId).toBe('main-tab');
		const consult = target.aiTabs.find((t) => t.id === result!.targetTabId)!;
		expect(consult.consultOrigin).toEqual({
			sourceSessionId: 'scratch',
			sourceTabId: 'scratch-tab-1',
		});
		expect(consult.name).toBe('↩ Scratch what is the status?');
		expect(consult.logs.map((l) => l.text)).toEqual(['what is the status?']);
		// First mention has no session to resume yet.
		expect(result!.resumeAgentSessionId).toBeUndefined();
	});

	const createConsult = (question: string) => {
		const result = ensureConsultTab({
			targetSessionId: 'target',
			sourceSessionId: 'scratch',
			sourceTabId: 'scratch-tab-1',
			sourceAgentName: 'Scratch',
			question,
		})!;
		const target = useSessionStore.getState().sessions.find((s) => s.id === 'target')!;
		return { result, name: target.aiTabs.find((t) => t.id === result.targetTabId)!.name };
	};

	it('describes the tab with a short subject and leaves the mention out', () => {
		seedTarget();
		const { result, name } = createConsult(
			'@Maestro why does the nightly export time out when the archive holds more than ten thousand rows?'
		);
		expect(name).toMatch(/^↩ Scratch why does the nightly export time out .*…$/);
		expect(name!.length).toBeLessThanOrEqual('↩ Scratch '.length + 61);
		expect(result.createdName).toBe(name);
	});

	it('names the tab after the caller alone when the question has no subject', () => {
		seedTarget();
		expect(createConsult('@Maestro').name).toBe('↩ Scratch');
	});

	it('keeps the first description when the tab is reused', () => {
		seedTarget();
		createConsult('first question');
		const { result, name } = createConsult('second question');
		expect(name).toBe('↩ Scratch first question');
		expect(result.createdName).toBeUndefined();
	});

	it('creates the consult tab hidden, so a mention never opens a tab on the target', () => {
		seedTarget();
		const result = ensureConsultTab({
			targetSessionId: 'target',
			sourceSessionId: 'scratch',
			sourceTabId: 'scratch-tab-1',
			sourceAgentName: 'Scratch',
			question: 'q',
		})!;

		const target = useSessionStore.getState().sessions.find((s) => s.id === 'target')!;
		const consult = target.aiTabs.find((t) => t.id === result.targetTabId)!;
		expect(consult.hidden).toBe(true);
		// It exists as data, but the target's tab strip is untouched.
		expect(buildUnifiedTabs(target).map((t) => t.id)).toEqual(['main-tab']);
		// ...and no tab-cycling shortcut can land on it.
		expect(getNavigableTabs(target).map((t) => t.id)).toEqual(['main-tab']);
	});

	it('leaves an already-revealed consult tab visible on a repeat mention', () => {
		seedTarget();
		const first = ensureConsultTab({
			targetSessionId: 'target',
			sourceSessionId: 'scratch',
			sourceTabId: 'scratch-tab-1',
			sourceAgentName: 'Scratch',
			question: 'q1',
		})!;
		// The user opened it; it must not re-hide when the same source mentions again.
		useSessionStore.setState({
			sessions: useSessionStore
				.getState()
				.sessions.map((s) => (s.id === 'target' ? revealAiTab(s, first.targetTabId) : s)),
		} as never);

		ensureConsultTab({
			targetSessionId: 'target',
			sourceSessionId: 'scratch',
			sourceTabId: 'scratch-tab-1',
			sourceAgentName: 'Scratch',
			question: 'q2',
		});

		const target = useSessionStore.getState().sessions.find((s) => s.id === 'target')!;
		const consult = target.aiTabs.find((t) => t.id === first.targetTabId)!;
		expect(consult.hidden).toBe(false);
		expect(buildUnifiedTabs(target).map((t) => t.id)).toContain(first.targetTabId);
	});

	it('does not disturb the target view when it is displaying a tiled group', () => {
		seedTarget();
		useSessionStore.setState({
			sessions: useSessionStore
				.getState()
				.sessions.map((s) => (s.id === 'target' ? { ...s, activeGroupId: 'group-1' } : s)),
		} as never);

		ensureConsultTab({
			targetSessionId: 'target',
			sourceSessionId: 'scratch',
			sourceTabId: 'scratch-tab-1',
			sourceAgentName: 'Scratch',
			question: 'q',
		});

		// createTab clears activeGroupId to focus its new tab; a consult must restore
		// it, or the target silently pops out of the group it was showing.
		const target = useSessionStore.getState().sessions.find((s) => s.id === 'target')!;
		expect(target.activeGroupId).toBe('group-1');
	});

	it('reuses the same consult tab (and resumes its session) on a repeat mention from the same source tab', () => {
		seedTarget();
		const first = ensureConsultTab({
			targetSessionId: 'target',
			sourceSessionId: 'scratch',
			sourceTabId: 'scratch-tab-1',
			sourceAgentName: 'Scratch',
			question: 'q1',
		})!;
		// Simulate the captured provider session id being stored after the first consult.
		useSessionStore.setState({
			sessions: useSessionStore.getState().sessions.map((s) =>
				s.id !== 'target'
					? s
					: {
							...s,
							aiTabs: s.aiTabs.map((t) =>
								t.id === first.targetTabId ? { ...t, agentSessionId: 'provider-abc' } : t
							),
						}
			),
		} as never);

		const second = ensureConsultTab({
			targetSessionId: 'target',
			sourceSessionId: 'scratch',
			sourceTabId: 'scratch-tab-1',
			sourceAgentName: 'Scratch',
			question: 'q2',
		})!;

		expect(second.targetTabId).toBe(first.targetTabId);
		expect(second.resumeAgentSessionId).toBe('provider-abc');
		const target = useSessionStore.getState().sessions.find((s) => s.id === 'target')!;
		expect(target.aiTabs.filter((t) => t.consultOrigin)).toHaveLength(1);
		const consult = target.aiTabs.find((t) => t.id === first.targetTabId)!;
		expect(consult.logs.map((l) => l.text)).toEqual(['q1', 'q2']);
	});

	it('creates a separate consult tab for a mention from a DIFFERENT source tab (fresh context)', () => {
		seedTarget();
		const a = ensureConsultTab({
			targetSessionId: 'target',
			sourceSessionId: 'scratch',
			sourceTabId: 'scratch-tab-1',
			sourceAgentName: 'Scratch',
			question: 'q-from-tab-1',
		})!;
		const b = ensureConsultTab({
			targetSessionId: 'target',
			sourceSessionId: 'scratch',
			sourceTabId: 'scratch-tab-2',
			sourceAgentName: 'Scratch',
			question: 'q-from-tab-2',
		})!;

		expect(b.targetTabId).not.toBe(a.targetTabId);
		const target = useSessionStore.getState().sessions.find((s) => s.id === 'target')!;
		expect(target.aiTabs.filter((t) => t.consultOrigin)).toHaveLength(2);
	});

	it.each([
		['a local asker (one consult tab per asking tab)', 'scratch'],
		['a remote asker (one consult tab per asker key)', `${REMOTE_ASKER_SESSION_PREFIX}peer`],
	])(
		'keeps the target at MAX_CONSULT_TABS_PER_AGENT for %s, replacing the oldest',
		(_label, sourceSessionId) => {
			seedTarget();
			const ids: string[] = [];
			for (let i = 0; i <= MAX_CONSULT_TABS_PER_AGENT; i++) {
				const id = ensureConsultTab({
					targetSessionId: 'target',
					sourceSessionId,
					sourceTabId: `asker-${i}`,
					sourceAgentName: 'Asker',
					question: `q-${i}`,
				})!.targetTabId;
				ids.push(id);
				// The consult finished, as its terminal chunk would release it.
				releaseConsultTab('target', id);
			}

			const target = useSessionStore.getState().sessions.find((s) => s.id === 'target')!;
			const consults = target.aiTabs.filter((t) => t.consultOrigin);
			expect(consults).toHaveLength(MAX_CONSULT_TABS_PER_AGENT);
			// The first pairing was the least recently used one, so its slot went to the newest.
			expect(consults.some((t) => t.id === ids[0])).toBe(false);
			expect(target.unifiedTabOrder.some((ref) => ref.id === ids[0])).toBe(false);
			expect(consults.some((t) => t.id === ids[MAX_CONSULT_TABS_PER_AGENT])).toBe(true);
			// The person's own tab and view are untouched.
			expect(target.aiTabs[0].id).toBe('main-tab');
			expect(target.activeTabId).toBe('main-tab');
		}
	);

	it("never hands a running consult's tab to a new pairing at the cap", () => {
		seedTarget();
		const ids: string[] = [];
		for (let i = 0; i < MAX_CONSULT_TABS_PER_AGENT; i++) {
			ids.push(
				ensureConsultTab({
					targetSessionId: 'target',
					sourceSessionId: `${REMOTE_ASKER_SESSION_PREFIX}peer`,
					sourceTabId: `asker-${i}`,
					sourceAgentName: 'Asker',
					question: `q-${i}`,
				})!.targetTabId
			);
		}
		// The oldest consult is still running; every other one finished.
		ids.slice(1).forEach((id) => releaseConsultTab('target', id));

		ensureConsultTab({
			targetSessionId: 'target',
			sourceSessionId: `${REMOTE_ASKER_SESSION_PREFIX}peer`,
			sourceTabId: 'asker-new',
			sourceAgentName: 'Asker',
			question: 'q-new',
		});

		const target = useSessionStore.getState().sessions.find((s) => s.id === 'target')!;
		const consults = target.aiTabs.filter((t) => t.consultOrigin);
		expect(consults).toHaveLength(MAX_CONSULT_TABS_PER_AGENT);
		expect(consults.some((t) => t.id === ids[0])).toBe(true);
		expect(consults.some((t) => t.id === ids[1])).toBe(false);
		releaseConsultTab('target', ids[0]);
	});

	it('returns null when the target session no longer exists', () => {
		const result = ensureConsultTab({
			targetSessionId: 'ghost',
			sourceSessionId: 'scratch',
			sourceTabId: 'scratch-tab-1',
			sourceAgentName: 'Scratch',
			question: 'anyone home?',
		});
		expect(result).toBeNull();
	});
});

describe('buildConsultHistoryEntry', () => {
	function entry(overrides: Partial<Parameters<typeof buildConsultHistoryEntry>[0]> = {}) {
		return buildConsultHistoryEntry({
			entryId: 'e1',
			timestamp: 1_700_000_000_000,
			sourceAgentName: 'Pedsidian',
			subject: 'why was the export empty',
			accumulated: 'Because the grooming agent timed out.',
			historySessionId: 'tgt',
			projectPath: '/repo',
			...overrides,
		});
	}

	it('records a consult as AGENT, not AUTO', () => {
		// A consult is an ordinary message proxied in from another agent. Typing it
		// AUTO made it render as an Auto Run task and inflated the Auto Run counts.
		expect(entry().type).toBe('AGENT');
	});

	it('names who consulted and about what', () => {
		expect(entry().summary).toBe('Consulted by Pedsidian: why was the export empty');
		expect(entry().sessionName).toBe('↩ why was the export empty');
	});

	it('keeps a long subject whole in the summary and cuts only the pill label', () => {
		// Regression: the subject was cut at the pill's 60 chars before the
		// summary saw it, so the CSS-clamped History line ended in "..." with
		// most of its width empty.
		const subject =
			"Pedram's live voice avatar (PedBot, DaddyBot to the family) needs the canvas form card wired up";
		const e = entry({ subject });
		expect(e.summary).toBe(`Consulted by Pedsidian: ${subject}`);
		expect(e.sessionName).toBe("↩ Pedram's live voice avatar (PedBot, DaddyBot to the family)…");
	});

	it('falls back to the consult tab name when there is no subject', () => {
		const e = entry({ subject: '', consultTabName: '↩ Pedsidian', targetName: 'rc' });
		expect(e.summary).toBe('Consulted by Pedsidian');
		expect(e.sessionName).toBe('↩ Pedsidian');
	});

	it('falls back to the target agent name when there is no tab name either', () => {
		expect(entry({ subject: '', targetName: 'rc' }).sessionName).toBe('rc');
	});

	it('marks a clean consult successful and keeps the response as the detail', () => {
		const e = entry();
		expect(e.success).toBe(true);
		expect(e.fullResponse).toBe('Because the grooming agent timed out.');
	});

	it('persists the failure reason for a consult that never answered', () => {
		// Regression: failures accumulate no text, so the reason (which lives only
		// on the chunk) was dropped - leaving a red X with an empty detail view.
		const e = entry({ accumulated: '', error: 'Codex is not available.' });
		expect(e.success).toBe(false);
		expect(e.fullResponse).toContain('Codex is not available.');
	});

	it('keeps BOTH the partial answer and the reason when a consult fails mid-stream', () => {
		const e = entry({ accumulated: 'I started to look and', error: 'timed out' });
		expect(e.fullResponse).toContain('I started to look and');
		expect(e.fullResponse).toContain('timed out');
	});

	it('leaves the detail undefined when there is nothing to show', () => {
		expect(entry({ accumulated: '' }).fullResponse).toBeUndefined();
	});

	it('records a stopped consult as a success with a note, not as a failure', () => {
		// The user pressing Stop is their own decision; logging it against the
		// target as a failed consult misattributes it.
		const e = entry({ accumulated: '', canceled: true });
		expect(e.success).toBe(true);
		expect(e.fullResponse).toContain('stopped by the user');
	});

	it('keeps a stopped consult partial answer alongside the stop note', () => {
		const e = entry({ accumulated: 'I got as far as', canceled: true });
		expect(e.fullResponse).toContain('I got as far as');
		expect(e.fullResponse).toContain('stopped by the user');
	});

	it('stamps the calling agent so the target remembers who consulted it', () => {
		expect(entry().sourceAgentName).toBe('Pedsidian');
	});
});

describe('sendCrossAgentRequest in-flight registration', () => {
	beforeEach(() => {
		useSessionStore.setState({ sessions: [] } as never);
		useCrossAgentInFlightStore.setState({ requests: {} });
	});

	it('keeps the pinned consult owner when translation holds the send', async () => {
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'target',
					toolType: 'claude-code',
					aiTabs: [
						createMockAITab({
							id: 'consult',
							tabProvider: 'codex',
							pendingTranslation: 'claude-code',
							consultOrigin: { sourceSessionId: 'src', sourceTabId: 'src-tab' },
						}),
					],
				}),
			],
		});
		const send = vi.fn();
		window.maestro = { crossAgent: { send } } as never;
		const onComplete = vi.fn();
		sendCrossAgentRequest({
			sourceSessionId: 'src',
			sourceTabId: 'src-tab',
			sourceAgentName: 'Source',
			sourceLogs: [],
			targetSessionId: 'target',
			userPrompt: 'q',
			onComplete,
		});
		await vi.waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
		expect(send).not.toHaveBeenCalled();
		expect(onComplete.mock.calls[0][0]).toMatchObject({
			targetTabId: 'consult',
			targetToolType: 'codex',
			error: expect.any(String),
		});
	});

	it('registers the consult tab so the responding-agent chip can deep-link to it', async () => {
		useSessionStore.setState({
			sessions: [
				createMockSession({ id: 'target', name: 'Pedsidian', toolType: 'claude-code' }),
				createMockSession({ id: 'src', name: 'Scratch' }),
			],
		} as never);

		const send = vi.fn().mockResolvedValue({ requestId: 'req-1' });
		(globalThis as unknown as { window: Record<string, unknown> }).window.maestro = {
			crossAgent: { send },
		} as never;

		sendCrossAgentRequest({
			sourceSessionId: 'src',
			sourceAgentName: 'Scratch',
			sourceTabId: 'src-tab',
			sourceLogs: [],
			targetSessionId: 'target',
			userPrompt: '@Pedsidian what is the status?',
			sourceCwd: '/tmp',
		});

		// Let the fire-and-forget .then() settle.
		await vi.waitFor(() => {
			expect(Object.keys(useCrossAgentInFlightStore.getState().requests)).toHaveLength(1);
		});

		const registered = useCrossAgentInFlightStore.getState().requests['req-1'];
		expect(registered.targetSessionId).toBe('target');
		expect(registered.targetAgentName).toBe('Pedsidian');
		// The tab the consult actually runs in - same id handed to the main process.
		expect(registered.targetTabId).toBe(send.mock.calls[0][0].targetTabId);
		expect(registered.targetTabId).toBeTruthy();
	});

	it('forwards an admitted consult chain to the main process, and only then', async () => {
		useSessionStore.setState({
			sessions: [
				createMockSession({ id: 'target', name: 'Pedsidian', toolType: 'claude-code' }),
				createMockSession({ id: 'src', name: 'Scratch' }),
			],
		} as never);

		const send = vi.fn().mockResolvedValue({ requestId: 'req-1' });
		(globalThis as unknown as { window: Record<string, unknown> }).window.maestro = {
			crossAgent: { send },
		} as never;

		const base = {
			sourceSessionId: 'src',
			sourceAgentName: 'Scratch',
			sourceTabId: 'src-tab',
			sourceLogs: [],
			targetSessionId: 'target',
			userPrompt: 'what is the status?',
		};
		// `maestro-cli ask` spent for this consult and names the target's place.
		sendCrossAgentRequest({ ...base, consultChain: { chainId: 'chain-a', depth: 2 } });
		// A typed mention carries none.
		sendCrossAgentRequest(base);
		// A mention inside a dispatched prompt names the MENTIONING turn's place,
		// for main to spend from. Never as an admitted chain.
		sendCrossAgentRequest({ ...base, sourceConsultChain: { chainId: 'chain-a', depth: 1 } });
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));

		expect(send.mock.calls[0][0].consultChain).toEqual({ chainId: 'chain-a', depth: 2 });
		expect(send.mock.calls[0][0]).not.toHaveProperty('sourceConsultChain');
		expect(send.mock.calls[1][0]).not.toHaveProperty('consultChain');
		expect(send.mock.calls[1][0]).not.toHaveProperty('sourceConsultChain');
		expect(send.mock.calls[2][0].sourceConsultChain).toEqual({ chainId: 'chain-a', depth: 1 });
		expect(send.mock.calls[2][0]).not.toHaveProperty('consultChain');
		await vi.waitFor(() => {
			expect(Object.keys(useCrossAgentInFlightStore.getState().requests)).toHaveLength(1);
		});
	});

	it('delivers onComplete when the send itself rejects', async () => {
		useSessionStore.setState({
			sessions: [
				createMockSession({ id: 'target', name: 'Pedsidian', toolType: 'claude-code' }),
				createMockSession({ id: 'src', name: 'Scratch' }),
			],
		} as never);

		const send = vi.fn().mockRejectedValue(new Error('bridge down'));
		(globalThis as unknown as { window: Record<string, unknown> }).window.maestro = {
			crossAgent: { send },
		} as never;

		const onComplete = vi.fn();
		sendCrossAgentRequest({
			sourceSessionId: 'src',
			sourceAgentName: 'Scratch',
			sourceTabId: 'src-tab',
			sourceLogs: [],
			targetSessionId: 'target',
			userPrompt: 'How does the gate work?',
			onComplete,
		});

		// A rejected send produces no chunk, so nothing else would ever settle a
		// caller blocked on the answer (`maestro-cli ask`).
		await vi.waitFor(() => {
			expect(onComplete).toHaveBeenCalledTimes(1);
		});
		expect(onComplete.mock.calls[0][0]).toMatchObject({ text: '', error: 'bridge down' });
	});
});

describe('consult answer ownership', () => {
	it.each(['open', 'closed'] as const)(
		'parks late native IDs under their captured provider on an %s consult',
		(location) => {
			const consult = createMockAITab({
				id: 'consult',
				tabProvider: 'codex',
				agentSessionId: 'codex-id',
			});
			useSessionStore.setState({
				sessions: [
					createMockSession({
						id: 'tgt',
						toolType: 'codex',
						customPath: '/codex',
						providerOverrides: { 'claude-code': { customPath: '/claude' } },
						aiTabs: location === 'open' ? [consult] : [],
						closedTabHistory:
							location === 'closed' ? [{ tab: consult, index: 0, closedAt: 1 }] : [],
					}),
				],
			});
			let receive!: (piece: CrossAgentResponseChunk) => void;
			window.maestro = {
				crossAgent: {
					onChunk: (callback: typeof receive) => {
						receive = callback;
						return () => {};
					},
				},
				history: { add: vi.fn().mockResolvedValue(true) },
			} as never;
			const synopsis = vi.fn(async () => ({ success: false }));
			const { unmount } = renderHook(() => useCrossAgentDispatch(synopsis));
			act(() =>
				receive(
					chunk({
						requestId: `late-${location}`,
						targetTabId: 'consult',
						targetToolType: 'claude-code',
						targetAgentSessionId: 'late-claude',
						chunk: 'answer',
						done: true,
					})
				)
			);
			const target = useSessionStore.getState().sessions[0];
			const saved = location === 'open' ? target.aiTabs[0] : target.closedTabHistory![0].tab;
			expect(saved.agentSessionId).toBe('codex-id');
			expect(saved.providerSessions?.['claude-code']?.agentSessionId).toBe('late-claude');
			expect(saved.pendingTranslation).toBe('claude-code');
			expect(saved.logs[0]).toMatchObject({ text: 'answer', turnProvider: 'claude-code' });
			expect(synopsis).toHaveBeenCalledWith(
				'tgt',
				expect.any(String),
				'late-claude',
				expect.any(String),
				'claude-code',
				expect.objectContaining({ customPath: '/claude' })
			);
			unmount();
		}
	);
});

describe('sendCrossAgentRequest consult tab naming', () => {
	const generateTabName = vi.fn<(config: unknown) => Promise<string | null>>();

	beforeEach(() => {
		generateTabName.mockReset();
		generateTabName.mockResolvedValue('Refusal Side-Step on Cue');
		useSettingsStore.setState({ automaticTabNamingEnabled: true } as never);
		useCrossAgentInFlightStore.setState({ requests: {} });
		useSessionStore.setState({
			sessions: [
				createMockSession({ id: 'target', name: 'Maestro' }),
				createMockSession({ id: 'src', name: 'Pedsidian' }),
			],
		} as never);
		(globalThis as unknown as { window: Record<string, unknown> }).window.maestro = {
			crossAgent: { send: vi.fn().mockResolvedValue({ requestId: 'req-name' }) },
			tabNaming: { generateTabName },
			logger: { log: vi.fn() },
		} as never;
	});

	const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
	const consultTab = () =>
		useSessionStore
			.getState()
			.sessions.find((s) => s.id === 'target')!
			.aiTabs.find((t) => t.consultOrigin)!;
	const ask = (userPrompt: string) =>
		sendCrossAgentRequest({
			sourceSessionId: 'src',
			sourceAgentName: 'Pedsidian',
			sourceTabId: 'src-tab',
			sourceLogs: [],
			targetSessionId: 'target',
			userPrompt,
		});

	it('replaces only the description with the generated name', async () => {
		ask('@Maestro how do we stop the refusal on the overnight run?');
		expect(consultTab().name).toBe('↩ Pedsidian how do we stop the refusal on the overnight run?');
		await flush();

		expect(consultTab().name).toBe('↩ Pedsidian Refusal Side-Step on Cue');
		expect(consultTab().isGeneratingName).toBe(false);
		// The mention names the agent being asked, not the topic.
		expect(generateTabName.mock.calls[0][0]).toMatchObject({
			userMessage: 'how do we stop the refusal on the overnight run?',
		});
	});

	it('keeps the derived subject when automatic naming is off', async () => {
		useSettingsStore.setState({ automaticTabNamingEnabled: false } as never);
		ask('how does the gate work?');
		await flush();

		expect(generateTabName).not.toHaveBeenCalled();
		expect(consultTab().name).toBe('↩ Pedsidian how does the gate work?');
	});

	it('names the tab once, not on every later consult', async () => {
		ask('first question');
		await flush();
		generateTabName.mockResolvedValue('Something Else');
		ask('second question');
		await flush();

		expect(generateTabName).toHaveBeenCalledTimes(1);
		expect(consultTab().name).toBe('↩ Pedsidian Refusal Side-Step on Cue');
	});

	it('leaves a name the user typed while the namer ran', async () => {
		ask('first question');
		useSessionStore.setState({
			sessions: useSessionStore.getState().sessions.map((s) => ({
				...s,
				aiTabs: s.aiTabs.map((t) => (t.consultOrigin ? { ...t, name: 'Typed By User' } : t)),
			})),
		} as never);
		await flush();
		ask('second question');
		await flush();

		expect(consultTab().name).toBe('Typed By User');
		expect(consultTab().isGeneratingName).toBe(false);
	});
});

describe('applyCrossAgentChunk consult session id across a provider switch', () => {
	let requestCount: number;
	const send = vi.fn();
	const addHistory = vi.fn();
	const spawnSynopsis = vi.fn();

	beforeEach(() => {
		requestCount = 0;
		addHistory.mockReset().mockResolvedValue(true);
		spawnSynopsis.mockReset().mockResolvedValue({ success: false });
		send.mockReset();
		// A distinct id per request: finished ids are remembered module-wide.
		send.mockImplementation(async () => ({ requestId: `req-switch-${++requestCount}` }));
		useSettingsStore.setState({ automaticTabNamingEnabled: false } as never);
		useCrossAgentInFlightStore.setState({ requests: {} });
		useSessionStore.setState({
			sessions: [
				createMockSession({ id: 'target', name: 'Maestro', toolType: 'claude-code' }),
				createMockSession({ id: 'src', name: 'Scratch' }),
			],
		} as never);
		(globalThis as unknown as { window: Record<string, unknown> }).window.maestro = {
			crossAgent: {
				send,
			},
			// No native conversion here, so a switched consult carries its text instead.
			agents: { translateProvider: vi.fn().mockRejectedValue(new Error('unavailable')) },
			process: { getActiveProcesses: vi.fn().mockResolvedValue([]) },
			sessions: {
				getAll: vi.fn().mockResolvedValue([]),
				setMany: vi.fn().mockResolvedValue(true),
			},
			history: { add: addHistory },
			logger: { log: vi.fn() },
		} as never;
	});

	const target = () => useSessionStore.getState().sessions.find((s) => s.id === 'target')!;
	const consultTab = () => target().aiTabs.find((t) => t.consultOrigin)!;

	/** Send a consult and return the session id it asked the target to resume. */
	const ask = async (): Promise<string | undefined> => {
		send.mockClear();
		await sendCrossAgentRequest({
			sourceSessionId: 'src',
			sourceAgentName: 'Scratch',
			sourceTabId: 'src-tab',
			sourceLogs: [],
			targetSessionId: 'target',
			userPrompt: 'what is the status?',
		});
		expect(send).toHaveBeenCalledTimes(1);
		return send.mock.lastCall![0].resumeAgentSessionId;
	};

	const answer = (targetToolType: ToolType, targetAgentSessionId: string) =>
		applyCrossAgentChunk(
			chunk({
				requestId: `req-switch-${requestCount}`,
				sourceSessionId: 'src',
				sourceTabId: 'src-tab',
				targetSessionId: 'target',
				targetTabId: consultTab().id,
				targetToolType,
				targetAgentSessionId,
				chunk: 'All green.',
				done: true,
			}),
			spawnSynopsis
		);

	/** What useSessionLifecycle does to the agent when its provider changes. */
	const switchProvider = (toolType: ToolType) =>
		useSessionStore.setState({
			sessions: useSessionStore.getState().sessions.map((s) =>
				s.id === 'target'
					? {
							...s,
							toolType,
							aiTabs: s.aiTabs.map((t) => switchTabProvider(t, s.toolType, toolType)),
						}
					: s
			),
		} as never);

	it('stores the id on the provider that ran the consult when the target switched mid-consult', async () => {
		await ask();
		switchProvider('antigravity');
		answer('claude-code', 'claude-session');

		expect(consultTab().logs.at(-1)!.text).toBe('All green.');
		expect(consultTab().agentSessionId).toBeNull();
		expect(consultTab().providerSessions?.['claude-code']?.agentSessionId).toBe('claude-session');

		// The new provider starts fresh, and its own id does not displace the parked one.
		expect(await ask()).toBeUndefined();
		answer('antigravity', 'antigravity-session');
		expect(await ask()).toBe('antigravity-session');

		switchProvider('claude-code');
		expect(await ask()).toBe('claude-session');
	});

	it('starts the repeat consult fresh when the target switched while idle', async () => {
		await ask();
		answer('claude-code', 'claude-session');
		expect(consultTab().agentSessionId).toBe('claude-session');

		switchProvider('antigravity');
		expect(await ask()).toBeUndefined();

		switchProvider('claude-code');
		expect(await ask()).toBe('claude-session');
	});

	it('keeps the raw answer, and summarizes it on the provider that ran it, when the target switched mid-consult', async () => {
		await ask();
		switchProvider('antigravity');
		answer('claude-code', 'claude-session');

		// The new provider cannot resume the session that holds the answer, so it is never asked.
		expect(spawnSynopsis).toHaveBeenCalledTimes(1);
		expect(spawnSynopsis.mock.calls[0][2]).toBe('claude-session');
		expect(spawnSynopsis.mock.calls[0][4]).toBe('claude-code');
		expect(addHistory).toHaveBeenCalledTimes(1);
		expect(addHistory.mock.calls[0][0].fullResponse).toBe('All green.');
	});

	it('summarizes the answer on the provider that ran the consult when it did not change', async () => {
		await ask();
		answer('claude-code', 'claude-session');

		expect(spawnSynopsis).toHaveBeenCalledTimes(1);
		expect(spawnSynopsis.mock.calls[0][2]).toBe('claude-session');
		expect(spawnSynopsis.mock.calls[0][4]).toBe('claude-code');
	});
});
