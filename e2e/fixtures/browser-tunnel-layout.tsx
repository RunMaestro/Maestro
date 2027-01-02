import { createRoot } from 'react-dom/client';
import { createMockSession } from '../../src/__tests__/helpers/mockSession';
import { BrowserTabView } from '../../src/renderer/components/MainPanel/BrowserTabView';
import { RemoteBrowserTabView } from '../../src/renderer/components/MainPanel/RemoteBrowserTabView';
import { useSessionStore } from '../../src/renderer/stores/sessionStore';
import { DEFAULT_BROWSER_TAB_URL } from '../../src/renderer/utils/browserTabPersistence';
import type { BrowserTab } from '../../src/shared/browserPage';
import type { BrowserTunnelStatus } from '../../src/shared/browserTunnel';
import { THEMES } from '../../src/shared/themes';

const params = new URLSearchParams(location.search);
const state = params.get('state');
const isLocal = state === 'empty' || state === 'local';
const theme = THEMES.dracula;
const tab: BrowserTab = {
	id: 'staging-app',
	title: 'Staging App',
	url: state === 'empty' ? DEFAULT_BROWSER_TAB_URL : 'http://localhost:3000/',
	createdAt: 0,
	partition: 'persist:maestro-browser-session-remote-dev-box',
	canGoBack: false,
	canGoForward: false,
	isLoading: state === 'loading',
};
const tunnel: Extract<BrowserTunnelStatus, { route: 'remote' }> = {
	route: 'remote',
	routeKey: 'remote:staging',
	machine: params.get('machine') ?? 'Staging Dev Box',
	state: state === 'error' ? 'down' : state === 'connecting' ? 'connecting' : 'up',
	...(state === 'error' ? { error: 'SSH connection closed' } : {}),
};
const route: BrowserTunnelStatus = isLocal ? { route: 'local' } : tunnel;

// Headless Chromium does not run the Electron preload or the SSH connection.
Object.assign(window, {
	maestro: {
		browserSession: {
			tunnelPrepare: async () => route,
			onTunnelStatus: () => () => {},
		},
	},
});
useSessionStore.setState({
	sessions: [
		createMockSession({
			id: 'remote-dev-box',
			browserTabs: [tab],
			remoteBrowserTunnel: !isLocal,
			sessionSshRemoteConfig: { enabled: true, remoteId: 'staging' },
		}),
	],
});

const props = { tab, theme, onUpdateTab: () => {} };
createRoot(document.getElementById('root')!).render(
	<main
		className="mx-auto flex h-full flex-col"
		style={{
			maxWidth: 915,
			backgroundColor: theme.colors.bgMain,
			fontFamily: 'system-ui, sans-serif',
		}}
	>
		{params.has('stream') ? (
			<RemoteBrowserTabView
				{...props}
				tunnel={isLocal ? null : tunnel}
				onRetryTunnel={() => {}}
				isActive={false}
			/>
		) : (
			<BrowserTabView {...props} />
		)}
	</main>
);
