import { describe, it, expect } from 'vitest';
import {
	extractActiveTurnWorkingState,
	extractFocusToolLabel,
	formatWorkingElapsed,
	humanizeToolActivity,
} from '../../../renderer/components/TerminalOutput/utils/workingState';
import type { LogEntry } from '../../../renderer/types';

function makeLog(overrides: Partial<LogEntry>): LogEntry {
	return {
		id: `log-${Math.random().toString(36).slice(2)}`,
		timestamp: 1_700_000_000_000,
		source: 'tool',
		text: 'read_file',
		...overrides,
	};
}

describe('workingState utilities', () => {
	it('returns null when tab is idle', () => {
		const logs = [makeLog({ source: 'user', text: 'Hello' })];
		expect(extractActiveTurnWorkingState(logs, false)).toBeNull();
	});

	it('extracts steps card, focus phrase, and folded tool logs for the active turn', () => {
		const t0 = 1_700_000_000_000;
		const logs: LogEntry[] = [
			makeLog({ id: 'old-user', source: 'user', text: 'Old question', timestamp: t0 - 60_000 }),
			makeLog({ id: 'old-tool', source: 'tool', text: 'read_file', timestamp: t0 - 50_000 }),
			makeLog({ id: 'cur-user', source: 'user', text: 'Mark red zones', timestamp: t0 }),
			makeLog({
				id: 'steps-1',
				source: 'tool',
				text: 'update_steps',
				timestamp: t0 + 1000,
				metadata: {
					toolState: {
						status: 'completed',
						input: {
							steps: [
								{ title: 'Inspect timeline and replay zones', status: 'in_progress' },
								{ title: 'Persist WITS zones in backend', status: 'pending' },
							],
						},
					},
				},
			}),
			makeLog({
				id: 'focus-1',
				source: 'tool',
				text: 'update_focus',
				timestamp: t0 + 1200,
				metadata: {
					toolState: {
						status: 'completed',
						input: { focus: 'Inspecting timeline and replay zone rendering' },
					},
				},
			}),
			makeLog({
				id: 'read-1',
				source: 'tool',
				text: 'read_file',
				timestamp: t0 + 2000,
				metadata: {
					toolState: {
						status: 'running',
						input: { Path: '/repo/src/Timeline.tsx' },
					},
				},
			}),
		];

		const state = extractActiveTurnWorkingState(logs, true, t0);
		expect(state).not.toBeNull();
		expect(state?.focusLabel).toBe('Inspecting timeline and replay zone rendering');
		expect(state?.taskList?.tasks.map((t) => t.content)).toEqual([
			'Inspect timeline and replay zones',
			'Persist WITS zones in backend',
		]);
		expect(state?.activityLogs.map((l) => l.id)).toEqual(['read-1']);
		expect(state?.foldedLogIds.has('steps-1')).toBe(true);
		expect(state?.foldedLogIds.has('focus-1')).toBe(true);
		expect(state?.foldedLogIds.has('read-1')).toBe(true);
		expect(state?.foldedLogIds.has('old-tool')).toBe(false);
		expect(state?.startTime).toBe(t0);
	});

	it('falls back to humanized running tool activity when no update_focus was emitted', () => {
		const logs: LogEntry[] = [
			makeLog({ id: 'u1', source: 'user', text: 'Check tests' }),
			makeLog({
				id: 't1',
				source: 'tool',
				text: 'read_file',
				metadata: {
					toolState: {
						status: 'running',
						input: { Path: '/repo/src/App.tsx' },
					},
				},
			}),
		];

		const state = extractActiveTurnWorkingState(logs, true);
		expect(state?.focusLabel).toBe('Reading App.tsx');
	});

	it('extracts namespaced update_focus tool calls', () => {
		const log = makeLog({
			text: 'default_api:update_focus',
			metadata: { toolState: { input: { focus: 'Checking parser output' } } },
		});
		expect(extractFocusToolLabel(log)).toBe('Checking parser output');
	});

	it('humanizes common tool calls cleanly', () => {
		expect(
			humanizeToolActivity(
				makeLog({
					text: 'run_command',
					metadata: {
						toolState: { input: { toolSummary: 'Running unit tests', CommandLine: 'npm test' } },
					},
				})
			)
		).toBe('Running unit tests');
		expect(
			humanizeToolActivity(
				makeLog({
					text: 'edit_file',
					metadata: { toolState: { input: { Path: '/a/b/MainPanel.tsx' } } },
				})
			)
		).toBe('Editing MainPanel.tsx');
	});

	it('formats elapsed working duration cleanly', () => {
		expect(formatWorkingElapsed(0)).toBe('0s');
		expect(formatWorkingElapsed(12_400)).toBe('12s');
		expect(formatWorkingElapsed(105_000)).toBe('1m 45s');
		expect(formatWorkingElapsed(3_720_000)).toBe('1h 2m');
	});

	it('keeps failed update_focus and checklist tool calls inspectable in activityLogs', () => {
		const logs: LogEntry[] = [
			makeLog({ id: 'u1', source: 'user', text: 'Run checks' }),
			makeLog({
				id: 'focus-ok',
				source: 'tool',
				text: 'update_focus',
				metadata: { toolState: { status: 'completed', input: { focus: 'Running lint' } } },
			}),
			makeLog({
				id: 'focus-fail',
				source: 'tool',
				text: 'update_focus',
				metadata: { toolState: { status: 'failed', input: { focus: 'Rejected focus' } } },
			}),
			makeLog({
				id: 'steps-fail',
				source: 'tool',
				text: 'TodoWrite',
				metadata: {
					toolState: {
						status: 'failed',
						input: { todos: [{ content: 'Rejected step', status: 'in_progress' }] },
					},
				},
			}),
		];

		const state = extractActiveTurnWorkingState(logs, true);
		expect(state?.focusLabel).toBe('Running lint');
		expect(state?.taskList).toBeNull();
		expect(state?.activityLogs.map((l) => l.id)).toEqual(['focus-fail', 'steps-fail']);
	});

	it('does not let a subagent checklist overwrite the main agent taskList', () => {
		const logs: LogEntry[] = [
			makeLog({ id: 'u1', source: 'user', text: 'Refactor module' }),
			makeLog({
				id: 'parent-steps',
				source: 'tool',
				text: 'update_steps',
				metadata: {
					toolState: {
						status: 'completed',
						input: { steps: [{ title: 'Main plan step', status: 'in_progress' }] },
					},
				},
			}),
			makeLog({
				id: 'child-steps',
				source: 'tool',
				text: 'TodoWrite',
				metadata: {
					parentToolUseId: 'task-subagent-1',
					toolState: {
						status: 'completed',
						input: { todos: [{ content: 'Subagent internal step', status: 'in_progress' }] },
					},
				},
			}),
		];

		const state = extractActiveTurnWorkingState(logs, true);
		expect(state?.taskList?.tasks.map((t) => t.content)).toEqual(['Main plan step']);
		expect(state?.activityLogs.map((l) => l.id)).toEqual(['child-steps']);
	});

	it('treats tool status "error" the same as "failed" and preserves steered turns', () => {
		const logs: LogEntry[] = [
			makeLog({ id: 'u1', source: 'user', text: 'Ship feature' }),
			makeLog({
				id: 'steps-ok',
				source: 'tool',
				text: 'update_steps',
				metadata: {
					toolState: {
						status: 'completed',
						input: { steps: [{ title: 'Keep active checklist', status: 'in_progress' }] },
					},
				},
			}),
			makeLog({
				id: 'steered-user',
				source: 'user',
				text: 'Also check edge cases',
				steered: true,
			}),
			makeLog({
				id: 'steps-err',
				source: 'tool',
				text: 'TodoWrite',
				metadata: {
					toolState: {
						status: 'error',
						input: { todos: [{ content: 'Rejected OpenCode plan', status: 'in_progress' }] },
					},
				},
			}),
		];

		const state = extractActiveTurnWorkingState(logs, true);
		expect(state?.taskList?.tasks.map((t) => t.content)).toEqual(['Keep active checklist']);
		expect(state?.activityLogs.map((l) => l.id)).toEqual(['steps-err']);
		expect(state?.foldedLogIds.has('steps-ok')).toBe(true);
	});

	it('clears taskList on an empty plan snapshot and ignores subagent tools for fallback focus', () => {
		const logs: LogEntry[] = [
			makeLog({ id: 'u1', source: 'user', text: 'Investigate' }),
			makeLog({
				id: 'plan-1',
				source: 'tool',
				text: 'update_plan',
				metadata: {
					toolState: {
						status: 'completed',
						input: { plan: [{ step: 'Check logs', status: 'in_progress' }] },
					},
				},
			}),
			makeLog({
				id: 'plan-clear',
				source: 'tool',
				text: 'update_plan',
				metadata: {
					toolState: {
						status: 'completed',
						input: { plan: [] },
						planUpdate: { reporting: 'snapshot' },
					} as LogEntry['metadata'] extends { toolState?: infer T } ? T : never,
				},
			}),
			makeLog({
				id: 'parent-task',
				source: 'tool',
				text: 'Task',
				metadata: {
					toolState: {
						status: 'running',
						input: { role: 'Codebase Researcher' },
					},
				},
			}),
			makeLog({
				id: 'child-focus',
				source: 'tool',
				text: 'update_focus',
				metadata: {
					parentToolUseId: 'parent-task',
					toolState: {
						status: 'running',
						input: { focus: 'Subagent internal focus' },
					},
				},
			}),
		];

		const state = extractActiveTurnWorkingState(logs, true);
		expect(state?.taskList).toBeNull();
		expect(state?.focusLabel).toBe('Delegating to Codebase Researcher');
	});
});
