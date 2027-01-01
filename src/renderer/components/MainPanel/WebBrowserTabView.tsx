import { forwardRef, useCallback, useState } from 'react';
import type { LiveSiteFallback } from '../../hooks/browser/useLiveSite';
import { useLiveSite } from '../../hooks/browser/useLiveSite';
import type { BrowserViewportPreset } from '../../../shared/browserViewport';
import {
	getClientBrowserViewport,
	keepClientBrowserViewport,
} from '../../utils/clientBrowserViewport';
import type { BrowserTabViewHandle } from './BrowserTabView';
import { BrowserViewNotice, BrowserViewSwitch } from './BrowserViewSwitch';
import { LiveSiteView } from './LiveSiteView';
import { RemoteBrowserTabView, type RemoteBrowserTabViewProps } from './RemoteBrowserTabView';

/** Why the user sees the stream. Null where they chose it. */
const FALLBACK_NOTICE: Record<LiveSiteFallback, string | null> = {
	chosen: null,
	left: 'This site sent you to another address, which cannot be shown live. A login here stays on the host.',
	away: 'Streaming: this page is not on the host. A login here stays on the host.',
	incognito: 'Streaming: a live page would keep the logins of this incognito tab in this browser.',
	moved: 'This tab moved to another address on the host. Choose Live to load it on this device.',
	'other-machine':
		'Streaming: this tab loads from the machine its agent runs on. Only a dev site on the host can be live.',
	'not-running':
		'Nothing answers at this address on the host. Start the dev server, then choose Live.',
	'separate-address':
		'Streaming: a live page needs a direct connection to the host (local network or VPN). A tunnel or an HTTPS proxy does not carry it.',
	maestro: "Streaming: this address is Maestro's own.",
	unreachable:
		'Streaming: this device cannot open the live page. A firewall may block it, or the browser does not trust the HTTPS certificate of Maestro.',
	failed: 'Streaming: the host could not open a live page.',
};

/** Live cannot work for these, so there is nothing to choose. */
const STREAM_ONLY: (LiveSiteFallback | null)[] = [null, 'away', 'incognito', 'other-machine'];

type WebBrowserTabViewProps = Omit<
	RemoteBrowserTabViewProps,
	'viewportPreset' | 'onViewportPresetChange' | 'viewSwitch' | 'notice'
>;

/** A browser tab in the browser client: a dev site on the host live, everything else streamed. */
export const WebBrowserTabView = forwardRef<BrowserTabViewHandle, WebBrowserTabViewProps>(
	function WebBrowserTabView(props, ref) {
		const { tab, theme, onUpdateTab, onDesignPick } = props;
		const { state, streamTab, updateStreamTab, showLive, showStream, leave, setPath } = useLiveSite(
			{ tab, onUpdateTab }
		);
		// Read on each render: until this client picks, it follows the tab's saved preset.
		const viewportPreset = getClientBrowserViewport(tab);
		const [, setPicked] = useState(viewportPreset);
		const setViewportPreset = useCallback(
			(preset: BrowserViewportPreset) => {
				keepClientBrowserViewport(tab.id, preset);
				setPicked(preset);
			},
			[tab.id]
		);
		const viewSwitch = (
			<BrowserViewSwitch
				theme={theme}
				value={state.kind === 'live' ? 'live' : 'stream'}
				onLive={showLive}
				onStream={showStream}
			/>
		);

		if (state.kind === 'checking')
			return (
				<div className="p-4 text-sm" style={{ color: theme.colors.textDim }}>
					Connecting to the host browser…
				</div>
			);
		if (state.kind === 'live')
			return (
				<LiveSiteView
					// A view that opened again is a new page load.
					key={state.site.id}
					ref={ref}
					tab={tab}
					theme={theme}
					site={state.site}
					viewSwitch={viewSwitch}
					onUpdateTab={onUpdateTab}
					onLeave={leave}
					onPathChange={setPath}
					canDesign={!!onDesignPick}
					viewportPreset={viewportPreset}
					onViewportPresetChange={setViewportPreset}
				/>
			);
		const notice = state.fallback && FALLBACK_NOTICE[state.fallback];
		return (
			<RemoteBrowserTabView
				{...props}
				tab={streamTab}
				onUpdateTab={updateStreamTab}
				ref={ref}
				viewportPreset={viewportPreset}
				onViewportPresetChange={setViewportPreset}
				viewSwitch={STREAM_ONLY.includes(state.fallback) ? undefined : viewSwitch}
				notice={notice && <BrowserViewNotice theme={theme}>{notice}</BrowserViewNotice>}
			/>
		);
	}
);
