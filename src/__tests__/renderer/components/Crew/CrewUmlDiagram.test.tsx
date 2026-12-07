/**
 * @vitest-environment jsdom
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { CrewUmlDiagram } from '../../../../renderer/components/Crew/CrewUmlDiagram';
import { sanitizeBoardDisplayText } from '../../../../renderer/components/Crew/crewTheme';
import { buildSampleCrewGraph } from '../../../../renderer/stores/crewStore';
import type { CrewGraphEdge, CrewGraphModel, CrewGraphNode } from '../../../../shared/crew/types';

function buildLargeGraph(nodeCount: number, edgeCount: number): CrewGraphModel {
	const nodes: CrewGraphNode[] = Array.from({ length: nodeCount }, (_, idx) => ({
		id: `node-${idx}`,
		personaId: `persona-${idx}`,
		displayName: `Worker ${idx}`,
		role: `Slice ${idx}`,
		kind: idx === 0 ? 'coordinator' : idx % 5 === 0 ? 'verifier' : 'worker',
		status: idx === 1 ? 'working' : idx === 2 ? 'changes_requested' : 'verified',
		progressPct: idx === 1 ? 60 : 100,
		ownedPaths: [`src/slice-${idx}.ts`],
		checksHandles: [],
		waveNumber: Math.floor(idx / 6) + 1,
		layer: idx === 0 ? 0 : idx % 5 === 0 ? 3 : 2,
		laneIndex: idx,
		tokensTotal: 1200 * (idx + 1),
		costUsd: 0.02 * (idx + 1),
		vvProduced: idx,
		reviewRounds: idx === 2 ? 2 : 1,
		maxReviewRounds: 3,
		lastActivityAtMs: Date.now() - idx * 1000,
		clusterId: null,
	}));

	const edges: CrewGraphEdge[] = Array.from({ length: edgeCount }, (_, idx) => ({
		id: `edge-${idx}`,
		fromNodeId: `node-${idx % Math.max(1, nodeCount - 1)}`,
		toNodeId: `node-${(idx + 1) % nodeCount}`,
		kind: idx % 7 === 0 ? 'review_reject' : 'handoff',
		label: `[WIRE-${idx}]`,
		active: idx === 0,
		postNumber: idx + 1,
		timestampMs: Date.now() - idx * 500,
	}));

	return {
		taskId: 'large-task',
		revision: 3,
		generatedAtMs: Date.now(),
		overallProgressPct: 75,
		activePhaseLabel: 'Parallel Build',
		atStep: null,
		totalSteps: 4,
		boardAuditGates: {
			disjointOwnership: 'pass',
			verified1to4: 'pass',
			idempotentBoard: 'pass',
		},
		segments: [],
		nodes,
		edges,
		sequenceSteps: [
			{
				stepIndex: 0,
				postNumber: 1,
				fromNodeId: 'node-0',
				toNodeId: 'node-1',
				kind: 'brief',
				wireTag: '[RAINMAKER-TASK]',
				summary: 'Assigned initial slice',
				verdict: 'pass',
				timestampMs: Date.now() - 4000,
				latencyMs: 1200,
			},
			{
				stepIndex: 1,
				postNumber: 2,
				fromNodeId: 'node-1',
				toNodeId: 'node-2',
				kind: 'handoff',
				wireTag: '[PROPELLERHEAD-SPEC]',
				summary: 'Spec locked',
				verdict: 'pass',
				timestampMs: Date.now() - 3000,
				latencyMs: 900,
			},
			{
				stepIndex: 2,
				postNumber: 3,
				fromNodeId: 'node-2',
				toNodeId: 'node-1',
				kind: 'review_reject',
				wireTag: '[EDGELORD-REPORT]',
				summary: 'Round 1 rejection',
				verdict: 'reject',
				timestampMs: Date.now() - 2000,
				latencyMs: 650,
			},
			{
				stepIndex: 3,
				postNumber: 4,
				fromNodeId: 'node-1',
				toNodeId: 'node-2',
				kind: 'review_pass',
				wireTag: '[NECKBEARD-DONE]',
				summary: 'Round 2 verified',
				verdict: 'pass',
				timestampMs: Date.now() - 1000,
				latencyMs: 500,
			},
		],
		overflowClusters: [],
		truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
		boardParseWarning: null,
	};
}

describe('CrewUmlDiagram', () => {
	it('enforces zero hardcoded hex colors and zero dangerouslySetInnerHTML across Crew components', () => {
		const crewDir = path.resolve(process.cwd(), 'src/renderer/components/Crew');
		const files = fs
			.readdirSync(crewDir)
			.filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'));

		expect(files.length).toBeGreaterThanOrEqual(4);
		const hexRe = /#[0-9a-fA-F]{3,8}\b/g;

		for (const file of files) {
			const source = fs.readFileSync(path.join(crewDir, file), 'utf8');
			expect(source.match(hexRe), `Hardcoded hex color found in ${file}`).toBeNull();
			expect(source, `dangerouslySetInnerHTML found in ${file}`).not.toContain(
				'dangerouslySetInnerHTML'
			);
			expect(source, `.innerHTML found in ${file}`).not.toContain('.innerHTML');
		}
	});

	it('renders declarative 5-layer React SVG and toggles between Sequence and Activity views', () => {
		const onViewChange = vi.fn();
		const graph = buildSampleCrewGraph(null);

		const { container, rerender } = render(
			<CrewUmlDiagram
				theme={mockTheme}
				colorBlindMode={false}
				graph={graph}
				view="sequence"
				onViewChange={onViewChange}
				selectedNodeId={null}
				onSelectNode={vi.fn()}
				atStep={null}
				onAtStepChange={vi.fn()}
			/>
		);

		const svg = container.querySelector('svg[data-hipster-diagram="1"]');
		expect(svg).not.toBeNull();
		expect(svg?.getAttribute('data-diagram-view')).toBe('sequence');

		for (const layer of ['background', 'zones', 'arrows', 'arrow-label-masks', 'nodes']) {
			expect(svg?.querySelector(`g[data-layer="${layer}"]`)).not.toBeNull();
		}

		fireEvent.click(screen.getByTestId('crew-uml-view-toggle-activity'));
		expect(onViewChange).toHaveBeenCalledWith('activity');

		rerender(
			<CrewUmlDiagram
				theme={mockTheme}
				colorBlindMode={true}
				graph={graph}
				view="activity"
				onViewChange={onViewChange}
				selectedNodeId="neckbeard"
				onSelectNode={vi.fn()}
				atStep={null}
				onAtStepChange={vi.fn()}
			/>
		);

		expect(
			container.querySelector('svg[data-hipster-diagram="1"]')?.getAttribute('data-diagram-view')
		).toBe('activity');
	});

	it('auto-clusters above 9 nodes in overview and enforces 32-node / 64-edge hard cap in expanded mode', () => {
		const largeGraph = buildLargeGraph(40, 80);

		const { container } = render(
			<CrewUmlDiagram
				theme={mockTheme}
				colorBlindMode={false}
				graph={largeGraph}
				view="activity"
				onViewChange={vi.fn()}
				selectedNodeId={null}
				onSelectNode={vi.fn()}
				atStep={null}
				onAtStepChange={vi.fn()}
			/>
		);

		// Overview auto-clusters at <= 9 nodes
		const overviewNodes = container.querySelectorAll('[data-testid^="crew-uml-node-"]');
		expect(overviewNodes.length).toBe(9);
		expect(screen.getByTestId('crew-uml-overflow-pill').textContent).toContain('+31 omitted');

		// Expanding enforces the 32-node / 64-edge hard cap
		fireEvent.click(screen.getByTestId('crew-uml-cluster-toggle'));
		const expandedNodes = container.querySelectorAll('[data-testid^="crew-uml-node-"]');
		const expandedEdges = container.querySelectorAll('g[data-layer="arrows"] > g');
		expect(expandedNodes.length).toBe(32);
		expect(expandedEdges.length).toBeLessThanOrEqual(64);
		expect(screen.getByTestId('crew-uml-overflow-pill').textContent).toContain('+8 omitted');
	});

	it('supports interactive Time-Travel Replay Scrubber and Live button', () => {
		const onAtStepChange = vi.fn();
		const graph = buildSampleCrewGraph(2);

		render(
			<CrewUmlDiagram
				theme={mockTheme}
				colorBlindMode={false}
				graph={graph}
				view="sequence"
				onViewChange={vi.fn()}
				selectedNodeId={null}
				onSelectNode={vi.fn()}
				atStep={2}
				onAtStepChange={onAtStepChange}
			/>
		);

		expect(screen.getByTestId('crew-uml-replay-label').textContent).toBe('Step 3/6');
		fireEvent.click(screen.getByTestId('crew-uml-replay-prev'));
		expect(onAtStepChange).toHaveBeenCalledWith(1);

		fireEvent.change(screen.getByTestId('crew-uml-replay-slider'), { target: { value: '4' } });
		expect(onAtStepChange).toHaveBeenCalledWith(4);

		fireEvent.click(screen.getByTestId('crew-uml-replay-live'));
		expect(onAtStepChange).toHaveBeenCalledWith(null);
	});

	it('supports keyboard ArrowRight navigation and Enter selection on SVG nodes', () => {
		const onSelectNode = vi.fn();
		const onJumpToTab = vi.fn();
		const onOpenDossier = vi.fn();
		const graph = buildSampleCrewGraph(null);

		render(
			<CrewUmlDiagram
				theme={mockTheme}
				colorBlindMode={false}
				graph={graph}
				view="sequence"
				onViewChange={vi.fn()}
				selectedNodeId="coordinator"
				onSelectNode={onSelectNode}
				atStep={null}
				onAtStepChange={vi.fn()}
				onJumpToTab={onJumpToTab}
				onOpenDossier={onOpenDossier}
			/>
		);

		const canvas = screen.getByTestId('crew-uml-canvas-container');
		fireEvent.keyDown(canvas, { key: 'ArrowRight' });
		expect(onSelectNode).toHaveBeenCalledWith('rainmaker');

		const hipsterNode = screen.getByTestId('crew-uml-node-hipster');
		fireEvent.keyDown(hipsterNode, { key: 'Enter' });
		expect(onSelectNode).toHaveBeenCalledWith('hipster');

		fireEvent.click(screen.getByTestId('crew-uml-jump-tab-btn'));
		expect(onJumpToTab).toHaveBeenCalledTimes(1);

		fireEvent.click(screen.getByTestId('crew-uml-open-dossier-btn'));
		expect(onOpenDossier).toHaveBeenCalledWith('headhoncho');
	});

	it('renders all 5 UI states cleanly (loading, error, empty, partial, populated)', () => {
		const onStartSampleRun = vi.fn();
		const onRetry = vi.fn();
		const graph = buildSampleCrewGraph(null);

		// Loading
		const { rerender } = render(
			<CrewUmlDiagram
				theme={mockTheme}
				colorBlindMode={false}
				graph={null}
				view="sequence"
				onViewChange={vi.fn()}
				selectedNodeId={null}
				onSelectNode={vi.fn()}
				atStep={null}
				onAtStepChange={vi.fn()}
				loading={true}
			/>
		);
		expect(screen.getByTestId('crew-uml-loading')).toBeTruthy();

		// Error
		rerender(
			<CrewUmlDiagram
				theme={mockTheme}
				colorBlindMode={false}
				graph={null}
				view="sequence"
				onViewChange={vi.fn()}
				selectedNodeId={null}
				onSelectNode={vi.fn()}
				atStep={null}
				onAtStepChange={vi.fn()}
				error="Malformed board header at line 12"
				onRetry={onRetry}
			/>
		);
		expect(screen.getByTestId('crew-uml-error')).toBeTruthy();
		fireEvent.click(screen.getByTestId('crew-uml-retry-btn'));
		expect(onRetry).toHaveBeenCalledTimes(1);

		// Empty
		rerender(
			<CrewUmlDiagram
				theme={mockTheme}
				colorBlindMode={false}
				graph={null}
				view="sequence"
				onViewChange={vi.fn()}
				selectedNodeId={null}
				onSelectNode={vi.fn()}
				atStep={null}
				onAtStepChange={vi.fn()}
				onStartSampleRun={onStartSampleRun}
			/>
		);
		expect(screen.getByTestId('crew-uml-empty')).toBeTruthy();
		fireEvent.click(screen.getByTestId('crew-uml-sample-btn'));
		expect(onStartSampleRun).toHaveBeenCalledTimes(1);

		// Partial (board-only mode)
		rerender(
			<CrewUmlDiagram
				theme={mockTheme}
				colorBlindMode={false}
				graph={graph}
				view="sequence"
				onViewChange={vi.fn()}
				selectedNodeId={null}
				onSelectNode={vi.fn()}
				atStep={null}
				onAtStepChange={vi.fn()}
				partialNotice="Board-only mode without ledger.db"
			/>
		);
		expect(screen.getByTestId('crew-uml-partial-banner').textContent).toContain('Board-only mode');
		expect(screen.getByTestId('crew-uml-diagram')).toBeTruthy();
	});

	it('strips raw HTML, bidi characters, and external Markdown images in board display text', () => {
		const hostile =
			'Hello \u202Eworld <script>alert(1)</script> ![tracker](https://evil.example/p.png) <b>ok</b>';
		const safe = sanitizeBoardDisplayText(hostile);
		expect(safe).not.toContain('\u202E');
		expect(safe).not.toContain('<script>');
		expect(safe).not.toContain('https://evil.example/p.png');
		expect(safe).toContain('[image omitted: tracker]');
	});
});
