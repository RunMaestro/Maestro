// IMPORTANT: wdyr must be imported BEFORE React
import './wdyr';
import React, { lazy, Suspense } from 'react';
import ReactDOM from 'react-dom/client';
import * as Sentry from '@sentry/electron/renderer';
import { shouldDropSentryEvent } from '../shared/sentryFilters';
import { isExpectedBridgeError } from '../shared/bridgeError';
import { sentryUserForInstallation } from '../shared/sentryContext';
import MaestroConsole from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LayerStackProvider } from './contexts/LayerStackContext';
import { WizardProvider } from './components/Wizard/WizardContext';
import { logger } from './utils/logger';
import { startUserLocalModelsSync } from './services/userLocalModels';
import { installMotionPause } from './utils/motionPause';
import './index.css';
// Encore Feature `studio`: every rule is scoped to html[data-studio], inert while off.
import './studio.css';

const FLOATING_WIDGET_QUERY_PARAM = 'floatingWidget';
const AudioHostRoot = lazy(() =>
	import('./acappella-audio').then((m) => ({ default: m.AudioHostRoot }))
);
const CadenzaHudRoot = lazy(() =>
	import('./cadenzaHud').then((m) => ({ default: m.CadenzaHudRoot }))
);
const QuickChatRoot = lazy(() =>
	import('./quickChat/QuickChatRoot').then((m) => ({ default: m.QuickChatRoot }))
);
const FloatingWidgetRoot = lazy(() =>
	import('./floatingWidget/FloatingWidgetRoot').then((m) => ({ default: m.FloatingWidgetRoot }))
);

// Initialize Sentry for renderer process
// Uses IPCMode.Classic in main process to avoid "sentry-ipc://" protocol conflicts
// See: https://github.com/getsentry/sentry-electron/issues/661
const isDevelopment = process.env.NODE_ENV === 'development';

// Check crash reporting setting - default to enabled
// This mirrors the main process check for consistency
const initSentry = async () => {
	try {
		const crashReportingEnabled =
			(await window.maestro?.settings?.get('crashReportingEnabled')) ?? true;
		// __CRASH_REPORTING_BUILD__ is false in any build from source. The main process
		// holds the DSN and the renderer reports through it over Classic IPC, so an
		// un-provisioned build already has nowhere to send events - this check just makes
		// that explicit instead of relying on the IPC channel being absent.
		if (crashReportingEnabled && !isDevelopment && __CRASH_REPORTING_BUILD__) {
			// The install GUID main generates on first run. It becomes `user.id` so
			// Sentry counts affected installs (its Users column was always 0); main
			// sets the same id, this keeps the renderer's own scope in agreement. A
			// failed read only costs the id, never crash reporting itself.
			const installationId = await Promise.resolve(
				window.maestro?.settings?.get('installationId')
			).catch(() => undefined);
			Sentry.init({
				// Set release version for filtering errors by app version
				release: __APP_VERSION__,
				initialScope: {
					user: sentryUserForInstallation(
						typeof installationId === 'string' ? installationId : undefined
					),
				},
				// Only send errors, not performance data
				tracesSampleRate: 0,
				// PERF: drop console breadcrumbs. Sentry's default Breadcrumbs
				// integration wraps every console.* to capture a breadcrumb, and a
				// field trace showed that wrapper (addConsoleBreadcrumb) as the single
				// largest JS CPU consumer. We already retain console output via our own
				// logger, file logs, and the LogViewer, so nothing diagnostic is lost;
				// exception/crash reporting is unaffected.
				beforeBreadcrumb(breadcrumb) {
					return breadcrumb.category === 'console' ? null : breadcrumb;
				},
				// Filter out sensitive data + unfixable OS / Chromium / user-env noise.
				// See src/shared/sentryFilters.ts for the full classification.
				beforeSend(event) {
					if (shouldDropSentryEvent(event)) {
						return null;
					}
					if (event.user) {
						delete event.user.ip_address;
						delete event.user.email;
					}
					return event;
				},
			});
			// Tag release channel (rc vs stable) based on version string
			Sentry.setTag('channel', __APP_VERSION__.includes('-RC') ? 'rc' : 'stable');
		}
	} catch {
		// Settings not available yet, Sentry will be initialized by main process
	}
};
initSentry();

// Set up global error handlers for uncaught exceptions in renderer process
window.addEventListener('error', (event: ErrorEvent) => {
	if (isExpectedBridgeError(event.error ?? event.message)) {
		event.preventDefault();
		return;
	}
	logger.error(`Uncaught Error: ${event.message}`, 'UncaughtError', {
		filename: event.filename,
		lineno: event.lineno,
		colno: event.colno,
		error: event.error?.stack || String(event.error),
	});
	// Report to Sentry
	if (event.error) {
		Sentry.captureException(event.error, {
			extra: {
				filename: event.filename,
				lineno: event.lineno,
				colno: event.colno,
			},
		});
	}
	// Prevent default browser error handling
	event.preventDefault();
});

window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
	if (isExpectedBridgeError(event.reason)) {
		event.preventDefault();
		return;
	}
	logger.error(
		`Unhandled Promise Rejection: ${event.reason?.message || String(event.reason)}`,
		'UnhandledRejection',
		{
			reason: event.reason,
			stack: event.reason?.stack,
		}
	);
	// Report to Sentry
	Sentry.captureException(event.reason || new Error('Unhandled Promise Rejection'), {
		extra: {
			type: 'unhandledrejection',
		},
	});
	// Prevent default browser error handling
	event.preventDefault();
});

// HUD mode: the main process loads this same bundle into a transparent,
// always-on-top child window with `?cadenzaHud`. Render just the floating
// cadenza cards - no app chrome, no providers the cards don't need.
const isCadenzaHud = new URLSearchParams(window.location.search).has('cadenzaHud');
// Quick Chat mode: the hotkey-summoned floating chat window, loaded with
// `?quickChat`. Renders only the chat view; the conversation runs in the app
// window that owns the agent.
const isQuickChat = new URLSearchParams(window.location.search).has('quickChat');
// Floating widget mode: a desktop-level widget window (the Throughput Gauge,
// the media player), loaded with `?floatingWidget=<id>`. Renders only that
// widget's card; FloatingWidgetRoot refuses an id it does not know.
const isFloatingWidget = new URLSearchParams(window.location.search).has(
	FLOATING_WIDGET_QUERY_PARAM
);

// Audio host mode: A Cappella's hidden window (src/main/acappella/audio-host-window.ts)
// loads this bundle with `?acappellaAudio` purely to own an AudioContext, the
// mic capture graph, and TTS playback. It renders nothing and must never mount
// the app - a second full renderer would duplicate every store and listener.
const isAcappellaAudioHost = new URLSearchParams(window.location.search).has('acappellaAudio');

if (isAcappellaAudioHost) {
	// The window is never painted, but drop the static splash anyway so anything
	// that does force it visible (devtools, a stray show()) shows an empty page.
	document.getElementById('initial-splash')?.remove();
	// Renders null and owns the mic/AudioContext; no chrome, no providers.
	ReactDOM.createRoot(document.getElementById('root')!).render(
		<React.StrictMode>
			<ErrorBoundary>
				<Suspense fallback={null}>
					<AudioHostRoot />
				</Suspense>
			</ErrorBoundary>
		</React.StrictMode>
	);
} else if (isFloatingWidget) {
	document.documentElement.classList.add('floating-widget-window');
	document.body.classList.add('floating-widget-window');
	document.getElementById('initial-splash')?.remove();
	ReactDOM.createRoot(document.getElementById('root')!).render(
		<React.StrictMode>
			<ErrorBoundary>
				<Suspense fallback={null}>
					<FloatingWidgetRoot />
				</Suspense>
			</ErrorBoundary>
		</React.StrictMode>
	);
} else if (isQuickChat) {
	document.documentElement.classList.add('quick-chat-window');
	document.body.classList.add('quick-chat-window');
	document.getElementById('initial-splash')?.remove();
	ReactDOM.createRoot(document.getElementById('root')!).render(
		<React.StrictMode>
			<ErrorBoundary>
				<Suspense fallback={null}>
					<QuickChatRoot />
				</Suspense>
			</ErrorBoundary>
		</React.StrictMode>
	);
} else if (isCadenzaHud) {
	document.documentElement.classList.add('cadenza-hud');
	document.body.classList.add('cadenza-hud');
	// The static loading splash (index.html) is hidden by the full App on ready,
	// which never mounts in HUD mode - remove it so the window is transparent.
	document.getElementById('initial-splash')?.remove();
	ReactDOM.createRoot(document.getElementById('root')!).render(
		<React.StrictMode>
			<ErrorBoundary>
				<Suspense fallback={null}>
					<CadenzaHudRoot />
				</Suspense>
			</ErrorBoundary>
		</React.StrictMode>
	);
} else {
	// The models the user added from Hugging Face join this window's catalog.
	startUserLocalModelsSync();
	// App windows only: floating widgets are meant to be watched unfocused.
	installMotionPause(window);
	ReactDOM.createRoot(document.getElementById('root')!).render(
		<React.StrictMode>
			<ErrorBoundary>
				<LayerStackProvider>
					<WizardProvider>
						<Suspense fallback={null}>
							<MaestroConsole />
						</Suspense>
					</WizardProvider>
				</LayerStackProvider>
			</ErrorBoundary>
		</React.StrictMode>
	);
}
