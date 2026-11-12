/**
 * @file goal-plan.test.ts
 * @description Tests for the `goal-plan show` and `goal-plan path` CLI commands
 *
 * The Plan Docs are real files in a temp Auto Run folder; only the agent
 * store is mocked.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SessionInfo } from '../../../shared/types';

vi.mock('../../../cli/services/storage', () => ({
	getSessionById: vi.fn(),
	resolveAgentId: vi.fn((id: string) => id),
}));

vi.mock('../../../cli/output/formatter', () => ({
	formatError: vi.fn((msg: string) => `Error: ${msg}`),
}));

import { findLatestGoalPlan, goalPlanPath, goalPlanShow } from '../../../cli/commands/goal-plan';
import { getSessionById, resolveAgentId } from '../../../cli/services/storage';

const PLAN_TEXT = [
	'---',
	'goal-run: run-1',
	'status: running',
	'iteration: 2',
	'max-iterations: 10',
	'progress: 40',
	'updated: 2026-11-12T10:00:00.000Z',
	'---',
	'',
	'## Goal',
	'Ship it',
	'',
	'## Exit Criteria',
	'Tests pass',
	'',
	'## Plan',
	'- [x] Map the flow <!-- id:a1 by:agent it:1 -->',
	'- [ ] Migrate the data <!-- id:a2 by:agent it:2 -->',
	'- [ ] Leave billing alone <!-- id:h1 by:human -->',
	'',
	'## Conductor Notes',
	'',
	'## Iteration Log',
	'- it:1 20% mapped',
	'- it:2 40% migrating',
	'',
].join('\n');

describe('goal-plan command', () => {
	let folder: string;
	let consoleSpy: ReturnType<typeof vi.spyOn>;
	let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
	let processExitSpy: ReturnType<typeof vi.spyOn>;

	const mockAgent = (overrides: Partial<SessionInfo> = {}): SessionInfo => ({
		id: 'agent-123',
		name: 'Test Agent',
		toolType: 'claude-code',
		cwd: '/path/to/project',
		projectRoot: '/path/to/project',
		autoRunFolderPath: folder,
		...overrides,
	});

	/** Write a Plan Doc under `Goals/` with the given mtime (seconds since epoch). */
	const writePlan = (name: string, text: string, mtimeSec: number): string => {
		const file = path.join(folder, 'Goals', name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
		fs.utimesSync(file, mtimeSec, mtimeSec);
		return file;
	};

	beforeEach(() => {
		vi.clearAllMocks();
		folder = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-plan-cli-'));
		vi.mocked(getSessionById).mockImplementation(() => mockAgent());
		consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		processExitSpy = vi
			.spyOn(process, 'exit')
			.mockImplementation((code?: string | number | null | undefined) => {
				throw new Error(`process.exit(${code})`);
			});
	});

	afterEach(() => {
		consoleSpy.mockRestore();
		consoleErrorSpy.mockRestore();
		processExitSpy.mockRestore();
		fs.rmSync(folder, { recursive: true, force: true });
	});

	describe('findLatestGoalPlan', () => {
		it('returns null when the folder has no Goals folder', () => {
			expect(findLatestGoalPlan(folder)).toBeNull();
		});

		it('picks the most recently written Plan Doc and skips other documents', () => {
			writePlan('2026-11-10-old.plan.md', PLAN_TEXT, 1_000);
			const newest = writePlan('2026-11-11-new.plan.md', PLAN_TEXT, 3_000);
			// A normal playbook in Goals/ is newer but is not a Plan Doc.
			writePlan('notes.md', '# notes', 5_000);

			expect(findLatestGoalPlan(folder)).toEqual({
				relPath: 'Goals/2026-11-11-new.plan.md',
				path: newest,
				modifiedMs: 3_000_000,
			});
		});

		it('breaks an mtime tie by the later file name', () => {
			writePlan('2026-11-10-a.plan.md', PLAN_TEXT, 2_000);
			writePlan('2026-11-12-b.plan.md', PLAN_TEXT, 2_000);

			expect(findLatestGoalPlan(folder)?.relPath).toBe('Goals/2026-11-12-b.plan.md');
		});
	});

	describe('show', () => {
		it('prints the Plan Doc text as-is', () => {
			writePlan('2026-11-12-ship-it.plan.md', PLAN_TEXT, 2_000);

			goalPlanShow({ agent: 'agent-123' });

			expect(resolveAgentId).toHaveBeenCalledWith('agent-123');
			expect(consoleSpy).toHaveBeenCalledTimes(1);
			expect(consoleSpy).toHaveBeenCalledWith(PLAN_TEXT.replace(/\n$/, ''));
		});

		it('prints metadata, plan progress and content as JSON', () => {
			const file = writePlan('2026-11-12-ship-it.plan.md', PLAN_TEXT, 2_000);

			goalPlanShow({ agent: 'agent-123', json: true });

			const output = JSON.parse(consoleSpy.mock.calls[0][0] as string);
			expect(output).toEqual({
				agentId: 'agent-123',
				agentName: 'Test Agent',
				folder,
				relPath: 'Goals/2026-11-12-ship-it.plan.md',
				path: file,
				modifiedAt: new Date(2_000_000).toISOString(),
				goalRun: 'run-1',
				status: 'running',
				iteration: 2,
				maxIterations: 10,
				progress: 40,
				plan: { checked: 1, total: 3 },
				updated: '2026-11-12T10:00:00.000Z',
				content: PLAN_TEXT,
			});
		});
	});

	describe('path', () => {
		it('prints the absolute path of the latest Plan Doc', () => {
			writePlan('2026-11-10-old.plan.md', PLAN_TEXT, 1_000);
			const newest = writePlan('2026-11-12-ship-it.plan.md', PLAN_TEXT, 2_000);

			goalPlanPath({ agent: 'agent-123' });

			expect(consoleSpy).toHaveBeenCalledWith(newest);
		});

		it('prints the metadata without the content as JSON', () => {
			writePlan('2026-11-12-ship-it.plan.md', PLAN_TEXT, 2_000);

			goalPlanPath({ agent: 'agent-123', json: true });

			const output = JSON.parse(consoleSpy.mock.calls[0][0] as string);
			expect(output.relPath).toBe('Goals/2026-11-12-ship-it.plan.md');
			expect(output.status).toBe('running');
			expect(output.plan).toEqual({ checked: 1, total: 3 });
			expect(output).not.toHaveProperty('content');
		});
	});

	describe('errors', () => {
		it('fails when the agent does not exist', () => {
			vi.mocked(getSessionById).mockReturnValue(undefined);

			expect(() => goalPlanPath({ agent: 'missing' })).toThrow('process.exit(1)');
			expect(consoleErrorSpy).toHaveBeenCalledWith('Error: Agent not found: missing');
		});

		it('fails with a hint when the agent has no Plan Doc', () => {
			expect(() => goalPlanShow({ agent: 'agent-123' })).toThrow('process.exit(1)');
			expect(consoleErrorSpy.mock.calls[0][0]).toContain('has no goal Plan Doc');
			expect(consoleErrorSpy.mock.calls[0][0]).toContain('maestro-cli goal-run');
		});

		it('reports errors as JSON with --json', () => {
			expect(() => goalPlanShow({ agent: 'agent-123', json: true })).toThrow('process.exit(1)');
			const output = JSON.parse(consoleErrorSpy.mock.calls[0][0] as string);
			expect(output.error).toContain('has no goal Plan Doc');
		});
	});
});
