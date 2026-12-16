/**
 * @vitest-environment jsdom
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CrewUmlDiagram } from '../../../../renderer/components/Crew/CrewUmlDiagram';
import { buildSampleCrewGraph } from '../../../../renderer/stores/crewDemoFixtures';
import { mockTheme } from '../../../helpers/mockTheme';

describe('CrewUmlDiagram keyboard navigation', () => {
	it('navigates nodes on ArrowRight when focus is on the diagram or an SVG child, and ignores text inputs', () => {
		const graph = buildSampleCrewGraph();
		const onSelectNode = vi.fn();

		render(
			<CrewUmlDiagram
				theme={mockTheme}
				colorBlindMode={false}
				graph={graph}
				view="activity"
				onViewChange={vi.fn()}
				selectedNodeId={graph.nodes[0].id}
				onSelectNode={onSelectNode}
				atStep={null}
				onAtStepChange={vi.fn()}
			/>
		);

		const container = screen.getByTestId('crew-uml-canvas-container');

		// Focus in a text input inside the container: arrow key must be ignored.
		const input = document.createElement('input');
		input.type = 'text';
		container.appendChild(input);
		input.focus();
		fireEvent.keyDown(input, { key: 'ArrowRight' });
		expect(onSelectNode).not.toHaveBeenCalled();

		// Focus on a non-input (the diagram container itself): ArrowRight selects next node.
		container.focus();
		fireEvent.keyDown(container, { key: 'ArrowRight' });
		expect(onSelectNode).toHaveBeenCalledTimes(1);

		// Target is a non-HTMLElement (SVGElement) inside the diagram: ArrowRight still navigates.
		const svg = container.querySelector('svg');
		expect(svg).not.toBeNull();
		fireEvent.keyDown(svg as SVGSVGElement, { key: 'ArrowRight' });
		expect(onSelectNode).toHaveBeenCalledTimes(2);
	});
});
