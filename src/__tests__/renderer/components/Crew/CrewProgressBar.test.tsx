/**
 * @vitest-environment jsdom
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import type { CrewGraphModel, CrewTaskSession } from '../../../../shared/crew/types';
import {
	buildFaultFixPrompt,
	CrewProgressBar,
	diagnoseTaskFaults,
} from '../../../../renderer/components/Crew/CrewProgressBar';

function makeFaultTask(overrides: Partial<CrewTaskSession> = {}): CrewTaskSession {
	const now = 1_750_000_025_000;
	return {
		taskId: 'ws-1:auth-hardening',
		workspaceHash: 'ws-1',
		workspaceLabel: 'maestro',
		maestroSessionId: 'sess-1',
		maestroTabId: 'tab-1',
		flashmobSlug: 'auth-hardening',
		effortId: null,
		provenance: 'flashmob_telemetry',
		title: 'Auth Hardening FlashMob',
		promptPreview: 'Harden auth routes',
		status: 'blocked',
		progressPct: 40,
		engagedPersonaIds: ['neckbeard', 'hipster', 'edgelord'],
		hiredPersonaIds: ['neckbeard', 'hipster', 'edgelord'],
		tokensInput: 0,
		tokensOutput: 0,
		tokensCacheRead: 0,
		tokensCacheWrite: 0,
		costUsd: null,
		vvProduced: 0,
		startedAtMs: now - 25_000,
		updatedAtMs: now,
		endedAtMs: now,
		boardAuditGates: {
			disjointOwnership: 'fail',
			verified1to4: 'fail',
			idempotentBoard: 'pass',
		},
		gateLedgerBadge: 'FAULT',
		...overrides,
	};
}

function makeFaultGraph(): CrewGraphModel {
	return {
		taskId: 'ws-1:auth-hardening',
		revision: 2,
		generatedAtMs: 1_750_000_025_000,
		overallProgressPct: 40,
		activePhaseLabel: 'Blocked on Gate',
		atStep: null,
		totalSteps: 2,
		boardAuditGates: {
			disjointOwnership: 'fail',
			verified1to4: 'fail',
			idempotentBoard: 'pass',
		},
		segments: [
			{
				nodeId: 'neckbeard',
				personaId: 'neckbeard',
				label: 'NeckBeard',
				status: 'blocked',
				weight: 1,
				completionPct: 40,
			},
			{
				nodeId: 'hipster',
				personaId: 'hipster',
				label: 'Hipster',
				status: 'working',
				weight: 1,
				completionPct: 40,
			},
		],
		nodes: [
			{
				id: 'neckbeard',
				personaId: 'neckbeard',
				displayName: 'NeckBeard',
				role: 'writer',
				waveNumber: 1,
				status: 'blocked',
				completionPct: 40,
				ownedPaths: ['src/auth/routes.ts'],
				checksHandles: [],
				reviewRounds: 2,
				maxReviewRounds: 3,
				tokensTotal: 0,
				costUsd: null,
				vvProduced: 0,
				postNumbers: [1],
			},
			{
				id: 'hipster',
				personaId: 'hipster',
				displayName: 'Hipster',
				role: 'writer',
				waveNumber: 1,
				status: 'working',
				completionPct: 40,
				ownedPaths: ['src/auth/routes.ts'],
				checksHandles: [],
				reviewRounds: 0,
				maxReviewRounds: 3,
				tokensTotal: 0,
				costUsd: null,
				vvProduced: 0,
				postNumbers: [2],
			},
		],
		edges: [],
		sequenceSteps: [],
		overflowClusters: [],
		truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
		boardParseWarning: null,
	};
}

describe('CrewProgressBar Fault Diagnostics & Resolution', () => {
	it('diagnoses overlapping ownedPaths, uncovered workers, and blocked slices and builds a concrete fix prompt', () => {
		const task = makeFaultTask();
		const graph = makeFaultGraph();
		const faults = diagnoseTaskFaults(task, graph);

		expect(
			faults.some((f) => f.id === 'gate-disjoint' && f.cause.includes('src/auth/routes.ts'))
		).toBe(true);
		expect(faults.some((f) => f.id === 'gate-verified' && f.cause.includes('NeckBeard'))).toBe(
			true
		);
		expect(faults.some((f) => f.id === 'node-neckbeard')).toBe(true);

		const prompt = buildFaultFixPrompt(task, faults);
		expect(prompt).toContain('.crew/flashmob/auth-hardening/board.md');
		expect(prompt).toContain('Disjoint Ownership');
		expect(prompt).toContain('1:4 Verified');
	});

	it('formats elapsed time in seconds (0:25, not 6:56:40), makes FAULT clickable, and runs 1-click fix / focus / board actions', () => {
		const task = makeFaultTask();
		const graph = makeFaultGraph();
		const onSelectNode = vi.fn();
		const onStageFixPrompt = vi.fn();
		const onCopyFixPrompt = vi.fn();
		const onInspectBoardStream = vi.fn();

		render(
			<CrewProgressBar
				theme={mockTheme}
				colorBlindMode={false}
				task={task}
				graph={graph}
				onSelectNode={onSelectNode}
				onStageFixPrompt={onStageFixPrompt}
				onCopyFixPrompt={onCopyFixPrompt}
				onInspectBoardStream={onInspectBoardStream}
				canStageFixInAgent={true}
			/>
		);

		const bar = screen.getByTestId('crew-progress-bar');
		// Elapsed time is 25s -> 0:25, NEVER 6:56:40
		expect(bar.textContent).toContain('0:25');
		expect(bar.textContent).not.toContain('6:56:40');
		// Concise header hides empty "-- tok" placeholder
		expect(bar.textContent).not.toContain('-- tok');

		// Click FAULT badge to open the Fault Diagnostics & Resolution drawer
		fireEvent.click(screen.getByTestId('crew-gate-ledger-badge'));
		const drawer = screen.getByTestId('crew-fault-drawer');
		expect(drawer.textContent).toContain('Disjoint Ownership Failed');
		expect(drawer.textContent).toContain('src/auth/routes.ts');
		expect(drawer.textContent).toContain('1:4 Verification Gate Failed');

		// Focus culprit slice
		fireEvent.click(screen.getAllByTestId('crew-fault-focus-neckbeard')[0]);
		expect(onSelectNode).toHaveBeenCalledWith('neckbeard');

		// Ask Agent to Fix stages concrete fix prompt
		fireEvent.click(screen.getByTestId('crew-fault-stage-fix-btn'));
		expect(onStageFixPrompt).toHaveBeenCalledWith(expect.stringContaining('auth-hardening'));

		// Copy Fix Prompt
		fireEvent.click(screen.getByTestId('crew-fault-copy-fix-btn'));
		expect(onCopyFixPrompt).toHaveBeenCalledWith(expect.stringContaining('Disjoint Ownership'));

		// Inspect Board Stream
		fireEvent.click(screen.getByTestId('crew-fault-inspect-board-btn'));
		expect(onInspectBoardStream).toHaveBeenCalledTimes(1);
	});

	it('hides all-unknown gate pills when no gates have evaluated yet', () => {
		const cleanTask = makeFaultTask({
			gateLedgerBadge: 'UNVERIFIED',
			boardAuditGates: {
				disjointOwnership: 'unknown',
				verified1to4: 'unknown',
				idempotentBoard: 'unknown',
			},
		});

		render(
			<CrewProgressBar theme={mockTheme} colorBlindMode={false} task={cleanTask} graph={null} />
		);

		expect(screen.queryByTestId('crew-board-audit-gates')).toBeNull();
	});

	it('rejects a stale graph whose taskId does not match the displayed task', () => {
		const staleGraphA = makeFaultGraph(); // taskId = 'ws-1:auth-hardening', has FAULT gates & blocked neckbeard
		const taskB = makeFaultTask({
			taskId: 'ws-2:billing-cleanup',
			flashmobSlug: 'billing-cleanup',
			title: 'Billing Cleanup FlashMob',
			status: 'running',
			progressPct: 75,
			gateLedgerBadge: 'BULLETPROOF',
			boardAuditGates: {
				disjointOwnership: 'pass',
				verified1to4: 'pass',
				idempotentBoard: 'pass',
			},
		});

		// Pure diagnostic helper ignores mismatched graph A and reports 0 faults for clean task B
		expect(diagnoseTaskFaults(taskB, staleGraphA)).toEqual([]);

		// Component uses task B's own progress/gates/badge and ignores stale graph A's segments/phase/nodes
		const { container } = render(
			<CrewProgressBar theme={mockTheme} colorBlindMode={false} task={taskB} graph={staleGraphA} />
		);

		const bar = screen.getByTestId('crew-progress-bar');
		expect(bar.textContent).toContain('Billing Cleanup FlashMob');
		expect(bar.textContent).toContain('75%');
		expect(bar.textContent).not.toContain('Blocked on Gate');
		expect(bar.textContent).not.toContain('40%');
		expect(screen.getByTestId('crew-gate-ledger-badge').textContent).toContain('BULLETPROOF');
		expect(screen.queryByTestId('crew-progress-expand-toggle')).toBeNull();
		expect(container.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe(
			'75'
		);
	});
});
