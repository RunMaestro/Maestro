/**
 * Regression tests for CuePipelineEditor policy save gating:
 * 1. Cmd/Ctrl+S passes through `handleSaveWithPolicyCheck` instead of raw `handleSave`.
 * 2. Clicking Save / pressing Cmd+S during the 500ms debounce (or while an older
 *    evaluation is in flight) runs and awaits an immediate evaluation on the exact
 *    current draft before allowing save, and ignores stale async completions.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import React from 'react';
import type { CuePipeline } from '../../../../shared/cue-pipeline-types';
import { mockTheme } from '../../../helpers/mockTheme';

let capturedKeyboardSave: (() => void | Promise<void>) | undefined;
let capturedToolbarSave: (() => void | Promise<void>) | undefined;
const mockRawHandleSave = vi.fn();
let currentPipelines: CuePipeline[] = [];

const stableReactFlow = {
	fitView: vi.fn(),
	zoomIn: vi.fn(),
	zoomOut: vi.fn(),
	screenToFlowPosition: vi.fn((pos: unknown) => pos),
	setViewport: vi.fn(),
	getNodes: vi.fn(() => []),
};
const stableNodeInternals = new Map<string, unknown>();

vi.mock('reactflow', () => ({
	default: (props: { children?: React.ReactNode }) => (
		<div data-testid="react-flow">{props.children}</div>
	),
	ReactFlowProvider: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
	useReactFlow: () => stableReactFlow,
	useNodesInitialized: () => false,
	useStore: (selector: (s: { nodeInternals: Map<string, unknown> }) => unknown) =>
		selector({ nodeInternals: stableNodeInternals }),
	applyNodeChanges: (_changes: unknown[], nodes: unknown[]) => nodes,
	Background: () => null,
	Controls: () => null,
	MiniMap: () => null,
	ConnectionMode: { Loose: 'loose' },
	Position: { Left: 'left', Right: 'right' },
	Handle: () => null,
	MarkerType: { ArrowClosed: 'arrowclosed' },
}));

vi.mock('../../../../renderer/contexts/LayerStackContext', () => ({
	useLayerStack: () => ({
		registerLayer: vi.fn(() => 'layer-id'),
		unregisterLayer: vi.fn(),
		updateLayerHandler: vi.fn(),
	}),
}));

vi.mock('../../../../renderer/components/CuePipelineEditor/PipelineCanvas', () => ({
	PipelineCanvas: () => <div data-testid="pipeline-canvas" />,
}));

vi.mock('../../../../renderer/components/CuePipelineEditor/PipelineToolbar', () => ({
	PipelineToolbar: (props: { handleSave: () => void | Promise<void> }) => {
		capturedToolbarSave = props.handleSave;
		return <div data-testid="pipeline-toolbar" />;
	},
}));

vi.mock('../../../../renderer/components/CuePipelineEditor/PipelineContextMenu', () => ({
	PipelineContextMenu: () => null,
}));

vi.mock('../../../../renderer/hooks/cue/usePipelineKeyboard', () => ({
	usePipelineKeyboard: (params: { handleSave: () => void | Promise<void> }) => {
		capturedKeyboardSave = params.handleSave;
	},
}));

const stableSetPipelineState = vi.fn();
const stableSavedStateRef = { current: '' };
const stableValidationErrors: string[] = [];
const stableRunningPipelineIds = new Set<string>();
const stableRunningAgentsByPipeline = new Map();
const stableRunningSubscriptionsByPipeline = new Map();
const stableOptimisticTriggeredPipelineIds = new Set<string>();
const stableMarkPipelineTriggered = vi.fn();
const stablePersistLayout = vi.fn();
const stablePendingSavedViewportRef = { current: null };
const stableHandleDiscard = vi.fn();
const stableCreatePipeline = vi.fn();
const stableDeletePipeline = vi.fn();
const stableRenamePipeline = vi.fn();
const stableSelectPipeline = vi.fn();
const stableChangePipelineColor = vi.fn();
const stableOnUpdateNode = vi.fn();
const stableOnUpdateEdgePrompt = vi.fn();
const stableOnDeleteNode = vi.fn();
const stableOnUpdateEdge = vi.fn();
const stableOnDeleteEdge = vi.fn();

let currentPipelineState = {
	pipelines: currentPipelines,
	selectedPipelineId: 'p1' as string | null,
};

vi.mock('../../../../renderer/hooks/cue/usePipelineState', () => ({
	usePipelineState: () => ({
		pipelineState: currentPipelineState,
		setPipelineState: stableSetPipelineState,
		isAllPipelinesView: false,
		isDirty: true,
		savedStateRef: stableSavedStateRef,
		saveStatus: 'idle',
		validationErrors: stableValidationErrors,
		runningPipelineIds: stableRunningPipelineIds,
		runningAgentsByPipeline: stableRunningAgentsByPipeline,
		runningSubscriptionsByPipeline: stableRunningSubscriptionsByPipeline,
		optimisticTriggeredPipelineIds: stableOptimisticTriggeredPipelineIds,
		markPipelineTriggered: stableMarkPipelineTriggered,
		persistLayout: stablePersistLayout,
		pendingSavedViewportRef: stablePendingSavedViewportRef,
		pipelinesLoaded: true,
		handleSave: mockRawHandleSave,
		handleDiscard: stableHandleDiscard,
		createPipeline: stableCreatePipeline,
		deletePipeline: stableDeletePipeline,
		renamePipeline: stableRenamePipeline,
		selectPipeline: stableSelectPipeline,
		changePipelineColor: stableChangePipelineColor,
		onUpdateNode: stableOnUpdateNode,
		onUpdateEdgePrompt: stableOnUpdateEdgePrompt,
		onDeleteNode: stableOnDeleteNode,
		onUpdateEdge: stableOnUpdateEdge,
		onDeleteEdge: stableOnDeleteEdge,
	}),
}));

import { CuePipelineEditor } from '../../../../renderer/components/CuePipelineEditor/CuePipelineEditor';

function makeShellPipeline(shell: string): CuePipeline {
	return {
		id: 'p1',
		name: 'lint-pipeline',
		color: '#06b6d4',
		nodes: [
			{
				id: 't1',
				type: 'trigger',
				position: { x: 0, y: 0 },
				data: {
					eventType: 'github.pull_request',
					label: 'PR',
					config: { repo: 'acme/app' },
				},
			},
			{
				id: 'c1',
				type: 'command',
				position: { x: 300, y: 0 },
				data: {
					name: 'lint-pr',
					mode: 'shell',
					shell,
					owningSessionId: 's1',
					owningSessionName: 'Repo Agent',
				},
			},
		],
		edges: [{ id: 'e1', source: 't1', target: 'c1', mode: 'pass' }],
	};
}

describe('CuePipelineEditor policy save gate', () => {
	const mockEvaluateConfig = vi.fn();

	beforeEach(() => {
		vi.clearAllMocks();
		capturedKeyboardSave = undefined;
		capturedToolbarSave = undefined;
		currentPipelines = [makeShellPipeline('npm run lint')];
		currentPipelineState = { pipelines: currentPipelines, selectedPipelineId: 'p1' };
		(window as unknown as Record<string, unknown>).maestro = {
			...(window.maestro ?? {}),
			cuePolicy: {
				evaluateConfig: mockEvaluateConfig,
			},
		};
	});

	it('wires Cmd/Ctrl+S through the policy save gate and immediately evaluates an unreviewed draft during debounce', async () => {
		mockEvaluateConfig.mockImplementation(
			(input: { config?: { subscriptions?: Array<{ command?: { shell?: string } }> } }) => {
				const shell = input.config?.subscriptions?.[0]?.command?.shell ?? '';
				if (shell.includes('{{CUE_FILE_PATH}}')) {
					return Promise.resolve({
						ok: false,
						outcome: 'block',
						chokePoint: 'config-save',
						preset: 'balanced',
						managedPolicyRevision: null,
						appliedWaivers: [],
						evaluatedAt: Date.now(),
						violations: [
							{
								policyId: 'cue.floor.shell-arg-safety',
								tier: 0,
								outcome: 'block',
								code: 'CUE_SAFETY_FLOOR_VIOLATION',
								message: 'Raw {{CUE_FILE_PATH}} in shell command.',
								overridable: false,
								allowedScopes: [],
								maxDurationMs: null,
								requireConfirmPhrase: false,
								requireReason: false,
								enterpriseLocked: false,
								blastRadius: {
									summary: 'Shell injection',
									affectedAgents: ['Repo Agent'],
									affectedSubscriptions: ['lint-pr'],
								},
								remediation: { summary: 'Use "$CUE_FILE_PATH".' },
							},
						],
					});
				}
				return Promise.resolve({
					ok: true,
					outcome: 'allow',
					chokePoint: 'config-save',
					preset: 'balanced',
					managedPolicyRevision: null,
					appliedWaivers: [],
					evaluatedAt: Date.now(),
					violations: [],
				});
			}
		);

		const sessions = [
			{ id: 's1', name: 'Repo Agent', toolType: 'claude-code' as const, projectRoot: '/repo' },
		];

		const { rerender } = render(
			<CuePipelineEditor
				sessions={sessions}
				graphSessions={[]}
				onSwitchToSession={vi.fn()}
				onClose={vi.fn()}
				theme={mockTheme}
			/>
		);

		expect(capturedKeyboardSave).toBe(capturedToolbarSave);

		// Mutate the pipeline to include an unsafe shell template and trigger Cmd/Ctrl+S
		// immediately (before the 500ms debounce timer fires)
		currentPipelines = [makeShellPipeline('eslint {{CUE_FILE_PATH}}')];
		currentPipelineState = { pipelines: currentPipelines, selectedPipelineId: 'p1' };
		rerender(
			<CuePipelineEditor
				sessions={sessions}
				graphSessions={[]}
				onSwitchToSession={vi.fn()}
				onClose={vi.fn()}
				theme={mockTheme}
			/>
		);

		await act(async () => {
			await capturedKeyboardSave?.();
		});

		// Must have evaluated the unsafe draft immediately and blocked raw handleSave
		expect(mockEvaluateConfig).toHaveBeenCalled();
		expect(mockRawHandleSave).not.toHaveBeenCalled();
	});

	it('opens the Tier 2 review modal when Cmd/Ctrl+S evaluates a high-risk draft during debounce', async () => {
		mockEvaluateConfig.mockResolvedValue({
			ok: false,
			outcome: 'escalate',
			chokePoint: 'config-save',
			preset: 'balanced',
			managedPolicyRevision: null,
			appliedWaivers: [],
			evaluatedAt: Date.now(),
			violations: [
				{
					policyId: 'cue.risk.shell-untrusted-payload',
					tier: 2,
					outcome: 'escalate',
					code: 'CUE_POLICY_BLOCKED',
					message: 'Shell action on external PR requires review.',
					overridable: true,
					allowedScopes: ['once'],
					maxDurationMs: null,
					requireConfirmPhrase: false,
					requireReason: false,
					enterpriseLocked: false,
					blastRadius: {
						summary: 'External shell action',
						affectedAgents: ['Repo Agent'],
						affectedSubscriptions: ['lint-pr'],
					},
					remediation: { summary: 'Review before saving.' },
				},
			],
		});

		const sessions = [
			{ id: 's1', name: 'Repo Agent', toolType: 'claude-code' as const, projectRoot: '/repo' },
		];

		render(
			<CuePipelineEditor
				sessions={sessions}
				graphSessions={[]}
				onSwitchToSession={vi.fn()}
				onClose={vi.fn()}
				theme={mockTheme}
			/>
		);

		await act(async () => {
			await capturedKeyboardSave?.();
		});

		await waitFor(() => {
			expect(screen.getByText('Review High-Risk Action')).toBeInTheDocument();
		});
		expect(mockEvaluateConfig).toHaveBeenCalledWith(
			expect.objectContaining({
				projectRoot: '/repo',
				sessionId: 's1',
				chokePoint: 'config-save',
				config: expect.objectContaining({
					subscriptions: [expect.objectContaining({ name: 'lint-pr', agent_id: 's1' })],
				}),
			})
		);
		expect(mockRawHandleSave).not.toHaveBeenCalled();
	});
});
