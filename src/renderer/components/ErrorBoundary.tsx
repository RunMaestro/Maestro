import React, { Component, ReactNode } from 'react';
import { AlertTriangle, RefreshCw, Home } from 'lucide-react';
import { captureException } from '../utils/sentry';
import { logger } from '../utils/logger';
import {
	formatUserFacingBridgeError,
	isBridgeRecoverableReadError,
	isBridgeTransportReady,
	WEB_BRIDGE_STATE_EVENT,
} from '../../shared/bridgeError';

interface Props {
	children: ReactNode;
	fallbackComponent?: ReactNode;
	onReset?: () => void;
	/** Render a fallback bounded by its container instead of a full-viewport screen. */
	compact?: boolean;
	/** Wraps the default fallback, for a container that the failed child itself supplied. */
	fallbackFrame?: (fallback: ReactNode) => ReactNode;
}

interface State {
	hasError: boolean;
	error: Error | null;
	errorInfo: React.ErrorInfo | null;
}

/**
 * ErrorBoundary component catches JavaScript errors anywhere in the child component tree,
 * logs those errors, and displays a fallback UI instead of crashing the entire app.
 *
 * Usage:
 * ```tsx
 * <ErrorBoundary>
 *   <YourComponent />
 * </ErrorBoundary>
 * ```
 */
export class ErrorBoundary extends Component<Props, State> {
	constructor(props: Props) {
		super(props);
		this.state = {
			hasError: false,
			error: null,
			errorInfo: null,
		};
	}

	static getDerivedStateFromError(error: Error): State {
		// Update state so the next render will show the fallback UI
		return {
			hasError: true,
			error,
			errorInfo: null,
		};
	}

	private listeningForBridgeRecovery = false;

	private isAutoRecoverableError(error: Error | null): boolean {
		if (!error) return false;
		if (isBridgeRecoverableReadError(error)) return true;
		return /failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|unable to preload css/i.test(
			error.message || ''
		);
	}

	private handleBridgeRecovery = () => {
		if (
			this.state.hasError &&
			this.isAutoRecoverableError(this.state.error) &&
			(typeof navigator === 'undefined' || navigator.onLine !== false) &&
			isBridgeTransportReady()
		) {
			this.handleReset();
		}
	};

	componentDidUpdate(_prevProps: Props, prevState: State) {
		const needsRecoveryListener =
			this.state.hasError && this.isAutoRecoverableError(this.state.error);
		if (needsRecoveryListener && !this.listeningForBridgeRecovery) {
			this.listeningForBridgeRecovery = true;
			window.addEventListener(WEB_BRIDGE_STATE_EVENT, this.handleBridgeRecovery);
			window.addEventListener('online', this.handleBridgeRecovery);
		} else if (!needsRecoveryListener && this.listeningForBridgeRecovery) {
			this.listeningForBridgeRecovery = false;
			window.removeEventListener(WEB_BRIDGE_STATE_EVENT, this.handleBridgeRecovery);
			window.removeEventListener('online', this.handleBridgeRecovery);
		}
		if (prevState.hasError && !this.state.hasError && this.listeningForBridgeRecovery) {
			this.listeningForBridgeRecovery = false;
			window.removeEventListener(WEB_BRIDGE_STATE_EVENT, this.handleBridgeRecovery);
			window.removeEventListener('online', this.handleBridgeRecovery);
		}
	}

	componentWillUnmount() {
		if (this.listeningForBridgeRecovery) {
			this.listeningForBridgeRecovery = false;
			window.removeEventListener(WEB_BRIDGE_STATE_EVENT, this.handleBridgeRecovery);
			window.removeEventListener('online', this.handleBridgeRecovery);
		}
	}

	componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
		// Log error details to structured logger
		logger.error(`React Error Boundary: ${error.message}`, 'ErrorBoundary', {
			error: error.toString(),
			stack: error.stack,
			componentStack: errorInfo.componentStack,
		});

		// Report to Sentry via the central wrapper so expected bridge drops are filtered.
		captureException(error, {
			extra: {
				componentStack: errorInfo.componentStack,
			},
		});

		// Also log to console for debugging
		console.error('ErrorBoundary caught an error:', error, errorInfo);

		// Update state with error info
		this.setState({
			error,
			errorInfo,
		});
	}

	handleReset = () => {
		// Reset error state
		this.setState({
			hasError: false,
			error: null,
			errorInfo: null,
		});

		// Call optional reset handler
		if (this.props.onReset) {
			this.props.onReset();
		}
	};

	handleReload = () => {
		// Reload the entire app
		window.location.reload();
	};

	render() {
		if (this.state.hasError) {
			// If a custom fallback is provided, use it
			if (this.props.fallbackComponent) {
				return this.props.fallbackComponent;
			}

			// Default error UI
			const compact = Boolean(this.props.compact);
			const fallback = (
				<div
					data-error-boundary-layout={compact ? 'compact' : 'full'}
					className={
						compact
							? 'flex justify-center h-full w-full min-w-0 p-4 overflow-auto'
							: 'flex items-center justify-center min-h-screen p-6'
					}
					style={{
						backgroundColor: 'var(--bg-main, #111827)',
						color: 'var(--text-main, #f3f4f6)',
					}}
				>
					<div
						className={
							compact
								? // Auto margins, not `items-center`: a card taller than the panel must
									// still scroll from its top edge.
									'my-auto w-full max-w-full rounded-lg border shadow-lg p-4'
								: 'max-w-2xl w-full rounded-lg border shadow-xl p-8'
						}
						style={{
							backgroundColor: 'var(--bg-sidebar, #1f2937)',
							borderColor: 'var(--border, #374151)',
						}}
					>
						<div className={`flex items-start ${compact ? 'gap-3 mb-4' : 'gap-4 mb-6'}`}>
							<div
								data-testid="error-boundary-icon"
								className={`flex-shrink-0 rounded-lg ${compact ? 'p-2' : 'p-3'}`}
								style={{
									backgroundColor: 'color-mix(in srgb, var(--error, #ef4444) 14%, transparent)',
								}}
							>
								<AlertTriangle
									className={compact ? 'w-5 h-5' : 'w-8 h-8'}
									style={{ color: 'var(--error, #ef4444)' }}
								/>
							</div>
							<div className="flex-1 min-w-0">
								<h1
									className={compact ? 'text-base font-bold mb-1' : 'text-2xl font-bold mb-2'}
									style={{ color: 'var(--text-main, #f3f4f6)' }}
								>
									Something went wrong
								</h1>
								<p
									className={compact ? 'text-xs' : 'text-sm'}
									style={{ color: 'var(--text-dim, #9ca3af)' }}
								>
									An unexpected error occurred in the application. You can try to recover or reload
									the app.
								</p>
							</div>
						</div>

						{this.state.error && (
							<div className={compact ? 'mb-4' : 'mb-6'}>
								<h2
									className="text-sm font-semibold mb-2"
									style={{ color: 'var(--text-dim, #9ca3af)' }}
								>
									Error Details:
								</h2>
								<div
									className="rounded border p-3 overflow-auto max-h-40"
									style={{
										backgroundColor: 'var(--bg-main, #111827)',
										borderColor: 'var(--border, #374151)',
									}}
								>
									<pre
										className="text-xs font-mono whitespace-pre-wrap break-words"
										style={{ color: 'var(--text-main, #f3f4f6)' }}
									>
										{isBridgeRecoverableReadError(this.state.error)
											? formatUserFacingBridgeError(this.state.error, 'Connection interrupted.')
											: this.state.error.toString()}
									</pre>
								</div>
							</div>
						)}

						{this.state.errorInfo && (
							<details className={compact ? 'mb-4' : 'mb-6'}>
								<summary
									className="text-sm font-semibold cursor-pointer hover:opacity-100 opacity-80"
									style={{ color: 'var(--text-dim, #9ca3af)' }}
								>
									Component Stack Trace
								</summary>
								<div
									className="rounded border p-3 overflow-auto max-h-60 mt-2"
									style={{
										backgroundColor: 'var(--bg-main, #111827)',
										borderColor: 'var(--border, #374151)',
									}}
								>
									<pre
										className="text-xs font-mono whitespace-pre-wrap break-words"
										style={{ color: 'var(--text-dim, #9ca3af)' }}
									>
										{this.state.errorInfo.componentStack}
									</pre>
								</div>
							</details>
						)}

						<div className={`flex flex-wrap ${compact ? 'gap-2' : 'gap-3'}`}>
							<button
								type="button"
								onClick={this.handleReset}
								className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-opacity hover:opacity-90"
								style={{
									backgroundColor: 'var(--accent-color, #2563eb)',
									color: 'var(--accent-fg, #ffffff)',
								}}
							>
								<RefreshCw className="w-4 h-4" />
								Try Again
							</button>
							<button
								type="button"
								onClick={this.handleReload}
								className="flex items-center gap-2 px-4 py-2 rounded-lg border text-sm font-medium transition-colors hover:bg-[var(--bg-hover-wash)]"
								style={{
									backgroundColor: 'var(--bg-activity, #374151)',
									borderColor: 'var(--border, #4b5563)',
									color: 'var(--text-main, #f3f4f6)',
								}}
							>
								<Home className="w-4 h-4" />
								Reload App
							</button>
						</div>
					</div>
				</div>
			);
			return this.props.fallbackFrame ? this.props.fallbackFrame(fallback) : fallback;
		}

		return this.props.children;
	}
}
