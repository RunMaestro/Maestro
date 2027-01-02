import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createMockSession } from '../../src/__tests__/helpers/mockSession';
import { BrowserTabView } from '../../src/renderer/components/MainPanel/BrowserTabView';
import { useSessionStore } from '../../src/renderer/stores/sessionStore';
import { useSettingsStore } from '../../src/renderer/stores/settingsStore';
import type { BrowserTab } from '../../src/shared/browserPage';
import type { BrowserTunnelStatus } from '../../src/shared/browserTunnel';
import { THEMES } from '../../src/shared/themes';

const params = new URLSearchParams(location.search);
const state = params.get('state');
const partition = 'persist:maestro-browser-session-staging';
const tab: BrowserTab = {
	id: 'staging-app',
	url: state === 'empty' ? 'about:blank' : 'http://localhost:3000/',
	title: 'Staging App',
	createdAt: 1,
	partition,
	canGoBack: false,
	canGoForward: false,
	isLoading: state === 'loading',
};
const tunnel: BrowserTunnelStatus = {
	route: 'remote',
	routeKey: 'remote:staging',
	machine: 'Staging Dev Box',
	state: state === 'error' ? 'down' : 'up',
	...(state === 'error' ? { error: 'Could not connect over SSH.' } : {}),
};

// Chromium renders the native toolbar without an Electron guest or a real SSH machine.
Object.assign(window, {
	maestro: {
		browserSession: {
			tunnelPrepare: async () => tunnel,
			onTunnelStatus: () => () => {},
		},
	},
});
useSessionStore.setState({
	sessions: [
		createMockSession({
			id: 'staging',
			browserTabs: [tab],
			...(state === 'empty'
				? {}
				: { sessionSshRemoteConfig: { enabled: true, remoteId: 'staging' } }),
		}),
	],
});
useSettingsStore.setState({
	encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, coworking: true },
});
const theme = THEMES.dracula;

function FixtureTab() {
	const [currentTab, setTab] = useState(tab);
	return (
		<BrowserTabView
			tab={currentTab}
			theme={theme}
			onUpdateTab={(_, updates) => setTab((previous) => ({ ...previous, ...updates }))}
			onDesignPick={() => {}}
		/>
	);
}

createRoot(document.getElementById('root')!).render(
	<main
		className="mx-auto flex h-screen flex-col"
		style={{
			maxWidth: Number(params.get('pane')) || '100%',
			backgroundColor: theme.colors.bgMain,
		}}
	>
		<FixtureTab />
	</main>
);
