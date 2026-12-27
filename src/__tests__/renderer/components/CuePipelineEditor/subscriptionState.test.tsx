/**
 * The pipeline editor keeps a paused subscription and an Auto Run action
 * through a save, and must also show them: a paused step looked live, and an
 * Auto Run step looked like a prompt with no text.
 */
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { EdgeProps } from 'reactflow';
import { describe, expect, it, vi } from 'vitest';
import type { CueSubscription } from '../../../../shared/cue';
import {
	PipelineEdge,
	type PipelineEdgeData,
} from '../../../../renderer/components/CuePipelineEditor/edges/PipelineEdge';
import { EdgeConfigPanel } from '../../../../renderer/components/CuePipelineEditor/panels/EdgeConfigPanel';
import { convertToReactFlowEdges } from '../../../../renderer/components/CuePipelineEditor/utils/pipelineGraph';
import { graphSessionsToPipelines } from '../../../../renderer/components/CuePipelineEditor/utils/yamlToPipeline';
import { mockTheme } from '../../../helpers/mockTheme';

vi.mock('reactflow', async (importOriginal) => ({
	...(await importOriginal<typeof import('reactflow')>()),
	BaseEdge: () => null,
	// The real one portals into a mounted React Flow canvas.
	EdgeLabelRenderer: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const SESSION = { id: 'id-a', name: 'Alpha', toolType: 'claude-code' };

/** Load one subscription in the editor and draw its connection and its panel. */
function show(fields: Partial<CueSubscription>) {
	const sub = {
		name: 'Nightly',
		event: 'time.scheduled',
		schedule_times: ['02:00'],
		agent_id: SESSION.id,
		pipeline_name: 'Nightly',
		prompt: '',
		...fields,
	} as CueSubscription;
	const pipelines = graphSessionsToPipelines(
		[
			{
				sessionId: SESSION.id,
				sessionName: SESSION.name,
				toolType: SESSION.toolType,
				subscriptions: [sub],
			},
		],
		[SESSION]
	);
	const [edge] = convertToReactFlowEdges(pipelines, null, null, mockTheme);
	const noop = () => {};
	render(
		<>
			<div data-testid="canvas">
				<PipelineEdge {...(edge as unknown as EdgeProps<PipelineEdgeData>)} />
			</div>
			<div data-testid="panel">
				<EdgeConfigPanel
					selectedEdge={pipelines[0].edges[0]}
					theme={mockTheme}
					sourceNode={null}
					targetNode={null}
					pipelineColor="#9146FF"
					onUpdateEdge={noop}
					onDeleteEdge={noop}
				/>
			</div>
		</>
	);
	return ['canvas', 'panel'].map((id) =>
		[...screen.getByTestId(id).querySelectorAll('[data-testid^="cue-edge-"]')].map(
			(el) => `${el.textContent}${el.getAttribute('title') ? `|${el.getAttribute('title')}` : ''}`
		)
	);
}

describe('subscription state in the pipeline editor', () => {
	it('marks a paused subscription on the canvas and in its panel', () => {
		const paused = 'Paused|This subscription is paused (enabled: false). It does not run.';
		expect(show({ prompt: 'Say hi', enabled: false })).toEqual([[paused], [paused]]);
	});

	it('marks an Auto Run action and names its documents', () => {
		const autoRun = 'Auto Run|Starts an Auto Run: plan.md, ship.md';
		expect(
			show({ action: 'autorun', auto_run: { documents: ['/docs/plan.md', '/docs/ship.md'] } })
		).toEqual([[autoRun], [autoRun]]);
	});

	it('adds nothing to a live prompt', () => {
		expect(show({ prompt: 'Say hi' })).toEqual([[], []]);
	});
});
