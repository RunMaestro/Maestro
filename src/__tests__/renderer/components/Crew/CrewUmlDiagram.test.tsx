/**
 * @vitest-environment jsdom
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { CrewUmlDiagram } from '../../../../renderer/components/Crew/CrewUmlDiagram';
import {
	computeCrewDiagramLayout,
	DAG_CORRIDOR_W,
} from '../../../../renderer/components/Crew/crewDagLayout';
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
		lastActivityAtMs: 1_750_000_000_000 - idx * 1000,
		clusterId: null,
	}));

	const edges: CrewGraphEdge[] = Array.from({ length: edgeCount }, (_, idx) => {
		const fromIdx = idx % nodeCount;
		const hop = (Math.floor(idx / nodeCount) % Math.max(1, nodeCount - 1)) + 1;
		const toIdx = (fromIdx + hop) % nodeCount;
		return {
			id: `edge-${idx}`,
			fromNodeId: `node-${fromIdx}`,
			toNodeId: `node-${toIdx}`,
			kind: idx % 7 === 0 ? 'review_reject' : 'handoff',
			label: `[WIRE-${idx}]`,
			active: idx === 0,
			postNumber: idx + 1,
			timestampMs: 1_750_000_000_000 - idx * 500,
		};
	});

	return {
		taskId: 'large-task',
		revision: 3,
		generatedAtMs: 1_750_000_000_000,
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
				stepIndex: 1,
				postNumber: 1,
				fromNodeId: 'node-0',
				toNodeId: 'node-1',
				kind: 'brief',
				wireTag: '[RAINMAKER-TASK]',
				summary: 'Assigned initial slice',
				verdict: 'pass',
				timestampMs: 1_750_000_000_000 - 4000,
				latencyMs: 1200,
			},
			{
				stepIndex: 2,
				postNumber: 2,
				fromNodeId: 'node-1',
				toNodeId: 'node-2',
				kind: 'handoff',
				wireTag: '[PROPELLERHEAD-SPEC]',
				summary: 'Spec locked',
				verdict: 'pass',
				timestampMs: 1_750_000_000_000 - 3000,
				latencyMs: 900,
			},
			{
				stepIndex: 3,
				postNumber: 3,
				fromNodeId: 'node-2',
				toNodeId: 'node-1',
				kind: 'review_reject',
				wireTag: '[EDGELORD-REPORT]',
				summary: 'Round 1 rejection',
				verdict: 'reject',
				timestampMs: 1_750_000_000_000 - 2000,
				latencyMs: 650,
			},
			{
				stepIndex: 4,
				postNumber: 4,
				fromNodeId: 'node-1',
				toNodeId: 'node-2',
				kind: 'review_pass',
				wireTag: '[NECKBEARD-DONE]',
				summary: 'Round 2 verified',
				verdict: 'pass',
				timestampMs: 1_750_000_000_000 - 1000,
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
		const largeGraph = buildLargeGraph(40, 120);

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
		expect(expandedEdges.length).toBe(64);
		expect(screen.getByTestId('crew-uml-overflow-pill').textContent).toContain('+8 omitted');
	});

	it('supports interactive Time-Travel Replay Scrubber and Live button', () => {
		const onAtStepChange = vi.fn();
		const graph = buildSampleCrewGraph(2);
		expect(graph.atStep).toBe(2);
		expect(graph.sequenceSteps).toHaveLength(2);
		expect(graph.sequenceSteps[0].stepIndex).toBe(1);

		const { rerender } = render(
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

		expect(screen.getByTestId('crew-uml-replay-label').textContent).toBe('Step 2/14');
		fireEvent.click(screen.getByTestId('crew-uml-replay-prev'));
		expect(onAtStepChange).toHaveBeenCalledWith(1);

		fireEvent.change(screen.getByTestId('crew-uml-replay-slider'), { target: { value: '4' } });
		expect(onAtStepChange).toHaveBeenCalledWith(4);

		fireEvent.click(screen.getByTestId('crew-uml-replay-live'));
		expect(onAtStepChange).toHaveBeenCalledWith(null);

		// Step 1 is non-empty and disables Previous Step cleanly (never scrubbing to 0)
		const step1Graph = buildSampleCrewGraph(1);
		expect(step1Graph.sequenceSteps).toHaveLength(1);
		rerender(
			<CrewUmlDiagram
				theme={mockTheme}
				colorBlindMode={false}
				graph={step1Graph}
				view="sequence"
				onViewChange={vi.fn()}
				selectedNodeId={null}
				onSelectNode={vi.fn()}
				atStep={1}
				onAtStepChange={onAtStepChange}
			/>
		);
		expect(screen.getByTestId('crew-uml-replay-label').textContent).toBe('Step 1/14');
		expect((screen.getByTestId('crew-uml-replay-prev') as HTMLButtonElement).disabled).toBe(true);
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

	it('enforces Hipster DAG geometric hygiene: zero node overlap, zero label-on-node or label-on-label collisions, dedicated corridors, and Fit/100% toggle', () => {
		const sampleGraph = buildSampleCrewGraph(null);
		// Add a skip-layer edge and a backward critic-loop edge to stress bypass routing
		const stressedGraph: CrewGraphModel = {
			...sampleGraph,
			edges: [
				...sampleGraph.edges,
				{
					id: 'edge-skip-0-to-2',
					fromNodeId: sampleGraph.nodes[0].id,
					toNodeId: sampleGraph.nodes[sampleGraph.nodes.length - 1].id,
					kind: 'depends_on',
					label: '[SKIP-GATE]',
					active: false,
					postNumber: 90,
					timestampMs: 1_750_000_000_000,
				},
				{
					id: 'edge-backward-critic',
					fromNodeId: sampleGraph.nodes[sampleGraph.nodes.length - 1].id,
					toNodeId: sampleGraph.nodes[0].id,
					kind: 'review_reject',
					label: '[EDGELORD-REJECT]',
					active: true,
					postNumber: 91,
					timestampMs: 1_750_000_000_000,
				},
			],
		};

		const layout = computeCrewDiagramLayout({
			view: 'activity',
			graph: stressedGraph,
			visibleNodes: stressedGraph.nodes,
			visibleEdges: stressedGraph.edges,
			focalNodeIds: new Set([stressedGraph.nodes[0].id]),
			theme: mockTheme,
			colorBlindMode: false,
		});

		const overlaps = (
			a: { x: number; y: number; width: number; height: number },
			b: { x: number; y: number; width: number; height: number },
			pad = 0
		) =>
			!(
				a.x + a.width + pad <= b.x ||
				b.x + b.width + pad <= a.x ||
				a.y + a.height + pad <= b.y ||
				b.y + b.height + pad <= a.y
			);

		// 1. Dedicated inter-column corridor width >= 140px between adjacent swimlane zones
		for (let i = 0; i < layout.zones.length - 1; i += 1) {
			const gap = layout.zones[i + 1].x - (layout.zones[i].x + layout.zones[i].width);
			expect(gap).toBe(DAG_CORRIDOR_W);
			expect(gap).toBeGreaterThanOrEqual(140);
		}

		// 2. Zero node-to-node overlaps and every node strictly inside viewBox
		for (let i = 0; i < layout.positionedNodes.length; i += 1) {
			const a = layout.positionedNodes[i];
			expect(a.x).toBeGreaterThanOrEqual(0);
			expect(a.y).toBeGreaterThanOrEqual(0);
			expect(a.x + a.width).toBeLessThanOrEqual(layout.width);
			expect(a.y + a.height).toBeLessThanOrEqual(layout.legendY);
			for (let j = i + 1; j < layout.positionedNodes.length; j += 1) {
				expect(overlaps(a, layout.positionedNodes[j], 4)).toBe(false);
			}
		}

		// 3. Zero visible edge label overlaps with ANY node (>= 8px clearance) or ANY other label
		const visibleLabelBoxes = layout.positionedEdges
			.filter((e) => e.showLabel)
			.map((e) => ({
				id: e.id,
				x: e.labelX - e.labelWidth / 2,
				y: e.labelY - e.labelHeight / 2,
				width: e.labelWidth,
				height: e.labelHeight,
			}));
		expect(visibleLabelBoxes.length).toBeGreaterThan(0);

		for (let i = 0; i < visibleLabelBoxes.length; i += 1) {
			const lb = visibleLabelBoxes[i];
			expect(lb.x).toBeGreaterThanOrEqual(0);
			expect(lb.x + lb.width).toBeLessThanOrEqual(layout.width);
			for (const node of layout.positionedNodes) {
				expect(overlaps(lb, node, 8), `Label ${lb.id} overlapped node ${node.node.id}`).toBe(false);
			}
			for (let j = i + 1; j < visibleLabelBoxes.length; j += 1) {
				expect(
					overlaps(lb, visibleLabelBoxes[j], 2),
					`Label ${lb.id} overlapped label ${visibleLabelBoxes[j].id}`
				).toBe(false);
			}
		}

		// 4. Toolbar Fit / 100% scale toggle updates SVG sizing cleanly
		const { container } = render(
			<CrewUmlDiagram
				theme={mockTheme}
				colorBlindMode={false}
				graph={stressedGraph}
				view="activity"
				onViewChange={vi.fn()}
				selectedNodeId={null}
				onSelectNode={vi.fn()}
				atStep={null}
				onAtStepChange={vi.fn()}
			/>
		);
		const fitBtn = screen.getByTestId('crew-uml-fit-toggle');
		const diagramSvg = container.querySelector('svg[data-hipster-diagram="1"]');
		expect(fitBtn.textContent).toBe('100%');
		expect(diagramSvg?.getAttribute('width')).toBe(String(layout.width));

		fireEvent.click(fitBtn);
		expect(fitBtn.textContent).toBe('Fit');
		expect(diagramSvg?.getAttribute('width')).toBe('100%');
	});

	it('renders sequence steps addressed to Board (all/Board) on a Board lifeline while filtering omitted actors and counting drawn connectors', () => {
		const baseGraph = buildLargeGraph(2, 1);
		const graphWithBoardSteps: CrewGraphModel = {
			...baseGraph,
			sequenceSteps: [
				{
					stepIndex: 1,
					postNumber: null,
					fromNodeId: 'node-0',
					toNodeId: 'all',
					kind: 'tool_event',
					wireTag: '[NECKBEARD-LIVE]',
					summary: 'Broadcast tool event to board',
					verdict: 'info',
					timestampMs: 1_750_000_000_000 - 3000,
					latencyMs: null,
				},
				{
					stepIndex: 2,
					postNumber: 2,
					fromNodeId: 'node-1',
					toNodeId: 'Board',
					kind: 'sync',
					wireTag: '[BOARD-UPDATE]',
					summary: 'Status post to Board',
					verdict: 'pass',
					timestampMs: 1_750_000_000_000 - 2000,
					latencyMs: 120,
				},
				{
					stepIndex: 3,
					postNumber: 3,
					fromNodeId: 'omitted-actor',
					toNodeId: 'node-1',
					kind: 'handoff',
					wireTag: '[OMITTED]',
					summary: 'From genuinely omitted actor',
					verdict: 'info',
					timestampMs: 1_750_000_000_000 - 1000,
					latencyMs: 90,
				},
			],
		};

		const layout = computeCrewDiagramLayout({
			view: 'sequence',
			graph: graphWithBoardSteps,
			visibleNodes: graphWithBoardSteps.nodes,
			visibleEdges: graphWithBoardSteps.edges,
			focalNodeIds: new Set(['node-1']),
			theme: mockTheme,
			colorBlindMode: false,
		});

		const boardNode = layout.positionedNodes.find((pn) => pn.node.id === 'all');
		expect(boardNode).toBeDefined();
		expect(boardNode?.node.displayName).toBe('Board');
		expect(layout.positionedEdges).toHaveLength(2);
		expect(layout.positionedEdges.map((e) => e.id)).toEqual(['seq-1', 'seq-2']);
		expect(layout.positionedEdges.every((e) => e.toNodeId === 'all')).toBe(true);
		expect(layout.zones[0].countLabel).toBe('2 handoffs');

		const { container } = render(
			<CrewUmlDiagram
				theme={mockTheme}
				colorBlindMode={false}
				graph={graphWithBoardSteps}
				view="sequence"
				onViewChange={vi.fn()}
				selectedNodeId={null}
				onSelectNode={vi.fn()}
				atStep={null}
				onAtStepChange={vi.fn()}
			/>
		);

		expect(container.querySelector('[data-testid="crew-uml-node-all"]')).not.toBeNull();
		expect(container.querySelectorAll('g[data-layer="arrows"] > g')).toHaveLength(2);
	});

	it('windows long sequences (>64 handoffs) to retain the most recent 64 drawable steps so advancing from step 64 to 65 updates the diagram', () => {
		const baseGraph = buildLargeGraph(2, 1);
		const makeSteps = (count: number) =>
			Array.from({ length: count }, (_, idx) => ({
				stepIndex: idx + 1,
				postNumber: idx + 1,
				fromNodeId: idx % 2 === 0 ? 'node-0' : 'node-1',
				toNodeId: idx % 2 === 0 ? 'node-1' : 'node-0',
				kind: 'handoff' as const,
				wireTag: `[STEP-${idx + 1}]`,
				summary: `Handoff #${idx + 1}`,
				verdict: 'info' as const,
				timestampMs: 1_750_000_000_000 + idx * 1000,
				latencyMs: 50,
			}));

		const all65 = makeSteps(65);

		const layoutAt64 = computeCrewDiagramLayout({
			view: 'sequence',
			graph: { ...baseGraph, atStep: 64, totalSteps: 65, sequenceSteps: all65.slice(0, 64) },
			visibleNodes: baseGraph.nodes,
			visibleEdges: baseGraph.edges,
			focalNodeIds: new Set(['node-0']),
			theme: mockTheme,
			colorBlindMode: false,
		});
		expect(layoutAt64.positionedEdges).toHaveLength(64);
		expect(layoutAt64.positionedEdges[0].id).toBe('seq-1');
		expect(layoutAt64.positionedEdges[63].id).toBe('seq-64');

		const layoutAt65 = computeCrewDiagramLayout({
			view: 'sequence',
			graph: { ...baseGraph, atStep: 65, totalSteps: 65, sequenceSteps: all65 },
			visibleNodes: baseGraph.nodes,
			visibleEdges: baseGraph.edges,
			focalNodeIds: new Set(['node-0']),
			theme: mockTheme,
			colorBlindMode: false,
		});
		expect(layoutAt65.positionedEdges).toHaveLength(64);
		expect(layoutAt65.positionedEdges[0].id).toBe('seq-2');
		expect(layoutAt65.positionedEdges[63].id).toBe('seq-65');
		expect(layoutAt65.positionedEdges[63].label).toContain('[STEP-65]');
	});
});
