import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { BrowserTabView } from '../../../../renderer/components/MainPanel/BrowserTabView';
import { THEMES } from '../../../../shared/themes';
import type { BrowserTab } from '../../../../renderer/types';

vi.mock('../../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: () => true,
}));

describe('BrowserTabView remote dev server tunnel preview (web-desktop)', () => {
	const theme = THEMES.dracula;
	const originalMaestro = (window as any).maestro;

	const makeTab = (url: string): BrowserTab => ({
		id: 'browser-1',
		url,
		title: 'Dev App',
		partition: 'persist:browser-1',
		createdAt: Date.now(),
	});

	beforeEach(() => {
		(window as any).maestro = {
			...originalMaestro,
			devServer: {
				resolveUrl: vi.fn().mockResolvedValue({
					success: true,
					serverId: 'srv-1234',
					port: 5173,
					proxyPath: '/prevtok/p/srv-1234/dashboard',
					lanUrl: 'http://192.168.1.5:8080/prevtok/p/srv-1234/dashboard',
					tunnelUrl: 'https://demo.trycloudflare.com/prevtok/p/srv-1234/dashboard',
				}),
			},
			shell: {
				openExternal: vi.fn(),
			},
		};
	});

	afterEach(() => {
		(window as any).maestro = originalMaestro;
		vi.clearAllMocks();
	});

	it('renders an embedded tunneled iframe for localhost URLs in web-desktop', async () => {
		render(
			<BrowserTabView
				tab={makeTab('http://localhost:5173/dashboard')}
				theme={theme}
				onUpdateTab={vi.fn()}
				isActive
			/>
		);

		await waitFor(() => {
			expect(screen.getByTestId('browser-tab-web-tunneled-preview')).toBeTruthy();
		});

		const iframe = document.querySelector('iframe');
		expect(iframe).toBeTruthy();
		expect(iframe?.getAttribute('src')).toBe('/prevtok/p/srv-1234/dashboard');
	});

	it('keeps the standard external link placeholder for non-localhost URLs', () => {
		render(
			<BrowserTabView
				tab={makeTab('https://example.com')}
				theme={theme}
				onUpdateTab={vi.fn()}
				isActive
			/>
		);

		expect(screen.getByTestId('browser-tab-web-placeholder')).toBeTruthy();
		expect(document.querySelector('iframe')).toBeNull();
	});
});
