/** The width a browser client lays a streamed page out at, and whose choice it is. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebBrowserTabView } from '../../../../renderer/components/MainPanel/WebBrowserTabView';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { THEMES } from '../../../../shared/themes';
import type { BrowserTab } from '../../../../shared/browserPage';

vi.mock('../../../../renderer/utils/runtimeContext', async (original) => ({
	...(await original<object>()),
	isWebDesktop: () => true,
}));

const relayOpen = vi.fn();
const relayFrame = vi.fn();

const tab = (extra: Partial<BrowserTab> = {}): BrowserTab => ({
	id: 'tab-1',
	url: 'https://example.com/',
	title: '',
	createdAt: 0,
	canGoBack: false,
	canGoForward: false,
	isLoading: false,
	...extra,
});

function show(shown: BrowserTab) {
	useSessionStore.setState({ sessions: [{ id: 'agent-1', browserTabs: [shown] }] as never });
	const onUpdateTab = vi.fn();
	render(<WebBrowserTabView tab={shown} theme={THEMES.dracula} onUpdateTab={onUpdateTab} />);
	return onUpdateTab;
}
const lastViewport = () => relayFrame.mock.lastCall?.[1];

describe('the viewport preset of a streamed tab', () => {
	beforeEach(() => {
		sessionStorage.clear();
		vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
			left: 0,
			top: 0,
			width: 390,
			height: 700,
		} as DOMRect);
		relayOpen.mockReset().mockResolvedValue('lease');
		relayFrame.mockReset().mockResolvedValue({ unchanged: true, url: '', title: '' });
		// jsdom has no image decoder.
		Object.assign(HTMLImageElement.prototype, { decode: () => Promise.resolve() });
		Object.assign(window.maestro, {
			browserSession: {
				relayOpen,
				relayFrame,
				relayClose: vi.fn().mockResolvedValue(undefined),
				liveOpen: vi.fn().mockResolvedValue({ ok: false, reason: 'not-local' }),
			},
		});
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('asks the host for the saved width, within the height the host paints', async () => {
		show(tab({ viewportPreset: 'desktop' }));
		await waitFor(() => expect(relayOpen).toHaveBeenCalled());
		expect(relayOpen.mock.calls[0][1]).toEqual({ width: 1440, height: 1600 });
	});

	it("keeps this client's pick off the shared tab", async () => {
		const onUpdateTab = show(tab());
		await waitFor(() => expect(relayOpen).toHaveBeenCalled());
		expect(relayOpen.mock.calls[0][1]).toEqual({ width: 390, height: 700 });
		act(() => {
			fireEvent.click(screen.getByTitle(/Viewport: Tablet/));
		});
		await waitFor(() => expect(lastViewport()).toMatchObject({ width: 768, height: 1379 }));
		expect(onUpdateTab).not.toHaveBeenCalled();
	});
});
