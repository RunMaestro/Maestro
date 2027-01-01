import { forwardRef } from 'react';
import type { LiveSiteFallback } from '../../hooks/browser/useLiveSite';
import { useLiveSite } from '../../hooks/browser/useLiveSite';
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
		'Streaming: you opened Maestro through a tunnel or a proxy. Choose Live to give this dev site a temporary public address of its own, which only this browser can open.',
	starting:
		'Opening a temporary public address for this dev site, which only this browser can open. This can take a few minutes. Choose Stream to cancel.',
	'no-address':
		'Streaming: the host could not open a public address for this dev site. It needs cloudflared and an internet connection, and Cloudflare refuses new addresses for a while after many. Try Live again later.',
	'address-timeout':
		'Streaming: Cloudflare did not publish the address of this dev site in time. Choose Live to try again.',
	'public-unreachable':
		'Streaming: this device could not open the public address of the dev site. Choose Live to try again.',
	blocked:
		'Streaming: this browser did not keep the cookie that a live page needs over a tunnel. In Safari, that takes version 26.2 or later.',
	maestro: "Streaming: this address is Maestro's own.",
	unreachable:
		'Streaming: this device cannot open the live page. A firewall may block it, or the browser does not trust the HTTPS certificate of Maestro.',
	failed: 'Streaming: the host could not open a live page.',
};

/** Live cannot work for these, so there is nothing to choose. */
const STREAM_ONLY: (LiveSiteFallback | null)[] = [null, 'away', 'incognito', 'other-machine'];

/** A browser tab in the browser client: a dev site on the host live, everything else streamed. */
export const WebBrowserTabView = forwardRef<BrowserTabViewHandle, RemoteBrowserTabViewProps>(
	function WebBrowserTabView(props, ref) {
		const { tab, theme, onUpdateTab, onDesignPick } = props;
		const {
			state,
			streamTab,
			updateStreamTab,
			showLive,
			showStream,
			block,
			reopen,
			leave,
			setPath,
		} = useLiveSite({ tab, onUpdateTab });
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
					onBlocked={block}
					onReopen={reopen}
					onStream={showStream}
					canDesign={!!onDesignPick}
				/>
			);
		const notice = state.fallback && FALLBACK_NOTICE[state.fallback];
		return (
			<RemoteBrowserTabView
				{...props}
				tab={streamTab}
				onUpdateTab={updateStreamTab}
				ref={ref}
				viewSwitch={STREAM_ONLY.includes(state.fallback) ? undefined : viewSwitch}
				notice={notice && <BrowserViewNotice theme={theme}>{notice}</BrowserViewNotice>}
			/>
		);
	}
);
