import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BrowserTabView } from '../../../../renderer/components/MainPanel/BrowserTabView';
import type { BrowserTab } from '../../../../renderer/types';
import { normalizeBrowserTabUpdates } from '../../../../renderer/hooks/tabs/internal/browserTabHelpers';
import { isWebDesktop } from '../../../../renderer/utils/runtimeContext';
import { mockTheme } from '../../../helpers/mockTheme';
import { createMockSession } from '../../../helpers/mockSession';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { recordJourney } from '../../../../renderer/services/userJourney';

vi.mock('../../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: vi.fn(() => false),
	isElectronDesktop: vi.fn(() => true),
}));

vi.mock('../../../../renderer/services/userJourney', () => ({
	recordJourney: vi.fn(),
}));

const mockTab: BrowserTab = {
	id: 'browser-1',
	url: 'https://example.com',
	title: 'Example',
	createdAt: Date.now(),
	partition: 'persist:maestro-browser-session-session-1',
	canGoBack: false,
	canGoForward: false,
	isLoading: false,
};

class MockResizeObserver {
	observe() {}
	disconnect() {}
}

type MockWebview = HTMLElement & {
	canGoBack: ReturnType<typeof vi.fn>;
	canGoForward: ReturnType<typeof vi.fn>;
	getURL: ReturnType<typeof vi.fn>;
	getTitle: ReturnType<typeof vi.fn>;
	isLoading: ReturnType<typeof vi.fn>;
	getWebContentsId: ReturnType<typeof vi.fn>;
	executeJavaScript: ReturnType<typeof vi.fn>;
	reload?: ReturnType<typeof vi.fn>;
};

const StatefulBrowserTabView = function ({
	initialTab,
	onUpdateTab,
	...rest
}: Omit<React.ComponentProps<typeof BrowserTabView>, 'tab' | 'onUpdateTab'> & {
	initialTab: BrowserTab;
	onUpdateTab?: React.ComponentProps<typeof BrowserTabView>['onUpdateTab'];
}) {
	const [tab, setTab] = React.useState(initialTab);
	const handleUpdateTab = React.useCallback(
		(tabId: string, updates: Partial<BrowserTab>) => {
			onUpdateTab?.(tabId, updates);
			setTab((current) => normalizeBrowserTabUpdates(current, updates));
		},
		[onUpdateTab]
	);
	return <BrowserTabView tab={tab} onUpdateTab={handleUpdateTab} {...rest} />;
};

describe('BrowserTabView security and privacy invariants', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(isWebDesktop).mockReturnValue(false);
		vi.stubGlobal('ResizeObserver', MockResizeObserver);
	});

	function getWebview(): MockWebview {
		return screen.getByTestId('browser-tab-host').querySelector('webview') as MockWebview;
	}

	it.each([
		['data:text/plain,hello', 'data:'],
		['javascript:alert(1)', 'javascript:'],
	])(
		'shows an inline error for blocked protocol %s without mutating tab state',
		async (url, proto) => {
			const onUpdateTab = vi.fn();
			render(<BrowserTabView tab={mockTab} theme={mockTheme} onUpdateTab={onUpdateTab} />);

			const input = screen.getByLabelText('Browser URL');
			fireEvent.change(input, { target: { value: url } });
			fireEvent.submit(input.closest('form')!);

			expect(onUpdateTab).not.toHaveBeenCalled();
			expect(await screen.findByRole('alert')).toHaveTextContent(
				`Protocol not allowed in browser tabs: ${proto}`
			);
			expect(input).toHaveValue(url);
		}
	);

	it('ignores guest popup events instead of opening an external browser', async () => {
		const onUpdateTab = vi.fn();
		render(<BrowserTabView tab={mockTab} theme={mockTheme} onUpdateTab={onUpdateTab} />);

		const webview = getWebview();
		const preventDefault = vi.fn();
		await act(async () => {
			webview.dispatchEvent(
				Object.assign(new Event('new-window'), {
					url: 'https://popup.example.com/',
					preventDefault,
				})
			);
		});

		expect(window.maestro.shell.openExternal).not.toHaveBeenCalled();
		expect(preventDefault).not.toHaveBeenCalled();
		expect(onUpdateTab).not.toHaveBeenCalled();
	});

	describe('clear browsing data + incognito badge', () => {
		interface BrowserSessionApi {
			clearSessionData: (partition: string) => Promise<{ ok: boolean; error?: string }>;
		}
		const maestroMutable = window.maestro as unknown as { browserSession?: BrowserSessionApi };

		afterEach(() => {
			delete maestroMutable.browserSession;
		});

		it('shows the incognito badge only for ephemeral tabs', () => {
			const { rerender } = render(
				<BrowserTabView
					tab={{ ...mockTab, ephemeral: true }}
					theme={mockTheme}
					onUpdateTab={vi.fn()}
				/>
			);
			expect(screen.getByTestId('browser-tab-incognito-badge')).toBeInTheDocument();
			rerender(<BrowserTabView tab={mockTab} theme={mockTheme} onUpdateTab={vi.fn()} />);
			expect(screen.queryByTestId('browser-tab-incognito-badge')).toBeNull();
		});

		it('clears browsing data only on the armed second click, then reloads', async () => {
			const clearSessionData = vi.fn(async () => ({ ok: true }));
			maestroMutable.browserSession = { clearSessionData };
			render(<BrowserTabView tab={mockTab} theme={mockTheme} onUpdateTab={vi.fn()} />);
			const webview = getWebview();
			const reload = vi.fn();
			webview.reload = reload;

			const button = screen.getByTestId('browser-tab-clear-session-data');
			fireEvent.click(button);
			expect(clearSessionData).not.toHaveBeenCalled();
			expect(button).toHaveAttribute('aria-pressed', 'true');

			fireEvent.click(button);
			await waitFor(() => {
				expect(clearSessionData).toHaveBeenCalledWith('persist:maestro-browser-session-session-1');
			});
			await waitFor(() => expect(reload).toHaveBeenCalled());
			expect(button).toHaveAttribute('aria-pressed', 'false');
		});
	});

	it('strips query strings before recording browser navigation in User Journey', async () => {
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'agent-1', browserTabs: [mockTab] })],
		});
		try {
			render(<BrowserTabView tab={mockTab} theme={mockTheme} onUpdateTab={vi.fn()} />);
			const webview = getWebview();
			webview.canGoBack = vi.fn(() => false);
			webview.canGoForward = vi.fn(() => false);
			webview.getURL = vi.fn(() => 'https://example.com');
			webview.getTitle = vi.fn(() => 'Example');
			webview.isLoading = vi.fn(() => false);
			webview.getWebContentsId = vi.fn(() => 77);
			webview.executeJavaScript = vi.fn().mockResolvedValue(undefined);

			await act(async () => {
				webview.dispatchEvent(new Event('dom-ready'));
			});
			await act(async () => {
				webview.dispatchEvent(
					Object.assign(new Event('did-navigate'), { url: 'https://example.com' })
				);
			});
			await act(async () => {
				webview.dispatchEvent(new Event('did-stop-loading'));
			});
			expect(recordJourney).not.toHaveBeenCalled();

			webview.getTitle = vi.fn(() => 'Docs');
			await act(async () => {
				webview.dispatchEvent(
					Object.assign(new Event('did-navigate'), { url: 'https://example.com/docs?token=abc' })
				);
			});

			expect(recordJourney).toHaveBeenCalledTimes(1);
			expect(recordJourney).toHaveBeenCalledWith('agent-1', {
				kind: 'browser.navigate',
				target: 'https://example.com/docs',
				tabId: 'browser-1',
				title: 'Docs',
			});
		} finally {
			useSessionStore.setState({ sessions: [] });
		}
	});

	it('the page cannot start a Design Mode pick via console-message', async () => {
		const onDesignPick = vi.fn().mockResolvedValue('ai-1');
		render(
			<StatefulBrowserTabView
				initialTab={mockTab}
				theme={mockTheme}
				onUpdateTab={vi.fn()}
				onDesignPick={onDesignPick}
				isActive={true}
			/>
		);
		const webview = getWebview();
		webview.canGoBack = vi.fn(() => false);
		webview.canGoForward = vi.fn(() => false);
		webview.getURL = vi.fn(() => 'https://example.com');
		webview.getTitle = vi.fn(() => 'Example');
		webview.isLoading = vi.fn(() => false);
		webview.getWebContentsId = vi.fn(() => 77);
		webview.executeJavaScript = vi.fn().mockResolvedValue(null);

		await act(async () => {
			webview.dispatchEvent(new Event('dom-ready'));
		});
		await act(async () => {
			fireEvent.click(screen.getByTestId('browser-tab-design-mode-toggle'));
		});
		await act(async () => {
			webview.dispatchEvent(
				Object.assign(new Event('console-message'), {
					message:
						'__MAESTRO_DESIGN__' +
						JSON.stringify({ type: 'pick', pick: { selector: 'button.evil', text: 'pwn' } }),
				})
			);
		});

		expect(screen.queryByTestId('browser-tab-design-mode-card')).toBeNull();
		expect(onDesignPick).not.toHaveBeenCalled();
	});
});
