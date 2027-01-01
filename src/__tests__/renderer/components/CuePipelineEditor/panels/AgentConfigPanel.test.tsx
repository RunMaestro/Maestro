import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { AgentConfigPanel } from '../../../../../renderer/components/CuePipelineEditor/panels/AgentConfigPanel';
import { THEMES } from '../../../../../renderer/constants/themes';
import type {
	AgentNodeData,
	IncomingTriggerEdgeInfo,
	PipelineNode,
} from '../../../../../shared/cue-pipeline-types';

const agentNode: PipelineNode = {
	id: 'agent-1',
	type: 'agent',
	position: { x: 0, y: 0 },
	data: {
		sessionId: 'sess-1',
		sessionName: 'Test Agent',
		toolType: 'claude-code',
		inputPrompt: 'Review the pull request.',
	} as AgentNodeData,
};

const triggerEdges = (count: number): IncomingTriggerEdgeInfo[] =>
	Array.from({ length: count }, (_, i) => ({
		edgeId: `edge-${i}`,
		triggerLabel: `Trigger ${i}`,
		configSummary: '',
		prompt: `Prompt ${i}`,
	}));

function renderPanel(triggerCount: number) {
	render(
		<AgentConfigPanel
			node={agentNode}
			theme={THEMES['dracula']}
			pipelines={[]}
			hasOutgoingEdge
			incomingTriggerEdges={triggerEdges(triggerCount)}
			onUpdateNode={vi.fn()}
			onUpdateEdgePrompt={vi.fn()}
		/>
	);
	const outputColumn = screen.getByText('Output Prompt').closest('label')!.parentElement!;
	return { outputColumn, row: outputColumn.parentElement! };
}

// jsdom has no layout engine, so these pin the styles that keep the settings
// under the prompts (Model, Effort) from being drawn over the prompt text.
describe('AgentConfigPanel prompt row', () => {
	it.each([1, 2])('never shrinks below its prompts with %i trigger(s)', (triggerCount) => {
		const { row, outputColumn } = renderPanel(triggerCount);

		expect(row.style.flexGrow).toBe('1');
		expect(row.style.flexShrink).toBe('0');
		expect(row.style.flexBasis).toBe('auto');
		// A zero minimum would let a column shrink under its own textarea when
		// the columns stack on a phone.
		expect(outputColumn.style.minHeight).toBe('');
	});

	it('keeps a long trigger list scrolling instead of growing the row', () => {
		const { row } = renderPanel(4);
		const triggerList = row.firstElementChild as HTMLElement;

		expect(triggerList.style.overflowY).toBe('auto');
		expect(triggerList.style.contain).toBe('size');
		expect(triggerList.style.minHeight).toBe('100px');
	});
});
