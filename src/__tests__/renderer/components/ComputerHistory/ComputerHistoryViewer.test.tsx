import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComputerHistoryViewer } from '../../../../renderer/components/ComputerHistory';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { defaultComputerHistoryConfig } from '../../../../shared/computer-history/config';
import { mockTheme } from '../../../helpers/mockTheme';

const now = Date.now();
// Real activity buckets start on a 15-minute segment boundary (one per segment).
const windowStartMs = Math.floor((now - 60_000) / 900_000) * 900_000;
const slack = { id: 'com.tinyspeck.slackmacgap', name: 'Slack', pid: 1 };

function makeApi() {
	return {
		status: vi.fn(async () => ({
			enabled: true,
			running: true,
			state: 'recording',
			storeDir: '/data/computer-history',
			platform: 'macos',
			pausedUntil: null,
			helper: { state: 'running', restarts: 0, binaryPath: '/x', recentStderr: [] },
			helperStatus: null,
			eventsStored: 3,
			eventsDropped: 0,
			lastEventAt: null,
			currentSegment: null,
		})),
		onStatusChanged: vi.fn(() => () => {}),
		pause: vi.fn(async () => ({})),
		resume: vi.fn(async () => ({})),
		activity: vi.fn(async () => ({
			buckets: [
				{
					startMs: windowStartMs,
					events: 2,
					apps: { [slack.id]: 2 },
					activeMs: { [slack.id]: 90_000 },
				},
			],
			apps: [{ ...slack, events: 2, activeMs: 90_000, lastWindowMs: now - 60_000 }],
			totalEvents: 2,
		})),
		query: vi.fn(async () => ({
			events: [
				{
					v: 1,
					seq: 0,
					ts: new Date(now - 30_000).toISOString(),
					kind: 'text.committed',
					app: slack,
					window: { title: 'general - Acme' },
					element: { role: 'text_area', label: 'Message' },
					text: 'ship the viewer',
				},
			],
			limited: false,
			segmentsScanned: 1,
			draftsCollapsed: 0,
		})),
		digests: vi.fn(async () => []),
		getConfig: vi.fn(async () => defaultComputerHistoryConfig()),
		knownApps: vi.fn(async () => []),
		listRules: vi.fn(async () => ({ rules: [], builtIn: [], builtInApps: [] })),
	};
}

let original: unknown;
let api: ReturnType<typeof makeApi>;

beforeEach(() => {
	// The tab and range persist; every test starts on the default Timeline tab.
	localStorage.removeItem('computerHistory.viewer.tab');
	localStorage.removeItem('computerHistory.viewer.range');
	original = (window.maestro as unknown as Record<string, unknown>).computerHistory;
	api = makeApi();
	(window.maestro as unknown as Record<string, unknown>).computerHistory = api;
	useSettingsStore.setState({
		encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, computerHistory: true },
	});
});
afterEach(() => {
	(window.maestro as unknown as Record<string, unknown>).computerHistory = original;
});

function renderViewer(onClose = vi.fn()) {
	return render(
		<LayerStackProvider>
			<ComputerHistoryViewer theme={mockTheme} onClose={onClose} />
		</LayerStackProvider>
	);
}

describe('ComputerHistoryViewer', () => {
	it('the Events tab renders visits with what was typed, and the recorder state', async () => {
		renderViewer();
		fireEvent.click(await screen.findByText('Events'));
		expect(await screen.findByText('ship the viewer')).toBeTruthy();
		expect(screen.getByText('general - Acme')).toBeTruthy();
		expect((await screen.findByTestId('computer-history-state')).textContent).toContain(
			'Recording'
		);
	});

	it('the Timeline tab does not read raw events', async () => {
		renderViewer();
		await screen.findByTestId('computer-history-story');
		expect(api.query).not.toHaveBeenCalled();
	});

	it('clicking an app filters the event query to it', async () => {
		renderViewer();
		fireEvent.click(await screen.findByText('Events'));
		const apps = await screen.findByTestId('computer-history-apps');
		fireEvent.click(await within(apps).findByText('Slack'));
		await waitFor(() =>
			expect(api.query).toHaveBeenLastCalledWith(expect.objectContaining({ apps: [slack.id] }))
		);
	});

	it('the ESC pill clears an active search before it closes', async () => {
		const onClose = vi.fn();
		renderViewer(onClose);
		const search = await screen.findByPlaceholderText('Search summaries');
		fireEvent.change(search, { target: { value: 'viewer' } });
		fireEvent.click(screen.getByTestId('computer-history-esc'));
		expect(onClose).not.toHaveBeenCalled();
		expect((search as HTMLInputElement).value).toBe('');
		fireEvent.click(screen.getByTestId('computer-history-esc'));
		expect(onClose).toHaveBeenCalled();
	});

	const digestBody = [
		'# 15-minute digest a - b',
		'',
		'Segment: `s.jsonl` (9 events). Written by local model `Qwen`.',
		'',
		'**Gmail Forwarding Setup**',
		'',
		'Set up forwarding from the old inbox.',
		'',
		'### Threads',
		'- **Mail:** set up Gmail forwarding',
	].join('\n');

	function windowDigest() {
		// The activity mock's window.
		return {
			kind: '15m',
			file: 'digests/2026-11-11/0245Z.md',
			startMs: windowStartMs,
			endMs: windowStartMs + 900_000,
			body: digestBody,
		};
	}

	it('the Timeline leads each window with its digest title and sentence', async () => {
		api.digests.mockImplementation(
			async (request?: { kind?: string }) =>
				(request?.kind === '6h' ? [] : [windowDigest()]) as never[]
		);
		renderViewer();
		const story = await screen.findByTestId('computer-history-story');
		expect(await within(story).findByText('Gmail Forwarding Setup')).toBeTruthy();
		expect(within(story).getByText('Set up forwarding from the old inbox.')).toBeTruthy();
		// The window's app is a chip under it.
		expect(within(story).getByText('Slack')).toBeTruthy();
		// The threads stay folded until asked for; the file header never shows.
		expect(story.querySelector('.prose li')).toBeNull();
		expect(within(story).queryByText(/15-minute digest a - b/)).toBeNull();

		fireEvent.click(within(story).getByText('Show details'));
		expect(story.querySelector('.prose li')?.textContent).toContain('set up Gmail forwarding');
		expect(within(story).getByText(/Written by local model Qwen/)).toBeTruthy();
		// Details read the window's titles and sites on demand.
		await waitFor(() =>
			expect(api.query).toHaveBeenCalledWith(
				expect.objectContaining({ kinds: ['app.activated', 'window.changed'] })
			)
		);
	});

	it('a window with no digest is titled by its apps', async () => {
		renderViewer();
		const entry = await screen.findByTestId('computer-history-story-window');
		expect(within(entry).getAllByText('Slack').length).toBeGreaterThan(0);
	});

	it('"Show events" opens the Events tab focused on that window', async () => {
		renderViewer();
		const story = await screen.findByTestId('computer-history-story');
		fireEvent.click(within(story).getByText('Show details'));
		fireEvent.click(await within(story).findByTestId('computer-history-story-show-events'));
		await waitFor(() =>
			expect(api.query).toHaveBeenLastCalledWith(
				expect.objectContaining({ sinceMs: windowStartMs, untilMs: windowStartMs + 900_000 })
			)
		);
		expect(await screen.findByText('ship the viewer')).toBeTruthy();
	});

	it('searching the Timeline searches digests through main', async () => {
		api.digests.mockImplementation(async () => [windowDigest()] as never[]);
		renderViewer();
		fireEvent.change(await screen.findByPlaceholderText('Search summaries'), {
			target: { value: 'gmail' },
		});
		await waitFor(() =>
			expect(api.digests).toHaveBeenLastCalledWith(expect.objectContaining({ grep: 'gmail' }))
		);
		expect(await screen.findByTestId('computer-history-story-match-count')).toBeTruthy();
	});

	it('gives the body the theme text color so opacity-dimmed descriptions stay readable', async () => {
		renderViewer();
		const body = await screen.findByTestId('computer-history-body');
		expect(body.style.color).toBeTruthy();
		const probe = document.createElement('div');
		probe.style.color = mockTheme.colors.textMain;
		expect(body.style.color).toBe(probe.style.color);
	});

	it('pauses from the header', async () => {
		renderViewer();
		fireEvent.click(await screen.findByTestId('computer-history-pause'));
		await waitFor(() => expect(api.pause).toHaveBeenCalledWith(null));
	});
});
