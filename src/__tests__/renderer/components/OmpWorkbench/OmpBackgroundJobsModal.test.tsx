/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent } from '@testing-library/react';
import { OmpBackgroundJobsModal } from '../../../../renderer/components/OmpWorkbench/OmpBackgroundJobsModal';
import { useOmpWorkbenchStore } from '../../../../renderer/stores/ompWorkbenchStore';
import { mockTheme } from '../../../helpers/mockTheme';
import { renderWithLayerStack } from '../../../helpers/renderWithLayerStack';

describe('OmpBackgroundJobsModal keyboard guard', () => {
	const cancelJobMock = vi.fn().mockResolvedValue(undefined);
	const hydrateMock = vi.fn().mockResolvedValue(undefined);
	let originalCancelJob: typeof useOmpWorkbenchStore.getState extends () => infer S
		? S extends { cancelJob: infer C }
			? C
			: never
		: never;
	let originalHydrate: typeof useOmpWorkbenchStore.getState extends () => infer S
		? S extends { hydrate: infer H }
			? H
			: never
		: never;

	beforeEach(() => {
		cancelJobMock.mockClear();
		hydrateMock.mockClear();
		const state = useOmpWorkbenchStore.getState();
		originalCancelJob = state.cancelJob;
		originalHydrate = state.hydrate;

		useOmpWorkbenchStore.setState({
			bgJobsInitialTab: 'jobs',
			hydrate: hydrateMock,
			cancelJob: cancelJobMock,
			sessions: {
				'session-1:tab-1': {
					sessionId: 'session-1',
					tabId: 'tab-1',
					warm: true,
					badges: [],
					jobs: [
						{
							id: 'job-1',
							sessionId: 'session-1',
							type: 'bash',
							label: 'build-one',
							status: 'running',
							startedAt: Date.now() - 2_000,
						},
						{
							id: 'job-2',
							sessionId: 'session-1',
							type: 'bash',
							label: 'build-two',
							status: 'running',
							startedAt: Date.now() - 1_000,
						},
					],
					subagents: [],
					todos: [],
				},
			},
		});
	});

	afterEach(() => {
		useOmpWorkbenchStore.setState({
			sessions: {},
			cancelJob: originalCancelJob,
			hydrate: originalHydrate,
		});
	});

	it('ignores ArrowDown and x when focus is in an input or contentEditable, and handles them elsewhere', () => {
		const { container } = renderWithLayerStack(
			<OmpBackgroundJobsModal
				theme={mockTheme}
				isOpen={true}
				activeSessionId="session-1"
				onClose={vi.fn()}
			/>
		);

		// Focus in a text input: ArrowDown and x must be ignored.
		const input = document.createElement('input');
		input.type = 'text';
		container.appendChild(input);
		input.focus();
		fireEvent.keyDown(input, { key: 'ArrowDown' });
		fireEvent.keyDown(input, { key: 'x' });
		expect(cancelJobMock).not.toHaveBeenCalled();

		// Focus in a contentEditable element: ArrowDown and x must also be ignored.
		const editable = document.createElement('div');
		editable.contentEditable = 'true';
		Object.defineProperty(editable, 'isContentEditable', {
			value: true,
			configurable: true,
		});
		container.appendChild(editable);
		editable.focus();
		fireEvent.keyDown(editable, { key: 'ArrowDown' });
		fireEvent.keyDown(editable, { key: 'x' });
		expect(cancelJobMock).not.toHaveBeenCalled();

		// Focus elsewhere (document.body): ArrowDown moves selection from job-2 (newest) to job-1, x cancels job-1.
		input.blur();
		editable.blur();
		fireEvent.keyDown(document.body, { key: 'ArrowDown' });
		fireEvent.keyDown(document.body, { key: 'x' });
		expect(cancelJobMock).toHaveBeenCalledTimes(1);
		expect(cancelJobMock).toHaveBeenCalledWith('session-1', 'job-1');
	});
});
