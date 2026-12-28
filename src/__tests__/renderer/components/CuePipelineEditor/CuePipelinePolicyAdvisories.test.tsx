import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { NodePolicyBadge } from '../../../../renderer/components/CuePipelineEditor/nodes/NodePolicyBadge';
import { PolicyDiagnosticChip } from '../../../../renderer/components/CuePipelineEditor/PolicyDiagnosticChip';
import { CommandConfigPanel } from '../../../../renderer/components/CuePipelineEditor/panels/CommandConfigPanel';
import { TriggerConfig } from '../../../../renderer/components/CuePipelineEditor/panels/triggers/TriggerConfig';
import { AgentConfigPanel } from '../../../../renderer/components/CuePipelineEditor/panels/AgentConfigPanel';
import type { CuePolicyViolation } from '../../../../shared/cue/policy-contracts';
import type { CuePipeline, PipelineNode } from '../../../../shared/cue-pipeline-types';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { mockTheme } from '../../../helpers/mockTheme';

function makeViolation(overrides: Partial<CuePolicyViolation> = {}): CuePolicyViolation {
	return {
		policyId: 'cue.floor.shell-arg-safety',
		tier: 0,
		outcome: 'block',
		code: 'CUE_SAFETY_FLOOR_VIOLATION',
		message: 'Raw {{CUE_FILE_PATH}} interpolation inside shell command.',
		overridable: false,
		allowedScopes: [],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		enterpriseLocked: false,
		nodeKey: 'node-cmd-1',
		safeFix: {
			label: 'Replace with "$CUE_FILE_PATH"',
			patch: { shell: 'npm run lint -- "$CUE_FILE_PATH"' },
		},
		blastRadius: {
			summary: 'Shell injection risk.',
			affectedAgents: ['Agent 1'],
			affectedSubscriptions: ['lint-pr'],
		},
		remediation: {
			summary: 'Use "$CUE_FILE_PATH" environment variable instead.',
		},
		...overrides,
	};
}

describe('CuePipelineEditor policy advisories', () => {
	it('NodePolicyBadge stays hidden when clean and renders highest-severity tier badge', () => {
		const { container, rerender } = render(<NodePolicyBadge violations={[]} theme={mockTheme} />);
		expect(container.firstChild).toBeNull();

		const onClick = vi.fn();
		rerender(
			<NodePolicyBadge
				violations={[
					makeViolation({ tier: 1, policyId: 'cue.guard.heartbeat-interval' }),
					makeViolation({ tier: 0, policyId: 'cue.floor.shell-arg-safety' }),
				]}
				theme={mockTheme}
				onClick={onClick}
			/>
		);

		const badge = screen.getByTestId('node-policy-badge-tier-0');
		expect(badge).toHaveTextContent('Floor 2');
		fireEvent.click(badge);
		expect(onClick).toHaveBeenCalledTimes(1);
	});

	it('PolicyDiagnosticChip summarizes tiers, expands rows, jumps to node, applies safe fix, and handles fail-closed errors', () => {
		const onSelectNode = vi.fn();
		const onApplySafeFix = vi.fn();
		const onReviewElevated = vi.fn();
		const onRetry = vi.fn();

		const violations = [
			makeViolation({ tier: 0 }),
			makeViolation({
				tier: 2,
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				nodeKey: 'node-trig',
			}),
		];

		const { rerender } = render(
			<LayerStackProvider>
				<PolicyDiagnosticChip
					theme={mockTheme}
					violations={violations}
					onSelectNode={onSelectNode}
					onApplySafeFix={onApplySafeFix}
					onReviewElevated={onReviewElevated}
				/>
			</LayerStackProvider>
		);

		// Collapsed, it is one chip: the counts, and no list over the canvas.
		const openPopover = () => fireEvent.click(screen.getByTestId('policy-diagnostic-chip'));
		expect(screen.getByTestId('policy-diagnostic-chip')).toHaveTextContent('1 Floor');
		expect(screen.getByTestId('policy-diagnostic-chip')).toHaveTextContent('1 Risk');
		expect(screen.queryByTestId('policy-diagnostic-list')).not.toBeInTheDocument();

		openPopover();
		expect(screen.getByTestId('policy-diagnostic-list')).toBeInTheDocument();

		// Review All hands off to the consent modal, so the popover gets out of the way.
		fireEvent.click(screen.getByTestId('policy-bar-review-all'));
		expect(onReviewElevated).toHaveBeenCalledTimes(1);
		expect(screen.queryByTestId('policy-diagnostic-popover')).not.toBeInTheDocument();

		// Each row hands back its OWN violation, not just a key two rows may share.
		openPopover();
		fireEvent.click(screen.getAllByRole('button', { name: 'Jump to Node' })[0]);
		expect(onSelectNode).toHaveBeenLastCalledWith(violations[0]);
		openPopover();
		fireEvent.click(screen.getAllByRole('button', { name: 'Jump to Node' })[1]);
		expect(onSelectNode).toHaveBeenLastCalledWith(violations[1]);

		openPopover();
		fireEvent.click(screen.getAllByRole('button', { name: 'Replace with "$CUE_FILE_PATH"' })[0]);
		expect(onApplySafeFix).toHaveBeenCalledWith(violations[0]);

		rerender(
			<LayerStackProvider>
				<PolicyDiagnosticChip
					theme={mockTheme}
					violations={[]}
					error="IPC unavailable"
					onRetry={onRetry}
				/>
			</LayerStackProvider>
		);
		expect(screen.getByTestId('policy-diagnostic-chip-error')).toHaveTextContent('IPC unavailable');
		fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		expect(onRetry).toHaveBeenCalledTimes(1);
	});

	it('PolicyDiagnosticChip hides safe-fix button when canApplySafeFix returns false (e.g. settings-only violation)', () => {
		const settingsViolation = makeViolation({
			policyId: 'cue.guard.max-concurrent',
			tier: 1,
			nodeKey: undefined,
			safeFix: {
				label: 'Set max_concurrent to 2',
				patch: { settings: { max_concurrent: 2 } },
			},
		});

		render(
			<LayerStackProvider>
				<PolicyDiagnosticChip
					theme={mockTheme}
					violations={[settingsViolation]}
					onApplySafeFix={vi.fn()}
					canApplySafeFix={() => false}
				/>
			</LayerStackProvider>
		);

		fireEvent.click(screen.getByTestId('policy-diagnostic-chip'));
		expect(screen.getByTestId('policy-diagnostic-list')).toHaveTextContent(
			settingsViolation.message
		);
		expect(
			screen.queryByRole('button', { name: 'Set max_concurrent to 2' })
		).not.toBeInTheDocument();
	});

	it('CommandConfigPanel surfaces Tier 0 CuePolicyFloorNotice on {{CUE_FILE_PATH}} with 1-click safeFix', () => {
		const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
		Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
		try {
			const onUpdateNode = vi.fn();
			const cmdNode: PipelineNode = {
				id: 'cmd-1',
				type: 'command',
				position: { x: 0, y: 0 },
				data: {
					name: 'lint-pr',
					mode: 'shell',
					shell: 'npm run lint -- {{CUE_FILE_PATH}}',
					owningSessionId: 's1',
					owningSessionName: 'Repo Agent',
				},
			};

			render(
				<CommandConfigPanel
					node={cmdNode}
					theme={mockTheme}
					sessions={[{ id: 's1', name: 'Repo Agent', toolType: 'claude-code' }]}
					onUpdateNode={onUpdateNode}
				/>
			);

			expect(screen.getByTestId('command-shell-floor-notice')).toHaveTextContent('HARD FLOOR');
			fireEvent.click(screen.getByTestId('cue-policy-floor-safe-fix'));
			expect(onUpdateNode).toHaveBeenCalledWith('cmd-1', {
				shell: 'npm run lint -- "$CUE_FILE_PATH"',
			});
		} finally {
			if (originalPlatformDescriptor) {
				Object.defineProperty(process, 'platform', originalPlatformDescriptor);
			}
		}
	});

	it('TriggerConfig warns on Infinite max_notifications and lets user reset to safe cap', async () => {
		const onUpdateNode = vi.fn();
		const triggerNode: PipelineNode = {
			id: 'trig-1',
			type: 'trigger',
			position: { x: 0, y: 0 },
			data: {
				eventType: 'github.pull_request',
				label: 'GitHub PR',
				config: {
					repo: 'acme/repo',
					retrigger_on_comments: true,
					max_notifications: 0,
				},
			},
		};

		render(<TriggerConfig node={triggerNode} theme={mockTheme} onUpdateNode={onUpdateNode} />);

		expect(screen.getByTestId('infinite-retrigger-warning')).toHaveTextContent(/HIGH RISK/i);
		fireEvent.click(screen.getByTestId('infinite-retrigger-safe-cap-btn'));
		expect(screen.queryByTestId('infinite-retrigger-warning')).not.toBeInTheDocument();
		await waitFor(() =>
			expect(onUpdateNode).toHaveBeenCalledWith(
				'trig-1',
				expect.objectContaining({
					config: expect.objectContaining({ max_notifications: 10 }),
				})
			)
		);
	});

	it('AgentConfigPanel renders permission_mode selector and Tier 3 warning when full access meets external trigger', () => {
		const onUpdateNode = vi.fn();
		const agentNode: PipelineNode = {
			id: 'agent-1',
			type: 'agent',
			position: { x: 200, y: 0 },
			data: {
				sessionId: 's1',
				sessionName: 'Repo Agent',
				toolType: 'claude-code',
				permissionMode: 'full',
			},
		};
		const pipeline: CuePipeline = {
			id: 'p1',
			name: 'PR Triage',
			color: '#06b6d4',
			nodes: [
				{
					id: 'trig-1',
					type: 'trigger',
					position: { x: 0, y: 0 },
					data: { eventType: 'github.pull_request', label: 'PR', config: {} },
				},
				agentNode,
			],
			edges: [{ id: 'e1', source: 'trig-1', target: 'agent-1', mode: 'pass' }],
		};

		render(
			<AgentConfigPanel
				node={agentNode}
				theme={mockTheme}
				pipelines={[pipeline]}
				onUpdateNode={onUpdateNode}
			/>
		);

		expect(screen.getByTestId('agent-permission-full-warning')).toHaveTextContent(
			/CRITICAL \(Tier 3\)/i
		);
		fireEvent.click(screen.getByRole('button', { name: 'Use Standard' }));
		expect(onUpdateNode).toHaveBeenCalledWith('agent-1', { permissionMode: 'standard' });
	});
});
