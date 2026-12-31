import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import {
	CueSafetyFindings,
	type CueSafetyFindingsProps,
} from '../../../../renderer/components/CueModal/safety/CueSafetyFindings';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import type { CueGraphSession } from '../../../../shared/cue/contracts';
import type { CuePipeline } from '../../../../shared/cue-pipeline-types';
import type { CuePolicyViolation } from '../../../../shared/cue/policy-contracts';
import { mockTheme } from '../../../helpers/mockTheme';

function makeViolation(overrides: Partial<CuePolicyViolation> = {}): CuePolicyViolation {
	return {
		policyId: 'cue.guard.poll-interval',
		tier: 1,
		outcome: 'warn',
		code: 'CUE_POLICY_BLOCKED',
		message: 'poll_minutes (2m) is below the 5m recommendation.',
		overridable: true,
		allowedScopes: ['subscription'],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		enterpriseLocked: false,
		nodeKey: 'triage',
		blastRadius: { summary: '', affectedAgents: [], affectedSubscriptions: ['triage'] },
		remediation: { summary: 'Raise poll_minutes to 5.' },
		...overrides,
	};
}

function graphSession(sessionId: string): CueGraphSession {
	return {
		sessionId,
		sessionName: `Agent ${sessionId}`,
		toolType: 'claude-code',
		subscriptions: [
			{
				name: 'triage',
				event: 'github.issue',
				enabled: true,
				prompt: 'go',
				agent_id: sessionId,
				pipeline_name: `Pipeline ${sessionId}`,
			},
		],
	};
}

function pipeline(sessionId: string): CuePipeline {
	return {
		id: `p-${sessionId}`,
		name: `Pipeline ${sessionId}`,
		color: '#06b6d4',
		nodes: [
			{
				id: `t-${sessionId}`,
				type: 'trigger',
				position: { x: 0, y: 0 },
				data: {
					eventType: 'github.issue',
					label: 'Issue',
					config: {},
					subscriptionName: 'triage',
				},
			},
		],
		edges: [],
	};
}

const evaluateConfig = vi.fn();

function renderFindings(overrides: Partial<CueSafetyFindingsProps> = {}) {
	const props: CueSafetyFindingsProps = {
		theme: mockTheme,
		graphSessions: [graphSession('a'), graphSession('b')],
		onRetryGraph: vi.fn(),
		agents: [
			{ id: 'a', projectRoot: '/a' },
			{ id: 'b', projectRoot: '/b' },
		],
		pipelines: [pipeline('a'), pipeline('b')],
		onViewInGraph: vi.fn(),
		onGranted: vi.fn(),
		...overrides,
	};
	render(
		<LayerStackProvider>
			<CueSafetyFindings {...props} />
		</LayerStackProvider>
	);
	return props;
}

describe('CueSafetyFindings', () => {
	beforeEach(() => {
		evaluateConfig.mockReset();
		window.maestro.cuePolicy = {
			...window.maestro.cuePolicy,
			evaluateConfig,
		};
	});

	it('checks each agent in its own project and lists the worst finding first', async () => {
		const critical = makeViolation({ tier: 3, message: 'Full access on an external trigger.' });
		evaluateConfig.mockImplementation(async ({ sessionId }: { sessionId: string }) => ({
			violations: [sessionId === 'a' ? makeViolation() : critical],
		}));
		renderFindings();

		const rows = await screen.findAllByTestId('cue-safety-finding');
		expect(evaluateConfig).toHaveBeenCalledWith(
			expect.objectContaining({ sessionId: 'a', projectRoot: '/a' })
		);
		expect(evaluateConfig).toHaveBeenCalledWith(
			expect.objectContaining({ sessionId: 'b', projectRoot: '/b' })
		);
		expect(rows[0]).toHaveTextContent(critical.message);
		expect(rows[1]).toHaveTextContent('Raise poll_minutes to 5.');
		// Only what needs consent has something to review.
		expect(screen.getAllByRole('button', { name: 'Review' })).toHaveLength(1);
	});

	it('opens the finding in its own agent pipeline when two projects share a subscription name', async () => {
		const violation = makeViolation();
		evaluateConfig.mockImplementation(async ({ sessionId }: { sessionId: string }) => ({
			violations: sessionId === 'b' ? [violation] : [],
		}));
		const { onViewInGraph } = renderFindings();

		fireEvent.click(await screen.findByRole('button', { name: 'Pipeline b' }));
		expect(onViewInGraph).toHaveBeenCalledWith('p-b', violation);
	});

	it('never shows a failed check, or a graph still loading, as a clean fleet', async () => {
		evaluateConfig.mockRejectedValueOnce(new Error('ledger locked'));
		evaluateConfig.mockResolvedValue({ violations: [] });
		renderFindings();

		expect(await screen.findByRole('alert')).toHaveTextContent('ledger locked');
		expect(screen.queryByTestId('cue-safety-findings-empty')).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		expect(await screen.findByTestId('cue-safety-findings-empty')).toBeInTheDocument();
	});

	it('waits for the graph before it checks', () => {
		renderFindings({ graphSessions: [], graphLoading: true });
		expect(evaluateConfig).not.toHaveBeenCalled();
		expect(screen.queryByTestId('cue-safety-findings-empty')).not.toBeInTheDocument();
	});
});
