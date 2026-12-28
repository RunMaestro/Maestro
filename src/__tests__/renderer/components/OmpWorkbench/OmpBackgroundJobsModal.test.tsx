/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent } from '@testing-library/react';
import { OmpBackgroundJobsModal } from '../../../../renderer/components/OmpWorkbench/OmpBackgroundJobsModal';
import {
	useOmpWorkbenchStore,
	type OmpSessionRuntimeState,
} from '../../../../renderer/stores/ompWorkbenchStore';
import { mockTheme } from '../../../helpers/mockTheme';
import { renderWithLayerStack } from '../../../helpers/renderWithLayerStack';

function runningSession(
	sessionId: string,
	jobId: string,
	label: string,
	startedAt: number
): OmpSessionRuntimeState {
	return {
		sessionId,
		tabId: 'tab-1',
		warm: true,
		mode: null,
		badges: [],
		jobs: [
			{
				id: jobId,
				sessionId,
				type: 'bash',
				label,
				status: 'running',
				startedAt,
				outputTail: '',
			},
		],
		subagents: [],
		commands: [],
		liveState: null,
	};
}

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
			// The store keys sessions by sessionId. One running job per session keeps
			// each job individually cancellable, so `x` names the selected job.
			sessions: {
				'session-1': runningSession('session-1', 'job-1', 'build-one', Date.now() - 2_000),
				'session-2': runningSession('session-2', 'job-2', 'build-two', Date.now() - 1_000),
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

		// Neither guarded ArrowDown moved the selection: x outside the fields still
		// cancels job-2, the newest job and the one selected on open.
		input.blur();
		editable.blur();
		fireEvent.keyDown(document.body, { key: 'x' });
		expect(cancelJobMock).toHaveBeenCalledTimes(1);
		expect(cancelJobMock).toHaveBeenLastCalledWith('session-2', 'job-2');

		// Outside the fields, ArrowDown moves the selection to job-1 and x cancels it.
		fireEvent.keyDown(document.body, { key: 'ArrowDown' });
		fireEvent.keyDown(document.body, { key: 'x' });
		expect(cancelJobMock).toHaveBeenCalledTimes(2);
		expect(cancelJobMock).toHaveBeenLastCalledWith('session-1', 'job-1');
	});
});
