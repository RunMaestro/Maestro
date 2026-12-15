import React, { Component, Suspense, createContext, forwardRef, lazy, useContext } from 'react';
import { isBridgeTransportReady, WEB_BRIDGE_STATE_EVENT } from '../../shared/bridgeError';

const RetryGenerationContext = createContext(0);

/**
 * Create a `React.lazy()` wrapper that allocates a fresh dynamic import promise
 * whenever a surrounding `LazyBoundary` increments its retry generation (e.g.
 * after an offline chunk-load rejection recovers on reconnect).
 */
export function createRetryableLazy<P extends object, R = unknown>(
	loader: () => Promise<{ default: React.ComponentType<P> }>
) {
	let cachedGen = -1;
	let cachedComp: React.LazyExoticComponent<React.ComponentType<any>> | null = null;

	const RetryableLazyComponent = forwardRef<R, P>((props, ref) => {
		const generation = useContext(RetryGenerationContext);
		if (!cachedComp || cachedGen !== generation) {
			cachedGen = generation;
			cachedComp = lazy(loader);
		}
		const Comp = cachedComp;
		return <Comp {...props} ref={ref} />;
	});
	RetryableLazyComponent.displayName = 'RetryableLazy';
	return RetryableLazyComponent;
}

interface LazyBoundaryProps {
	fallback?: React.ReactNode;
	errorFallback?: React.ReactNode | ((retry: () => void) => React.ReactNode);
	children: React.ReactNode;
}

interface LazyBoundaryState {
	hasError: boolean;
	retryGeneration: number;
}

/**
 * Isolated ErrorBoundary + Suspense wrapper for lazy-loaded modals, overlays,
 * and secondary views. Wrapping each lazy surface individually ensures:
 * - A chunk load failure stays contained instead of crashing the whole app.
 * - Opening one lazy modal never suspends/unmounts an already-open sibling.
 * - Offline chunk load failures automatically retry with a fresh dynamic import
 *   once connectivity returns.
 */
export class LazyBoundary extends Component<LazyBoundaryProps, LazyBoundaryState> {
	state: LazyBoundaryState = { hasError: false, retryGeneration: 0 };
	private listeningForReconnect = false;

	static getDerivedStateFromError(): Partial<LazyBoundaryState> {
		return { hasError: true };
	}

	private handleRetry = (): void => {
		this.detachReconnectListeners();
		this.setState((prev) => ({
			hasError: false,
			retryGeneration: prev.retryGeneration + 1,
		}));
	};

	private handleReconnect = (): void => {
		if (!this.state.hasError) return;
		if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
		if (!isBridgeTransportReady()) return;
		this.handleRetry();
	};

	private attachReconnectListeners(): void {
		if (this.listeningForReconnect || typeof window === 'undefined') return;
		this.listeningForReconnect = true;
		window.addEventListener('online', this.handleReconnect);
		window.addEventListener(WEB_BRIDGE_STATE_EVENT, this.handleReconnect);
	}

	private detachReconnectListeners(): void {
		if (!this.listeningForReconnect || typeof window === 'undefined') return;
		this.listeningForReconnect = false;
		window.removeEventListener('online', this.handleReconnect);
		window.removeEventListener(WEB_BRIDGE_STATE_EVENT, this.handleReconnect);
	}

	componentDidMount(): void {
		if (this.state.hasError) {
			this.attachReconnectListeners();
		}
	}

	componentDidCatch(): void {
		this.attachReconnectListeners();
	}

	componentDidUpdate(_prevProps: LazyBoundaryProps, prevState: LazyBoundaryState): void {
		if (this.state.hasError && !prevState.hasError) {
			this.attachReconnectListeners();
		} else if (!this.state.hasError && prevState.hasError) {
			this.detachReconnectListeners();
		}
	}

	componentWillUnmount(): void {
		this.detachReconnectListeners();
	}

	render() {
		if (this.state.hasError) {
			if (typeof this.props.errorFallback === 'function') {
				return this.props.errorFallback(this.handleRetry);
			}
			return this.props.errorFallback ?? null;
		}
		return (
			<RetryGenerationContext.Provider value={this.state.retryGeneration}>
				<Suspense fallback={this.props.fallback ?? null}>{this.props.children}</Suspense>
			</RetryGenerationContext.Provider>
		);
	}
}
