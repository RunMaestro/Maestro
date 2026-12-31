import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, waitFor } from '@testing-library/react';
import type { Theme } from '../../../../renderer/types';
import { PianolaNeedsBadge } from '../../../../renderer/components/PianolaDashboard/PianolaTabControls';
import { notifyToast } from '../../../../renderer/stores/notificationStore';
import {
	publishWatching,
	usePianolaFeedStore,
} from '../../../../renderer/components/PianolaDashboard/usePianolaFeed';

vi.mock('../../../../renderer/stores/notificationStore', () => ({ notifyToast: vi.fn() }));
vi.mock('../../../../renderer/utils/sentry', () => ({ captureException: vi.fn() }));
vi.mock(
	'../../../../renderer/components/PianolaDashboard/usePianolaFeed',
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import('../../../../renderer/components/PianolaDashboard/usePianolaFeed')
			>();
		return {
			...actual,
			usePianolaFeedPolling: vi.fn(),
			usePianolaStatus: () => ({
				count: 0,
				state: { kind: 'watching', tone: 'good', headline: 'Watching' },
				headline: null,
				driving: false,
				overview: {
					lists: [
						{
							target: { id: 'scope-1', kind: 'watch-scope', enabled: true, createdAt: 0 },
						},
					],
					chats: [],
					agentCount: 1,
					watchedCount: 1,
				},
			}),
		};
	}
);

const TEST_THEME = {
	colors: {
		accent: '#3b82f6',
		accentForeground: '#ffffff',
		textMain: '#f8fafc',
		textDim: '#94a3b8',
		border: '#334155',
		warning: '#f59e0b',
		error: '#ef4444',
		bgMain: '#0f172a',
	},
} as unknown as Theme;

describe('PianolaNeedsBadge Autopilot toggle', () => {
	let originalMaestro: typeof window.maestro;

	beforeEach(() => {
		originalMaestro = window.maestro;
		publishWatching({
			targets: [],
			health: [],
			checkpoints: [],
			canConfigure: true,
			rulesChangedFor: [],
			approvedRules: {},
			judge: { allowed: true, everywhere: false, projects: [] },
			reader: { name: 'Mini', setting: { mode: 'small' } },
		});
		window.maestro = {
			...window.maestro,
			pianola: {
				...window.maestro?.pianola,
				setDrive: vi.fn(async () => {
					throw new Error('Bridge unavailable');
				}),
			},
		} as typeof window.maestro;
	});

	afterEach(() => {
		window.maestro = originalMaestro;
		vi.clearAllMocks();
	});

	it('surfaces Autopilot toggle failures via toast and watchError state', async () => {
		const { getByTestId } = render(<PianolaNeedsBadge theme={TEST_THEME} />);
		fireEvent.click(getByTestId('pianola-autopilot-toggle'));

		await waitFor(() => {
			expect(notifyToast).toHaveBeenCalledWith(
				expect.objectContaining({
					color: 'red',
					title: 'Pianola watch action failed',
				})
			);
		});
		expect(usePianolaFeedStore.getState().watchError).toContain('Bridge unavailable');
	});
});
