import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
	buildSynopsisPrompt,
	runExitSynopsis,
	shouldRunSynopsisOnExit,
	turnDidMeaningfulWork,
	turnSenderHost,
	type SynopsisData,
	type RunExitSynopsisDeps,
} from '../../../../../../renderer/hooks/agent/internal/helpers/exitSynopsis';
import type { LogEntry } from '../../../../../../renderer/types';
import { notifyToast } from '../../../../../../renderer/stores/notificationStore';
import { parseSynopsis } from '../../../../../../shared/synopsis';

vi.mock('../../../../../../renderer/stores/notificationStore', () => ({
	notifyToast: vi.fn(),
}));

vi.mock('../../../../../../renderer/services/thisComputer', () => ({
	thisComputerName: () => 'desk',
}));

vi.mock('../../../../../../shared/synopsis', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../../../shared/synopsis')>()),
	parseSynopsis: vi.fn(),
}));

function makeDeps(): RunExitSynopsisDeps & {
	spawn: ReturnType<typeof vi.fn>;
	addHistory: ReturnType<typeof vi.fn>;
	updateLastSynopsisTime: ReturnType<typeof vi.fn>;
	refresh: ReturnType<typeof vi.fn>;
} {
	const spawn = vi.fn();
	const addHistory = vi.fn();
	const updateLastSynopsisTime = vi.fn();
	const refresh = vi.fn();
	return {
		spawn,
		addHistory,
		updateLastSynopsisTime,
		refresh,
		spawnBackgroundSynopsisRef: { current: spawn } as any,
		addHistoryEntryRef: { current: addHistory } as any,
		rightPanelRef: { current: { refreshHistoryPanel: refresh } } as any,
		getAutorunSynopsisPrompt: () => 'BASE_PROMPT',
	};
}

function makeSynopsisData(overrides: Partial<SynopsisData> = {}): SynopsisData {
	return {
		sessionId: 'sess-1',
		cwd: '/cwd',
		projectRoot: '/cwd',
		agentSessionId: 'agent-1',
		command: '/commit',
		groupName: 'Group',
		projectName: 'Project',
		tabName: 'tab name',
		tabId: 'tab-1',
		taskDuration: 1000,
		toolType: 'claude-code',
		...overrides,
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	(window as any).maestro = {
		claude: { updateSessionName: vi.fn().mockResolvedValue(undefined) },
		agentSessions: { setSessionName: vi.fn().mockResolvedValue(undefined) },
	};
});

describe('shouldRunSynopsisOnExit', () => {
	it("follows the sender's own save to History choice on the turn's user entry", () => {
		const session = { executionQueue: [], agentSessionId: 'a' };
		const userEntry = (saveToHistory?: boolean) => ({
			source: 'user' as const,
			...(saveToHistory !== undefined && { saveToHistory }),
		});
		// A conductor turned History off for this message on a tab that saves.
		expect(
			shouldRunSynopsisOnExit(session, {
				agentSessionId: 'a',
				saveToHistory: true,
				logs: [userEntry(), { source: 'ai' as const }, userEntry(false), { source: 'ai' as const }],
			})
		).toBe(false);
		// And on for a tab that does not.
		expect(
			shouldRunSynopsisOnExit(session, {
				agentSessionId: 'a',
				saveToHistory: false,
				logs: [userEntry(true), { source: 'ai' as const }],
			})
		).toBe(true);
		// Only the latest user entry counts: an earlier choice does not leak into a plain send.
		expect(
			shouldRunSynopsisOnExit(session, {
				agentSessionId: 'a',
				saveToHistory: true,
				logs: [userEntry(false), { source: 'ai' as const }, userEntry()],
			})
		).toBe(true);
	});
	it('returns false when execution queue is non-empty', () => {
		expect(
			shouldRunSynopsisOnExit(
				{ executionQueue: [{} as any], agentSessionId: 'a', pendingAICommandForSynopsis: '/c' },
				{ agentSessionId: 'a', saveToHistory: true }
			)
		).toBe(false);
	});

	it('returns false while a consult hold is waiting to resume the session', () => {
		// The hold is not runnable yet, but its continuation resumes this same
		// provider session the moment the consult replies - a synopsis now would
		// be a second writer on it.
		const hold = {
			id: 'hold',
			timestamp: 0,
			tabId: 't',
			type: 'message' as const,
			awaitingConsult: {
				pending: [{ targetSessionId: 's-b', targetAgentName: 'Backend' }],
				replies: [],
			},
		};
		expect(
			shouldRunSynopsisOnExit(
				{ executionQueue: [hold], agentSessionId: 'a' },
				{ agentSessionId: 'a', saveToHistory: true }
			)
		).toBe(false);
	});

	it('returns false when no agentSessionId on tab or session', () => {
		expect(
			shouldRunSynopsisOnExit(
				{ executionQueue: [], agentSessionId: undefined, pendingAICommandForSynopsis: '/c' },
				{ agentSessionId: null, saveToHistory: true }
			)
		).toBe(false);
	});

	it('ignores work queued for OTHER tabs', () => {
		// The queue is agent-wide; a synopsis resumes one tab's provider session.
		// Another tab's queued message must not drop this tab's History entry.
		const other = { id: 'q1', timestamp: 0, tabId: 'tab-b', type: 'message' as const };
		const otherHold = {
			id: 'q2',
			timestamp: 0,
			tabId: 'tab-c',
			type: 'message' as const,
			awaitingConsult: { pending: [], replies: [] },
		};
		expect(
			shouldRunSynopsisOnExit(
				{ executionQueue: [other, otherHold] as any, agentSessionId: 'a' },
				{ id: 'tab-a', agentSessionId: 'a', saveToHistory: true }
			)
		).toBe(true);
	});

	it('still defers when the completed tab has its own queued follow-up', () => {
		const own = { id: 'q1', timestamp: 0, tabId: 'tab-a', type: 'message' as const };
		expect(
			shouldRunSynopsisOnExit(
				{ executionQueue: [own] as any, agentSessionId: 'a' },
				{ id: 'tab-a', agentSessionId: 'a', saveToHistory: true }
			)
		).toBe(false);
	});

	it('returns true when tab has saveToHistory and agentSessionId', () => {
		expect(
			shouldRunSynopsisOnExit(
				{ executionQueue: [], agentSessionId: undefined },
				{ agentSessionId: 'a', saveToHistory: true }
			)
		).toBe(true);
	});

	it('returns true when session has pendingAICommandForSynopsis and the tab has a conversation', () => {
		expect(
			shouldRunSynopsisOnExit(
				{ executionQueue: [], agentSessionId: 'a', pendingAICommandForSynopsis: '/c' },
				{ agentSessionId: 'a', saveToHistory: false }
			)
		).toBe(true);
	});

	// The agent-level id is the last conversation ANY tab reported. A tab whose first turn failed
	// has none, and its synopsis used to resume that other tab's conversation.
	it('never runs on the agent-level conversation when the completed tab has none', () => {
		const session = {
			executionQueue: [],
			agentSessionId: 'other-tab',
			pendingAICommandForSynopsis: '/c',
		};
		expect(
			shouldRunSynopsisOnExit(session, { id: 'tab-b', agentSessionId: null, saveToHistory: true })
		).toBe(false);
		// With no tab known, the agent-level id is all there is.
		expect(shouldRunSynopsisOnExit(session, undefined)).toBe(true);
	});

	it('returns false when neither saveToHistory nor pendingAICommandForSynopsis is set', () => {
		expect(
			shouldRunSynopsisOnExit(
				{ executionQueue: [], agentSessionId: 'a' },
				{ agentSessionId: null, saveToHistory: false }
			)
		).toBe(false);
	});
});

describe('buildSynopsisPrompt', () => {
	it('returns the base prompt when no lastSynopsisTime', () => {
		expect(buildSynopsisPrompt({}, () => 'BASE')).toBe('BASE');
	});

	it('appends a since-last-synopsis instruction when lastSynopsisTime is set', () => {
		const out = buildSynopsisPrompt({ lastSynopsisTime: Date.now() - 5 * 60 * 1000 }, () => 'BASE');
		expect(out).toContain('BASE');
		expect(out).toMatch(/Only synopsize work done since the last synopsis/);
	});
});

describe('turnDidMeaningfulWork', () => {
	const log = (source: LogEntry['source']): { source: LogEntry['source'] } => ({ source });

	it('returns true when a tool ran after the last user message', () => {
		const logs = [log('user'), log('ai'), log('tool'), log('ai')];
		expect(turnDidMeaningfulWork(logs)).toBe(true);
	});

	it('returns false for a pure text Q&A turn (no tool use)', () => {
		const logs = [log('user'), log('thinking'), log('ai')];
		expect(turnDidMeaningfulWork(logs)).toBe(false);
	});

	it('only considers logs after the last user message', () => {
		// Tool use belonged to the PREVIOUS turn; the latest turn was pure Q&A.
		const logs = [log('user'), log('tool'), log('ai'), log('user'), log('ai')];
		expect(turnDidMeaningfulWork(logs)).toBe(false);
	});

	it('counts a tool that ran when there is no user message in the buffer', () => {
		const logs = [log('tool'), log('ai')];
		expect(turnDidMeaningfulWork(logs)).toBe(true);
	});

	it('always counts a custom AI command as meaningful work', () => {
		const logs = [log('user'), log('ai')];
		expect(turnDidMeaningfulWork(logs, true)).toBe(true);
	});

	it('returns false for an empty log buffer', () => {
		expect(turnDidMeaningfulWork([])).toBe(false);
	});

	it('records the turn when tool logs are not observable (thinking off)', () => {
		// Tabs with thinking off never emit `source: 'tool'` logs, so a tool-free
		// buffer cannot prove the turn was idle - record it rather than drop the
		// History entry.
		const logs = [log('user'), log('ai')];
		expect(turnDidMeaningfulWork(logs, false, false)).toBe(true);
	});

	it('still requires tool use when tool logs ARE observable (thinking on)', () => {
		const logs = [log('user'), log('ai')];
		expect(turnDidMeaningfulWork(logs, false, true)).toBe(false);
	});
});

describe('runExitSynopsis', () => {
	it('records a history entry and fires the synopsis toast on success', async () => {
		const deps = makeDeps();
		deps.spawn.mockResolvedValue({
			success: true,
			response: 'response text',
			usageStats: { inputTokens: 1 },
			contextUsage: 0.5,
		});
		vi.mocked(parseSynopsis).mockReturnValue({
			shortSummary: 'short',
			fullSynopsis: 'full',
			nothingToReport: false,
		} as any);

		await runExitSynopsis(makeSynopsisData(), deps);

		expect(deps.addHistory).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'USER', summary: 'short', fullResponse: 'full' })
		);
		expect(deps.updateLastSynopsisTime).toHaveBeenCalledWith('sess-1', 'tab-1', expect.any(Number));
		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'info', title: 'Synopsis', message: 'short' })
		);
		expect(deps.refresh).toHaveBeenCalled();
	});

	it('skips history when nothingToReport is set', async () => {
		const deps = makeDeps();
		deps.spawn.mockResolvedValue({ success: true, response: 'r' });
		vi.mocked(parseSynopsis).mockReturnValue({
			shortSummary: '',
			fullSynopsis: '',
			nothingToReport: true,
		} as any);

		await runExitSynopsis(makeSynopsisData(), deps);

		expect(deps.addHistory).not.toHaveBeenCalled();
		expect(notifyToast).not.toHaveBeenCalled();
	});

	it('does nothing when spawn returns no success', async () => {
		const deps = makeDeps();
		deps.spawn.mockResolvedValue({ success: false });

		await runExitSynopsis(makeSynopsisData(), deps);

		expect(deps.addHistory).not.toHaveBeenCalled();
		expect(deps.updateLastSynopsisTime).not.toHaveBeenCalled();
	});

	it('surfaces the provider error instead of writing it to History', async () => {
		// The failure mode this guards: a synopsis whose resume no longer fits
		// the model's context window prints "Prompt is too long" and exits. That
		// text must never become the entry, and the turn it failed to cover must
		// stay eligible for the next synopsis (no lastSynopsisTime stamp).
		const deps = makeDeps();
		deps.spawn.mockResolvedValue({
			success: false,
			response: 'Prompt is too long',
			error: 'Prompt is too long',
			errorKind: 'process-exit',
		});

		await runExitSynopsis(makeSynopsisData(), deps);

		expect(deps.addHistory).not.toHaveBeenCalled();
		expect(deps.updateLastSynopsisTime).not.toHaveBeenCalled();
		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({
				color: 'yellow',
				title: 'Synopsis failed',
				message: 'Prompt is too long',
			})
		);
	});

	it('returns silently when spawn ref is null', async () => {
		const deps = makeDeps();
		(deps as any).spawnBackgroundSynopsisRef = { current: null };
		await runExitSynopsis(makeSynopsisData(), deps);
		// No-op; nothing crashes.
		expect(notifyToast).not.toHaveBeenCalled();
	});

	it('persists tab name via claude IPC for claude-code agents', async () => {
		const deps = makeDeps();
		deps.spawn.mockResolvedValue({ success: true, response: 'r' });
		vi.mocked(parseSynopsis).mockReturnValue({
			shortSummary: 's',
			fullSynopsis: 'f',
			nothingToReport: false,
		} as any);

		await runExitSynopsis(makeSynopsisData({ tabName: 'My Custom Name' }), deps);

		expect((window as any).maestro.claude.updateSessionName).toHaveBeenCalledWith(
			'/cwd',
			'agent-1',
			'My Custom Name'
		);
	});

	it('persists tab name via agentSessions IPC for non-claude-code agents', async () => {
		const deps = makeDeps();
		deps.spawn.mockResolvedValue({ success: true, response: 'r' });
		vi.mocked(parseSynopsis).mockReturnValue({
			shortSummary: 's',
			fullSynopsis: 'f',
			nothingToReport: false,
		} as any);

		await runExitSynopsis(
			makeSynopsisData({ tabName: 'My Custom Name', toolType: 'codex' as any }),
			deps
		);

		expect((window as any).maestro.agentSessions.setSessionName).toHaveBeenCalledWith(
			'codex',
			'/cwd',
			'agent-1',
			'My Custom Name'
		);
	});

	it("skips tab name persistence when the name is this session's own id label", async () => {
		const deps = makeDeps();
		deps.spawn.mockResolvedValue({ success: true, response: 'r' });
		vi.mocked(parseSynopsis).mockReturnValue({
			shortSummary: 's',
			fullSynopsis: 'f',
			nothingToReport: false,
		} as any);

		await runExitSynopsis(
			makeSynopsisData({
				agentSessionId: 'ab12cd34-90ca-43c7-98ae-c42a09cf23ad',
				tabName: 'AB12CD34',
			}),
			deps
		);

		expect((window as any).maestro.claude.updateSessionName).not.toHaveBeenCalled();
	});

	// The guard compares against the formatter rather than matching a hex shape,
	// so it also catches the labels an 8-hex regex never could.
	it('skips the OpenCode and Codex id labels too', async () => {
		const deps = makeDeps();
		deps.spawn.mockResolvedValue({ success: true, response: 'r' });
		vi.mocked(parseSynopsis).mockReturnValue({
			shortSummary: 's',
			fullSynopsis: 'f',
			nothingToReport: false,
		} as any);

		await runExitSynopsis(
			makeSynopsisData({
				agentSessionId: 'ses_4bcd1234',
				tabName: 'SES_4BCD',
				toolType: 'opencode' as any,
			}),
			deps
		);
		await runExitSynopsis(
			makeSynopsisData({
				agentSessionId: 'thread_abc12345',
				tabName: 'THR_ABC1',
				toolType: 'codex' as any,
			}),
			deps
		);

		expect((window as any).maestro.agentSessions.setSessionName).not.toHaveBeenCalled();
	});

	it("PERSISTS an id-shaped name that is not THIS session's label", async () => {
		// A user is free to name a tab "AB12CD34". Against a different session id
		// that is a real custom name, and the old hex-shape regex threw it away.
		const deps = makeDeps();
		deps.spawn.mockResolvedValue({ success: true, response: 'r' });
		vi.mocked(parseSynopsis).mockReturnValue({
			shortSummary: 's',
			fullSynopsis: 'f',
			nothingToReport: false,
		} as any);

		await runExitSynopsis(makeSynopsisData({ tabName: 'AB12CD34' }), deps);

		expect((window as any).maestro.claude.updateSessionName).toHaveBeenCalledWith(
			'/cwd',
			'agent-1',
			'AB12CD34'
		);
	});

	it('swallows errors thrown by spawn', async () => {
		const deps = makeDeps();
		deps.spawn.mockRejectedValue(new Error('boom'));
		await expect(runExitSynopsis(makeSynopsisData(), deps)).resolves.toBeUndefined();
	});
});

describe('turnSenderHost', () => {
	const logs = (...sentFrom: (string | undefined)[]) => ({
		logs: [
			...sentFrom.map((host) => ({ source: 'user' as const, sentFrom: host })),
			{ source: 'ai' as const },
		],
	});

	it('names the computer the last message came from, unless it is this one', () => {
		expect(turnSenderHost(logs('desk', 'laptop'))).toBe('laptop');
		expect(turnSenderHost(logs('laptop', 'desk'))).toBeUndefined();
		expect(turnSenderHost(logs('laptop', undefined))).toBeUndefined();
		expect(turnSenderHost(undefined)).toBeUndefined();
	});
});
