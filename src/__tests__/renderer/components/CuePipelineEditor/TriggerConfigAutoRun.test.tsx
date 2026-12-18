/**
 * The "Source agent" box of an `autorun.completed` trigger: what it shows for a
 * source YAML gave only by id, and how it follows the node's config when that
 * changes underneath it (Discard) without fighting the user's typing.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { TriggerConfig } from '../../../../renderer/components/CuePipelineEditor/panels/triggers/TriggerConfig';
import type {
	CuePipelineSessionInfo,
	PipelineNode,
	TriggerNodeData,
} from '../../../../shared/cue-pipeline-types';
import { mockTheme } from '../../../helpers/mockTheme';

const SESSIONS: CuePipelineSessionInfo[] = [
	{ id: 'worker-id', name: 'Worker', toolType: 'claude-code' },
	{ id: 'other-id', name: 'Other', toolType: 'claude-code' },
];

function trigger(config: TriggerNodeData['config']): PipelineNode {
	return {
		id: 'trig-1',
		type: 'trigger',
		position: { x: 0, y: 0 },
		data: { eventType: 'autorun.completed', label: 'Auto Run Done', config },
	};
}

const sourceBox = () => screen.getByPlaceholderText('Agent name') as HTMLInputElement;

describe('TriggerConfig: autorun.completed source', () => {
	it('names the agents of a source given only by id, and shows an unknown id as it is', () => {
		render(
			<TriggerConfig
				node={trigger({ source_session_ids: ['worker-id', 'gone-id'] })}
				theme={mockTheme}
				sessions={SESSIONS}
				onUpdateNode={vi.fn()}
			/>
		);

		expect(sourceBox().value).toBe('Worker, gone-id');
	});

	it('prefers the names when the source carries both names and ids', () => {
		render(
			<TriggerConfig
				node={trigger({ source_session: 'Renamed', source_session_ids: ['worker-id'] })}
				theme={mockTheme}
				sessions={SESSIONS}
				onUpdateNode={vi.fn()}
			/>
		);

		expect(sourceBox().value).toBe('Renamed');
	});

	it('returns to the saved source when Discard restores the config under the same node', async () => {
		const onUpdateNode = vi.fn();
		const { rerender } = render(
			<TriggerConfig
				node={trigger({ source_session: 'Worker' })}
				theme={mockTheme}
				sessions={SESSIONS}
				onUpdateNode={onUpdateNode}
			/>
		);

		fireEvent.change(sourceBox(), { target: { value: 'Other' } });
		await waitFor(() =>
			expect(onUpdateNode).toHaveBeenCalledWith('trig-1', {
				config: { source_session: 'Other' },
			})
		);
		// The edit lands on the node...
		rerender(
			<TriggerConfig
				node={trigger({ source_session: 'Other' })}
				theme={mockTheme}
				sessions={SESSIONS}
				onUpdateNode={onUpdateNode}
			/>
		);
		expect(sourceBox().value).toBe('Other');

		// ...and Discard puts the saved config back, with the panel still open.
		rerender(
			<TriggerConfig
				node={trigger({ source_session: 'Worker' })}
				theme={mockTheme}
				sessions={SESSIONS}
				onUpdateNode={onUpdateNode}
			/>
		);
		expect(sourceBox().value).toBe('Worker');
	});

	it('keeps a comma the user is still typing when their own edit comes back from the node', async () => {
		const onUpdateNode = vi.fn();
		const { rerender } = render(
			<TriggerConfig
				node={trigger({ source_session: 'Other' })}
				theme={mockTheme}
				sessions={SESSIONS}
				onUpdateNode={onUpdateNode}
			/>
		);

		fireEvent.change(sourceBox(), { target: { value: 'Worker, ' } });
		await waitFor(() =>
			expect(onUpdateNode).toHaveBeenCalledWith('trig-1', {
				config: { source_session: 'Worker' },
			})
		);
		rerender(
			<TriggerConfig
				node={trigger({ source_session: 'Worker' })}
				theme={mockTheme}
				sessions={SESSIONS}
				onUpdateNode={onUpdateNode}
			/>
		);

		expect(sourceBox().value).toBe('Worker, ');
	});
});
