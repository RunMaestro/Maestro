import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AITab, Session } from '../../../renderer/types';
import { followHostedPianola, pruneHostedPianola } from '../../../renderer/services/hostedPianola';
import { NO_REACH, notePianolaReach } from '../../../renderer/services/pianolaDriving';

function makeTab(overrides: Partial<AITab> = {}): AITab {
	return {
		id: 'tab-1',
		agentSessionId: null,
		name: 'Main',
		starred: false,
		logs: [],
		inputValue: '',
		stagedImages: [],
		createdAt: 1000,
		state: 'idle',
		...overrides,
	};
}

function makeSession(id: string, tab: AITab): Session {
	return {
		id,
		name: 'Hosted',
		toolType: 'claude-code',
		state: 'idle',
		cwd: '/repo',
		fullPath: '/repo',
		isGitRepo: false,
		aiLogs: [],
		shellLogs: [],
		workLog: [],
		contextUsage: 0,
		inputMode: 'ai',
		aiPid: 0,
		terminalPid: 0,
		port: 0,
		isLive: false,
		changedFiles: [],
		fileTree: [],
		fileExplorerExpanded: [],
		fileExplorerScrollPos: 0,
		shellCwd: '/repo',
		aiCommandHistory: [],
		shellCommandHistory: [],
		executionQueue: [],
		activeTimeMs: 0,
		aiTabs: [tab],
		activeTabId: tab.id,
		closedTabHistory: [],
		filePreviewTabs: [],
		activeFileTabId: null,
		unifiedTabOrder: [{ type: 'ai', id: tab.id }],
		unifiedClosedTabHistory: [],
	} as unknown as Session;
}

describe('hostedPianola', () => {
	beforeEach(() => {
		pruneHostedPianola(new Set());
		notePianolaReach(NO_REACH);
	});

	it('pulls the saved transcript when a driven hosted tab finishes a turn', () => {
		notePianolaReach({ on: true, driven: new Set(['agent-1']), covered: null, leftOut: new Set() });
		const prior = makeSession('agent-1', makeTab({ state: 'busy', thinkingStartTime: 2000 }));
		const next = makeSession(
			'agent-1',
			makeTab({
				state: 'idle',
				logs: [
					{ id: 'u1', timestamp: 2000, source: 'user', text: 'Run tests' },
					{ id: 'a1', timestamp: 2100, source: 'stdout', text: 'Working...', hostLive: true },
				],
			})
		);
		const read = vi.fn();
		followHostedPianola(
			prior,
			next,
			{ read, isCurrent: () => false },
			{ ended: true, hostAnswers: false },
			3000
		);
		expect(read).toHaveBeenCalledWith('tab-1');
	});

	it('skips pulling when the headless host drives the agent itself', () => {
		notePianolaReach({ on: true, driven: new Set(['agent-1']), covered: null, leftOut: new Set() });
		const prior = makeSession('agent-1', makeTab({ state: 'busy', thinkingStartTime: 2000 }));
		const next = makeSession('agent-1', makeTab({ state: 'idle' }));
		const read = vi.fn();
		followHostedPianola(
			prior,
			next,
			{ read, isCurrent: () => false },
			{ ended: true, hostAnswers: true },
			3000
		);
		expect(read).not.toHaveBeenCalled();
	});

	it('skips pulling when the agent is not driven by Pianola', () => {
		const prior = makeSession('agent-1', makeTab({ state: 'busy', thinkingStartTime: 2000 }));
		const next = makeSession('agent-1', makeTab({ state: 'idle' }));
		const read = vi.fn();
		followHostedPianola(
			prior,
			next,
			{ read, isCurrent: () => false },
			{ ended: true, hostAnswers: false },
			3000
		);
		expect(read).not.toHaveBeenCalled();
	});

	it('stops pulling once the saved answer lands without hostLive entries', () => {
		notePianolaReach({ on: true, driven: new Set(['agent-1']), covered: null, leftOut: new Set() });
		const prior = makeSession('agent-1', makeTab({ state: 'busy', thinkingStartTime: 2000 }));
		const nextWithSaved = makeSession(
			'agent-1',
			makeTab({
				state: 'idle',
				logs: [
					{ id: 'u1', timestamp: 2000, source: 'user', text: 'Run tests' },
					{ id: 'a1', timestamp: 2200, source: 'stdout', text: 'All tests passed.' },
				],
			})
		);
		const read = vi.fn();
		followHostedPianola(
			prior,
			nextWithSaved,
			{ read, isCurrent: () => false },
			{ ended: true, hostAnswers: false },
			3000
		);
		expect(read).not.toHaveBeenCalled();
	});

	it('pulls the saved transcript for a stale idle tab whose busy state coalesced', () => {
		notePianolaReach({ on: true, driven: new Set(['agent-1']), covered: null, leftOut: new Set() });
		const prior = makeSession('agent-1', makeTab({ state: 'idle' }));
		const next = makeSession('agent-1', makeTab({ state: 'idle' }));
		const read = vi.fn();
		followHostedPianola(
			prior,
			next,
			{ read, isCurrent: () => false },
			{ ended: true, hostAnswers: false, isStale: (tabId) => tabId === 'tab-1' },
			3000
		);
		expect(read).toHaveBeenCalledWith('tab-1');
	});
});
