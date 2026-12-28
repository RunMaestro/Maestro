/**
 * Sentry utilities for error reporting in the renderer process.
 *
 * Thin wrapper around @sentry/electron/renderer to provide consistent
 * named exports matching the main-process wrapper (src/main/utils/sentry.ts).
 *
 * The SDK itself is lazily imported by `initSentry()` in `main.tsx` only when
 * crash reporting is enabled in a provisioned production build, keeping
 * `@sentry/electron/renderer` off the eager cold-start path. Before `initSentry`
 * wires the SDK (or when crash reporting is disabled), calls are safe no-ops -
 * matching the uninitialized SDK's prior behavior.
 */

import type { SeverityLevel } from '@sentry/electron/renderer';
import { isExpectedBridgeError } from '../../shared/bridgeError';

export interface RendererSentrySdk {
	captureException: (
		error: Error | unknown,
		captureContext?: {
			level?: SeverityLevel;
			tags?: Record<string, string>;
			extra?: Record<string, unknown>;
		}
	) => unknown;
	captureMessage: (
		message: string,
		captureContext?: { level?: SeverityLevel; extra?: Record<string, unknown> }
	) => unknown;
}

export interface RendererSentryInitSdk extends RendererSentrySdk {
	init: (options: Record<string, unknown>) => unknown;
	setTag: (key: string, value: string) => unknown;
}

export interface InitRendererSentryOptions {
	isWebDesktop: boolean;
	isDevelopment: boolean;
	crashReportingBuild: boolean;
	appVersion: string;
	getSetting?: (key: string) => Promise<unknown> | unknown;
	loadSdk: () => Promise<RendererSentryInitSdk>;
	buildDesktopInitOptions: (installationId: string | undefined) => Record<string, unknown>;
}

let sentrySdk: RendererSentrySdk | null = null;

/**
 * Wire the lazily loaded `@sentry/electron/renderer` module (or the web-desktop
 * browser logger shim) once `initRendererSentry()` determines reporting is active.
 * Pass `null` to reset (tests).
 */
export function setSentrySdk(sdk: RendererSentrySdk | null): void {
	sentrySdk = sdk;
}

/**
 * Bootstrap renderer Sentry reporting:
 * - In web-desktop (`isWebDesktop === true`), `@sentry/electron/renderer` is
 *   aliased to the browser-safe logger shim (`src/web-desktop/sentry-shim.ts`).
 *   Wire it independently of `crashReportingBuild` and `isDevelopment` so
 *   wrapper reports always reach the web logger.
 * - In Electron desktop, dynamically import `@sentry/electron/renderer` only
 *   when `crashReportingEnabled` is true in a provisioned production build,
 *   keeping the SDK off the cold-start path.
 */
export async function initRendererSentry(options: InitRendererSentryOptions): Promise<boolean> {
	const channel = options.appVersion.includes('-RC') ? 'rc' : 'stable';
	if (options.isWebDesktop) {
		const Sentry = await options.loadSdk();
		Sentry.setTag('channel', channel);
		setSentrySdk(Sentry);
		return true;
	}
	const crashReportingEnabled =
		(await Promise.resolve(options.getSetting?.('crashReportingEnabled'))) ?? true;
	if (crashReportingEnabled !== true || options.isDevelopment || !options.crashReportingBuild) {
		return false;
	}
	const [Sentry, installationId] = await Promise.all([
		options.loadSdk(),
		Promise.resolve(options.getSetting?.('installationId')).catch(() => undefined),
	]);
	Sentry.init(
		options.buildDesktopInitOptions(typeof installationId === 'string' ? installationId : undefined)
	);
	Sentry.setTag('channel', channel);
	setSentrySdk(Sentry);
	return true;
}

/**
 * Reports an exception to Sentry from the renderer process.
 *
 * @param error - The error to report
 * @param captureContext - Optional Sentry capture context (e.g. { extra: { key: value } })
 */
export function captureException(
	error: Error | unknown,
	captureContext?: {
		level?: SeverityLevel;
		tags?: Record<string, string>;
		extra?: Record<string, unknown>;
	}
): void {
	if (!isExpectedBridgeError(error)) sentrySdk?.captureException(error, captureContext);
}

/**
 * Reports a message to Sentry from the renderer process.
 *
 * @param message - The message to report
 * @param captureContext - Optional Sentry capture context (e.g. { level: 'warning', extra: { key: value } })
 */
export function captureMessage(
	message: string,
	captureContext?: { level?: SeverityLevel; extra?: Record<string, unknown> }
): void {
	if (!isExpectedBridgeError(message)) sentrySdk?.captureMessage(message, captureContext);
}
