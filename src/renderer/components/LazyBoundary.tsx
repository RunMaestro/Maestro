import React, { Component, Suspense } from 'react';

interface LazyBoundaryProps {
	fallback?: React.ReactNode;
	errorFallback?: React.ReactNode;
	children: React.ReactNode;
}

interface LazyBoundaryState {
	hasError: boolean;
}

/**
 * Isolated ErrorBoundary + Suspense wrapper for lazy-loaded modals, overlays,
 * and secondary views. Wrapping each lazy surface individually ensures:
 * - A chunk load failure stays contained instead of crashing the whole app.
 * - Opening one lazy modal never suspends/unmounts an already-open sibling.
 */
export class LazyBoundary extends Component<LazyBoundaryProps, LazyBoundaryState> {
	state: LazyBoundaryState = { hasError: false };

	static getDerivedStateFromError(): LazyBoundaryState {
		return { hasError: true };
	}

	render() {
		if (this.state.hasError) {
			return this.props.errorFallback ?? null;
		}
		return <Suspense fallback={this.props.fallback ?? null}>{this.props.children}</Suspense>;
	}
}
