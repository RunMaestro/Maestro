/** What the user is told while a live page shows nothing. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LiveSiteView } from '../../../../renderer/components/MainPanel/LiveSiteView';
import { LIVE_SITE_MESSAGE } from '../../../../shared/liveSite';
import { mockTheme } from '../../../helpers/mockTheme';

const ORIGIN = 'https://site.example.net';
const onStream = vi.fn();

function open() {
	render(
		<LiveSiteView
			tab={{
				id: 'browser-1',
				url: 'https://app.example.test:8089/',
				title: 'Dev',
				createdAt: 1,
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			}}
			theme={mockTheme}
			site={{
				ok: true,
				id: 'view-1',
				frameUrl: 'about:blank',
				probeUrl: `${ORIGIN}/probe`,
				frameOrigin: ORIGIN,
				siteOrigin: 'https://app.example.test:8089',
				path: '/',
				isPublic: false,
			}}
			viewSwitch={null}
			onUpdateTab={vi.fn()}
			onLeave={vi.fn()}
			onPathChange={vi.fn()}
			onBlocked={vi.fn()}
			onReopen={vi.fn()}
			onStream={onStream}
			canDesign={false}
		/>
	);
}

const say = (message: object) =>
	act(() => {
		const { contentWindow } = screen.getByTitle<HTMLIFrameElement>('Live dev site');
		const data = { source: LIVE_SITE_MESSAGE, ...message };
		window.dispatchEvent(
			new MessageEvent('message', { data, origin: ORIGIN, source: contentWindow })
		);
	});
const status = (facts: object) =>
	say({ type: 'status', isBlank: true, isLoading: false, files: 0, waiting: '', ...facts });
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => {
	vi.useFakeTimers();
	onStream.mockReset();
});
afterEach(() => vi.useRealTimers());

it('says what a slow page waits for, then why it stays blank, and offers the stream', async () => {
	open();
	expect(screen.queryByRole('status')).toBeNull();
	await wait(1_500);
	status({ isLoading: true, files: 2, waiting: '/main.js' });
	expect(screen.getByRole('status')).toHaveTextContent('2 files so far. Waiting for /main.js.');
	status({ problem: { kind: 'error', detail: 'No session' } });
	expect(screen.getByRole('status')).toHaveTextContent('The page reported: "No session".');
	fireEvent.click(screen.getByText('Use Stream'));
	expect(onStream).toHaveBeenCalledTimes(1);
});

it('says nothing about errors of a page that shows something', async () => {
	open();
	await wait(1_500);
	status({ isBlank: false, problem: { kind: 'error', detail: 'No session' } });
	expect(screen.queryByRole('status')).toBeNull();
});

it('gives each new page its own time', async () => {
	open();
	status({ started: true });
	await wait(1_500);
	expect(screen.getByRole('status')).toBeInTheDocument();
	status({ started: true });
	expect(screen.queryByRole('status')).toBeNull();
	await wait(1_500);
	expect(screen.getByRole('status')).toBeInTheDocument();
});

it('forgets what the last page could not reach', () => {
	open();
	say({ type: 'unreachable', origin: 'https://api.example.test' });
	expect(screen.getByRole('status')).toHaveTextContent('https://api.example.test');
	status({ started: true });
	expect(screen.queryByText(/could not reach/)).toBeNull();
});
