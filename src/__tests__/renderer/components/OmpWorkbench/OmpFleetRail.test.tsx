import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, fireEvent, act } from '@testing-library/react';
import { OmpFleetRail } from '../../../../renderer/components/OmpWorkbench/OmpFleetRail';
import { useOmpWorkbenchStore } from '../../../../renderer/stores/ompWorkbenchStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { createMockSession } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';
import { mockTheme } from '../../../helpers/mockTheme';

describe('OmpFleetRail timer lifecycle', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		Object.defineProperty(document, 'hidden', { configurable: true, value: false });
		useSettingsStore.setState((state) => ({
			encoreFeatures: { ...state.encoreFeatures, ompWorkbench: true },
		}));
		useOmpWorkbenchStore.setState({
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
							label: 'build',
							status: 'running',
							startedAt: Date.now() - 2_000,
						},
					],
					subagents: [],
					todos: [],
				},
			},
		});
	});

	afterEach(() => {
		vi.useRealTimers();
		Object.defineProperty(document, 'hidden', { configurable: true, value: false });
		useOmpWorkbenchStore.setState({ sessions: {} });
	});

	it('pauses its 1s elapsed-time interval when collapsed or when document is hidden', () => {
		const session = createMockSession({ id: 'session-1', toolType: 'omp' });
		const activeTab = createMockAITab({ id: 'tab-1' });

		const { getByRole, unmount } = render(
			<OmpFleetRail theme={mockTheme} session={session} activeTab={activeTab} />
		);

		// Active & expanded & visible: 1s interval is running.
		expect(vi.getTimerCount()).toBe(1);

		// Collapsing the rail hides the elapsed timestamps and clears the 1s timer.
		fireEvent.click(getByRole('button', { name: /Active: 1 job/i }));
		expect(vi.getTimerCount()).toBe(0);

		// Expanding resumes the 1s timer.
		fireEvent.click(getByRole('button', { name: /Active: 1 job/i }));
		expect(vi.getTimerCount()).toBe(1);

		// Hiding the document pauses the 1s timer.
		act(() => {
			Object.defineProperty(document, 'hidden', { configurable: true, value: true });
			document.dispatchEvent(new Event('visibilitychange'));
		});
		expect(vi.getTimerCount()).toBe(0);

		// Returning to visible resumes the 1s timer.
		act(() => {
			Object.defineProperty(document, 'hidden', { configurable: true, value: false });
			document.dispatchEvent(new Event('visibilitychange'));
		});
		expect(vi.getTimerCount()).toBe(1);

		unmount();
	});
});
