import React, { useState, useCallback } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { CommandConfigPanel } from '../../../../../renderer/components/CuePipelineEditor/panels/CommandConfigPanel';
import { PolicyDiagnosticChip } from '../../../../../renderer/components/CuePipelineEditor/PolicyDiagnosticChip';
import { LayerStackProvider } from '../../../../../renderer/contexts/LayerStackContext';
import {
	applyPolicySafeFixToState,
	resolvePolicySafeFix,
} from '../../../../../renderer/components/CuePipelineEditor/utils/policyNodeMatch';
import {
	flushAllPendingEdits,
	__resetPendingEditsRegistryForTests,
} from '../../../../../renderer/hooks/cue/pendingEditsRegistry';
import { usePipelineMutations } from '../../../../../renderer/hooks/cue/usePipelineMutations';
import type { CuePolicyViolation } from '../../../../../shared/cue/policy-contracts';
import type { CommandNodeData, CuePipelineState } from '../../../../../shared/cue-pipeline-types';
import { mockTheme } from '../../../../helpers/mockTheme';

function makeShellViolation(): CuePolicyViolation {
	return {
		policyId: 'cue.floor.shell-arg-safety',
		tier: 0,
		outcome: 'block',
		code: 'CUE_SAFETY_FLOOR_VIOLATION',
		message: 'Raw template interpolation inside shell command.',
		overridable: false,
		allowedScopes: [],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		enterpriseLocked: false,
		nodeKey: 'cmd-key-1',
		safeFix: {
			label: 'Switch to env-only ($CUE_*)',
			patch: { shell_arg_mode: 'env-only' },
		},
		blastRadius: {
			summary: 'Shell injection risk.',
			affectedAgents: ['Alpha'],
			affectedSubscriptions: ['lint-pr'],
		},
		remediation: {
			summary: 'Switch to env-only.',
		},
	};
}

function makeInitialState(selectedPipelineId: string | null): CuePipelineState {
	return {
		selectedPipelineId,
		pipelines: [
			{
				id: 'p1',
				name: 'Pipeline 1',
				color: '#06b6d4',
				nodes: [
					{
						id: 'cmd-1',
						type: 'command',
						position: { x: 0, y: 0 },
						data: {
							name: 'lint-pr',
							mode: 'shell',
							shell: 'npm run lint -- {{CUE_FILE_PATH}}',
							owningSessionId: 's1',
							owningSessionName: 'Alpha',
							nodeKey: 'cmd-key-1',
						},
					},
				],
				edges: [],
			},
		],
	};
}

function Harness({
	initialSelectedPipelineId,
	onStateChange,
}: {
	initialSelectedPipelineId: string | null;
	onStateChange: (state: CuePipelineState) => void;
}) {
	const [pipelineState, setPipelineState] = useState<CuePipelineState>(() => {
		const initial = makeInitialState(initialSelectedPipelineId);
		onStateChange(initial);
		return initial;
	});

	const setStateAndNotify: React.Dispatch<React.SetStateAction<CuePipelineState>> = useCallback(
		(updater) => {
			setPipelineState((prev) => {
				const next = typeof updater === 'function' ? updater(prev) : updater;
				onStateChange(next);
				return next;
			});
		},
		[onStateChange]
	);

	const isAllPipelinesView = pipelineState.selectedPipelineId === null;
	const { onUpdateNode } = usePipelineMutations({
		setPipelineState: setStateAndNotify,
		selection: {
			selectedNodePipelineId: pipelineState.selectedPipelineId,
			selectedEdgePipelineId: null,
			setSelectedNodeId: vi.fn(),
			setSelectedEdgeId: vi.fn(),
		},
	});

	const violation = makeShellViolation();
	const canApplySafeFix = useCallback(
		(v: CuePolicyViolation) => {
			if (isAllPipelinesView) return false;
			const targets = pipelineState.pipelines.filter(
				(p) => p.id === pipelineState.selectedPipelineId
			);
			return resolvePolicySafeFix(v, targets) !== null;
		},
		[isAllPipelinesView, pipelineState]
	);

	const handleApplySafeFix = useCallback(
		(v: CuePolicyViolation) => {
			if (isAllPipelinesView) return;
			flushAllPendingEdits();
			setStateAndNotify((prev) => applyPolicySafeFixToState(prev, v));
		},
		[isAllPipelinesView, setStateAndNotify]
	);

	return (
		<LayerStackProvider>
			<PolicyDiagnosticChip
				theme={mockTheme}
				violations={[violation]}
				canApplySafeFix={canApplySafeFix}
				onApplySafeFix={handleApplySafeFix}
			/>
			<CommandConfigPanel
				node={pipelineState.pipelines[0].nodes[0]}
				theme={mockTheme}
				sessions={[{ id: 's1', name: 'Alpha', toolType: 'claude-code' }]}
				onUpdateNode={onUpdateNode}
			/>
		</LayerStackProvider>
	);
}

describe('policySafeFix flush & All Pipelines guard', () => {
	const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');

	beforeEach(() => {
		Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
		__resetPendingEditsRegistryForTests();
	});

	afterEach(() => {
		vi.useRealTimers();
		if (originalPlatformDescriptor) {
			Object.defineProperty(process, 'platform', originalPlatformDescriptor);
		}
	});

	it('flushes pending debounced shell edits before applying the diagnostic fix so the final shell rewrites the NEW text', () => {
		vi.useFakeTimers();
		let latestState: CuePipelineState = makeInitialState('p1');

		render(
			<Harness
				initialSelectedPipelineId="p1"
				onStateChange={(s) => {
					latestState = s;
				}}
			/>
		);

		const textarea = screen.getByPlaceholderText(/npm run lint/i);
		fireEvent.change(textarea, {
			target: { value: 'npm run test -- {{CUE_GH_TITLE}}' },
		});

		fireEvent.click(screen.getByTestId('policy-diagnostic-chip'));
		fireEvent.click(screen.getByRole('button', { name: 'Switch to env-only ($CUE_*)' }));

		act(() => {
			vi.advanceTimersByTime(500);
		});

		const finalShell = (latestState.pipelines[0].nodes[0].data as CommandNodeData).shell;
		expect(finalShell).toBe('npm run test -- "$CUE_GH_TITLE"');
	});

	it('hides safe-fix buttons and does not mutate state in the read-only All Pipelines view', () => {
		let latestState: CuePipelineState = makeInitialState(null);

		render(
			<Harness
				initialSelectedPipelineId={null}
				onStateChange={(s) => {
					latestState = s;
				}}
			/>
		);

		fireEvent.click(screen.getByTestId('policy-diagnostic-chip'));
		expect(
			screen.queryByRole('button', { name: 'Switch to env-only ($CUE_*)' })
		).not.toBeInTheDocument();

		const next = applyPolicySafeFixToState(latestState, makeShellViolation());
		expect(next).toBe(latestState);
		expect((next.pipelines[0].nodes[0].data as CommandNodeData).shell).toBe(
			'npm run lint -- {{CUE_FILE_PATH}}'
		);
	});
});
