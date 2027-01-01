import { ipcRenderer } from 'electron';
import { bindInvoke, subscribeIpc } from './ipc-helpers';
import type {
	BrowserRelayTarget,
	BrowserRelayView,
	BrowserRelayViewport,
	BrowserRelayFrame,
	BrowserRelayInput,
	BrowserRelayAction,
	BrowserRelayRequest,
	BrowserRelayHostResult,
} from '../../shared/browserRelay';
import type {
	BrowserPageState,
	BrowserPageEvent,
	BrowserPageAction,
	BrowserTabCreationOptions,
	BrowserTabCreateRequest,
} from '../../shared/browserPage';
import type { BrowserTab } from '../../shared/browserPage';
import type { LiveSiteOpenRequest, LiveSiteOpenResult } from '../../shared/liveSite';

export interface BrowserSessionApi {
	createTab: (sessionId: string, options?: BrowserTabCreationOptions) => Promise<BrowserTab>;
	onCreateTabRequest: (callback: (request: BrowserTabCreateRequest) => void) => () => void;
	clearSessionData: (partition: string) => Promise<{ ok: boolean; error?: string }>;
	relayOpen: (target: BrowserRelayTarget, viewport: BrowserRelayViewport) => Promise<string>;
	relayFrame: (
		leaseId: string,
		view: BrowserRelayView,
		lastFrameRevision?: number
	) => Promise<BrowserRelayFrame>;
	relayInput: (leaseId: string, input: BrowserRelayInput) => Promise<void>;
	relayAction: (leaseId: string, action: BrowserRelayAction) => Promise<unknown>;
	relayClose: (leaseId: string) => Promise<void>;
	liveOpen: (
		target: BrowserRelayTarget,
		request: LiveSiteOpenRequest
	) => Promise<LiveSiteOpenResult>;
	liveClose: (id: string) => Promise<void>;
	relayReady: (ready: boolean) => Promise<void>;
	onRelayRequest: (callback: (request: BrowserRelayRequest) => void) => () => void;
	relayRespond: (requestId: string, result: BrowserRelayHostResult) => void;
	pageOpen: (
		target: BrowserRelayTarget,
		viewId: string,
		viewport: BrowserRelayViewport
	) => Promise<BrowserPageState>;
	pageFrame: (
		target: BrowserRelayTarget,
		viewId: string,
		view: BrowserRelayView,
		lastFrameRevision?: number
	) => Promise<BrowserRelayFrame>;
	pageAction: (target: BrowserRelayTarget, action: BrowserPageAction) => Promise<unknown>;
	pageInput: (target: BrowserRelayTarget, input: BrowserRelayInput) => Promise<void>;
	pageFind: (
		target: BrowserRelayTarget,
		text: string,
		options?: { forward?: boolean; findNext?: boolean; matchCase?: boolean }
	) => number;
	pageSuspend: (target: BrowserRelayTarget, viewId: string) => Promise<void>;
	pageRelease: (target: BrowserRelayTarget, viewId: string) => Promise<void>;
	pageClose: (target: BrowserRelayTarget) => Promise<void>;
	onPageEvent: (callback: (event: BrowserPageEvent) => void) => () => void;
}

const invoke = bindInvoke('browser');

export function createBrowserSessionApi(): BrowserSessionApi {
	return {
		createTab: (sessionId, options = {}) =>
			ipcRenderer.invoke('browser:createTab', sessionId, options),
		onCreateTabRequest: (callback) => subscribeIpc('browser:createTabRequest', callback),
		clearSessionData: invoke('clearSessionData'),
		relayOpen: invoke('relayOpen'),
		relayFrame: invoke('relayFrame'),
		relayInput: invoke('relayInput'),
		relayAction: invoke('relayAction'),
		relayClose: invoke('relayClose'),
		liveOpen: invoke('liveOpen'),
		liveClose: invoke('liveClose'),
		relayReady: invoke('relayReady'),
		onRelayRequest: (callback) => subscribeIpc('browser:relayRequest', callback),
		relayRespond: (requestId, result) =>
			ipcRenderer.send('browser:relayResponse', requestId, result),
		pageOpen: invoke('pageOpen'),
		pageFrame: invoke('pageFrame'),
		pageAction: invoke('pageAction'),
		pageInput: invoke('pageInput'),
		pageFind: (target, text, options) => {
			const result = ipcRenderer.sendSync('browser:pageFind', target, text, options);
			if (!result.ok) throw new Error(result.error);
			return result.id;
		},
		pageSuspend: invoke('pageSuspend'),
		pageRelease: invoke('pageRelease'),
		pageClose: invoke('pageClose'),
		onPageEvent: (callback) => subscribeIpc('browser:pageEvent', callback),
	};
}
