import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
	PianolaDecisionRecord,
	PianolaSupervisedTarget,
} from '../../../shared/pianola/storage';

const mocks = vi.hoisted(() => ({
	decisions: [] as PianolaDecisionRecord[],
	targets: [] as PianolaSupervisedTarget[],
	appendDelayMs: 0,
	takeOrphan: vi.fn(),
	loggerWarn: vi.fn(),
}));

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: mocks.loggerWarn, error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../shared/encoreFeatureDefaults', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../shared/encoreFeatureDefaults')>();
	return {
		...actual,
		isEncoreFeatureEnabled: () => true,
	};
});
vi.mock('../../../main/stores', () => ({
	getSettingsStore: () => ({ get: () => undefined }),
	getSessionsStore: () => ({ get: () => [] }),
}));
vi.mock('../../../main/pianola/pianola-store-main', () => ({
	pianolaDir: () => '/tmp/pianola-sweep-test',
	readSupervisorTargets: () => mocks.targets,
	readDecisions: () => [...mocks.decisions],
	appendDecisionAsync: vi.fn(async (record: PianolaDecisionRecord) => {
		if (mocks.appendDelayMs > 0) {
			await new Promise((resolve) => setTimeout(resolve, mocks.appendDelayMs));
		}
		mocks.decisions.push(record);
	}),
	readPlans: () => [],
	getProfile: () => ({ entry: null }),
}));
vi.mock('../../../main/pianola/pianola-driver', () => ({
	awaitsDriver: () => false,
	PianolaDriver: class {
		takeOrphan = mocks.takeOrphan;
		take = vi.fn();
		resume = vi.fn(async () => undefined);
	},
}));
vi.mock('../../../main/pianola/pianola-turn-reader', () => ({
	PIANOLA_READER_SETTING: 'pianolaReader',
	askReader: vi.fn(),
	clearReaderProblem: vi.fn(),
	createTurnReader: () => vi.fn(async () => null),
	readerState: () => ({ name: 'Test Reader', setting: { mode: 'small' } }),
	readReaderSetting: () => ({ mode: 'small' }),
	testTurnReader: vi.fn(),
}));

import {
	configurePianolaDriver,
	sweepWaitingChats,
} from '../../../main/pianola/pianola-driver-host';

const DRIVE_TARGET: PianolaSupervisedTarget = {
	id: 'scope-1',
	kind: 'watch-scope',
	enabled: true,
	drive: true,
	createdAt: 0,
	managerAgentId: 'pianola-1',
	selection: { mode: 'everything', excludedAgentIds: [], excludedGroupIds: [] },
};

function makeDesktopSessions(tabs: Array<{ agentId: string; tabId: string }>) {
	const ownerIds = [...new Set(tabs.map((tab) => tab.agentId))];
	return {
		supervisionVersion: 1 as const,
		complete: true as const,
		capturedAt: Date.now(),
		owners: ownerIds.map((id) => ({
			id,
			cwd: '/tmp/repo',
			parentSessionId: null,
			groupId: null,
			isPianola: false,
			remote: false,
		})),
		sessions: tabs.map(({ agentId, tabId }) => ({
			agentId,
			tabId,
			createdAt: 1000,
			supervision: {
				lineageComplete: true,
				cwd: '/tmp/repo',
				parentSessionId: null,
				groupId: null,
				isPianola: false,
				remote: false,
				paused: false,
				busy: false,
				consult: false,
				ephemeral: false,
				cursorAvailable: false,
				cursor: null,
			},
		})),
	};
}

describe('sweepWaitingChats', () => {
	beforeEach(() => {
		mocks.decisions = [];
		mocks.targets = [DRIVE_TARGET];
		mocks.appendDelayMs = 0;
		mocks.takeOrphan.mockReset();
		mocks.loggerWarn.mockReset();
		configurePianolaDriver({
			choice: () => ({
				name: 'Test Reader',
				provider: 'openai',
				model: 'gpt-5-mini',
				send: vi.fn(),
			}),
			setting: () => ({ mode: 'small' }),
		} as Parameters<typeof configurePianolaDriver>[0]);
	});

	it('serializes overlapping sweeps so the same waiting turn is only queued once', async () => {
		mocks.appendDelayMs = 30;
		const native = {
			listDesktopSessions: () => makeDesktopSessions([{ agentId: 'a1', tabId: 't1' }]),
			getStoredSessionHistory: () => ({
				messages: [
					{
						id: 'u1',
						role: 'user',
						content: 'Implement feature X',
						timestamp: '2026-01-01T00:00:00Z',
					},
					{
						id: 'm1',
						role: 'assistant',
						content: 'Should I proceed with running the tests now?',
						timestamp: '2026-01-01T00:00:05Z',
					},
				],
			}),
		};

		const [first, second] = await Promise.all([
			sweepWaitingChats(native as Parameters<typeof sweepWaitingChats>[0]),
			sweepWaitingChats(native as Parameters<typeof sweepWaitingChats>[0]),
		]);

		expect(first.queued + second.queued).toBe(1);
		expect(first.skipped + second.skipped).toBe(1);
		expect(mocks.decisions).toHaveLength(1);
		expect(mocks.takeOrphan).toHaveBeenCalledTimes(1);
	});

	it('catches unreadable transcript failures per tab and continues sweeping remaining tabs', async () => {
		const native = {
			listDesktopSessions: () =>
				makeDesktopSessions([
					{ agentId: 'a-bad', tabId: 't-bad' },
					{ agentId: 'a-good', tabId: 't-good' },
				]),
			getStoredSessionHistory: (tabId: string) => {
				if (tabId === 't-bad') throw new Error('corrupt transcript file');
				return {
					messages: [
						{ id: 'u1', role: 'user', content: 'Fix bug Y', timestamp: '2026-01-01T00:00:00Z' },
						{
							id: 'm2',
							role: 'assistant',
							content: 'Should I commit the fix now?',
							timestamp: '2026-01-01T00:00:05Z',
						},
					],
				};
			},
		};

		const result = await sweepWaitingChats(native as Parameters<typeof sweepWaitingChats>[0]);

		expect(result.queued).toBe(1);
		expect(result.tabs.map((tab) => tab.tabId)).toEqual(['t-good']);
		expect(result.skipped).toBe(1);
		expect(result.errors).toEqual([
			{ agentId: 'a-bad', tabId: 't-bad', error: 'corrupt transcript file' },
		]);
		expect(mocks.loggerWarn).toHaveBeenCalled();
	});
});
