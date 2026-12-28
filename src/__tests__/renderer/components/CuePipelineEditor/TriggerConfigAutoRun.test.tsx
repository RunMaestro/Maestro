/**
 * The "Source agent" box of an `autorun.completed` trigger, in the panel: what
 * it shows, what an edit commits, and how it follows the node's config when
 * that changes underneath it (Discard) without fighting the user's typing. The
 * rules themselves are covered in autoRunSource.test.ts.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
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
	// An agent name may hold the character the box separates sources with.
	{ id: 'pair-id', name: 'Research, Docs', toolType: 'claude-code' },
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

function renderPanel(config: TriggerNodeData['config']) {
	const onUpdateNode = vi.fn();
	const panel = (next: TriggerNodeData['config']) => (
		<TriggerConfig
			node={trigger(next)}
			theme={mockTheme}
			sessions={SESSIONS}
			onUpdateNode={onUpdateNode}
		/>
	);
	const view = render(panel(config));
	return {
		onUpdateNode,
		/** The node's config changed underneath the open panel. */
		setConfig: (next: TriggerNodeData['config']) => view.rerender(panel(next)),
	};
}

/** Long enough for the panel's debounced commit to have fired, had there been one. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

afterEach(() => {
	vi.restoreAllMocks();
});

describe('TriggerConfig: autorun.completed source', () => {
	it('names the agents of a source given only by id, and shows an unknown id as it is', () => {
		renderPanel({ source_session_ids: ['worker-id', 'gone-id'] });

		expect(sourceBox().value).toBe('Worker, gone-id');
	});

	it('stores an edit as names and ids, so the trigger survives a rename', async () => {
		const { onUpdateNode } = renderPanel({ source_session: 'Worker' });

		fireEvent.change(sourceBox(), { target: { value: 'Worker, Other' } });

		await waitFor(() =>
			expect(onUpdateNode).toHaveBeenCalledWith('trig-1', {
				config: {
					source_session: ['Worker', 'Other'],
					source_session_ids: ['worker-id', 'other-id'],
				},
			})
		);
	});

	it('drops the id of an agent the user removes, and both fields when the box is cleared', async () => {
		const { onUpdateNode, setConfig } = renderPanel({
			source_session: ['Worker', 'Other'],
			source_session_ids: ['worker-id', 'other-id'],
		});

		fireEvent.change(sourceBox(), { target: { value: 'Other' } });
		await waitFor(() =>
			expect(onUpdateNode).toHaveBeenLastCalledWith('trig-1', {
				config: { source_session: 'Other', source_session_ids: ['other-id'] },
			})
		);
		setConfig({ source_session: 'Other', source_session_ids: ['other-id'] });

		fireEvent.change(sourceBox(), { target: { value: '' } });
		await waitFor(() => expect(onUpdateNode).toHaveBeenLastCalledWith('trig-1', { config: {} }));
	});

	it('commits nothing for an edit that changes no source, so hand-written ids survive it', async () => {
		// The rename-proof form, after the agent was renamed: the name is stale
		// and only the id still finds the agent.
		const { onUpdateNode } = renderPanel({
			source_session: 'OldName',
			source_session_ids: ['worker-id'],
		});
		expect(sourceBox().value).toBe('OldName, Worker');

		fireEvent.change(sourceBox(), { target: { value: 'OldName, Worker ' } });
		fireEvent.change(sourceBox(), { target: { value: ' Worker,OldName,' } });
		await settle();

		expect(onUpdateNode).not.toHaveBeenCalled();
		expect(sourceBox().value).toBe(' Worker,OldName,');
	});

	it('shows the id of an agent whose name contains a comma, and keeps the agent through an edit', async () => {
		const { onUpdateNode } = renderPanel({ source_session_ids: ['pair-id', 'worker-id'] });
		// The name would read back as two agents, "Research" and "Docs".
		expect(sourceBox().value).toBe('pair-id, Worker');

		fireEvent.change(sourceBox(), { target: { value: 'pair-id, Worker, Other' } });

		await waitFor(() =>
			expect(onUpdateNode).toHaveBeenCalledWith('trig-1', {
				config: {
					source_session: ['pair-id', 'Worker', 'Other'],
					source_session_ids: ['pair-id', 'worker-id', 'other-id'],
				},
			})
		);
	});

	it('returns to the saved source when Discard restores the config under the same node', async () => {
		const { onUpdateNode, setConfig } = renderPanel({ source_session: 'Worker' });

		fireEvent.change(sourceBox(), { target: { value: 'Other' } });
		await waitFor(() => expect(onUpdateNode).toHaveBeenCalled());
		// The edit lands on the node...
		setConfig({ source_session: 'Other', source_session_ids: ['other-id'] });
		expect(sourceBox().value).toBe('Other');

		// ...and Discard puts the saved config back, with the panel still open.
		setConfig({ source_session: 'Worker' });
		expect(sourceBox().value).toBe('Worker');
	});

	it('keeps a comma the user is still typing when their own edit comes back from the node', async () => {
		const { onUpdateNode, setConfig } = renderPanel({ source_session: 'Other' });

		fireEvent.change(sourceBox(), { target: { value: 'Worker, ' } });
		await waitFor(() =>
			expect(onUpdateNode).toHaveBeenCalledWith('trig-1', {
				config: { source_session: 'Worker', source_session_ids: ['worker-id'] },
			})
		);
		setConfig({ source_session: 'Worker', source_session_ids: ['worker-id'] });

		expect(sourceBox().value).toBe('Worker, ');
	});

	it('keeps an id the user typed as they typed it, when it comes back stored with the name', async () => {
		const { onUpdateNode, setConfig } = renderPanel({ source_session: 'Other' });

		fireEvent.change(sourceBox(), { target: { value: 'worker-id' } });
		await waitFor(() =>
			expect(onUpdateNode).toHaveBeenCalledWith('trig-1', {
				config: { source_session: 'Worker', source_session_ids: ['worker-id'] },
			})
		);
		setConfig({ source_session: 'Worker', source_session_ids: ['worker-id'] });

		// The same agent: the text is not rewritten under the cursor.
		expect(sourceBox().value).toBe('worker-id');
	});
});
