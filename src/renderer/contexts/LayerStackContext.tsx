import React, { createContext, useContext, useEffect, useMemo, ReactNode } from 'react';
import { useLayerStack as useLayerStackHook, type LayerStackAPI } from '../hooks/ui/useLayerStack';
import { useLayerSwipeDismiss } from '../hooks/ui/useLayerSwipeDismiss';
import { registerDismissTopLayer } from '../services/interfaceNavigation';
import type { Layer } from '../types/layer';
import { trapTabKey } from '../utils/focusTrap';
import { isImeComposing } from '../utils/ime';
import { registerLayerIdReader } from '../services/layerPresence';

// Create contexts with null as default (will throw if used outside provider)
const LayerStackContext = createContext<LayerStackAPI | null>(null);
const LayerCountContext = createContext<number | null>(null);
const LayerSnapshotContext = createContext<readonly Layer[] | null>(null);

interface LayerStackProviderProps {
	children: ReactNode;
}

/**
 * LayerStackProvider - Provides global layer stack management and Escape handling
 *
 * This provider creates a centralized layer stack that manages all modals, overlays,
 * and search interfaces. It automatically handles Escape key presses by delegating
 * to the topmost layer's onEscape handler, and keeps Tab inside the topmost layer
 * when its focusTrap is 'strict'.
 *
 * Usage:
 * Wrap your entire app in this provider:
 * <LayerStackProvider>
 *   <App />
 * </LayerStackProvider>
 */
export function LayerStackProvider({ children }: LayerStackProviderProps) {
	const layerStack = useLayerStackHook();

	// Global Escape and Tab handlers - both act for the top layer
	// We use a ref to always have access to the latest layerStack methods
	const layerStackRef = React.useRef(layerStack);
	layerStackRef.current = layerStack;

	useEffect(() => {
		const handleEscape = (e: KeyboardEvent) => {
			if (e.key === 'Escape' && !isImeComposing(e)) {
				const stack = layerStackRef.current;
				const topLayer = stack.getTopLayer();
				if (topLayer) {
					// Prevent default Escape behavior and stop propagation
					e.preventDefault();
					e.stopPropagation();

					// Close the top layer (async but we don't need to await here since
					// we've already prevented default - the modal will close asynchronously)
					void stack.closeTopLayer();
				}
			}
		};

		const strictContainer = (e: KeyboardEvent): HTMLElement | null => {
			if (e.key !== 'Tab' || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return null;
			const topLayer = layerStackRef.current.getTopLayer();
			return topLayer?.focusTrap === 'strict' ? (topLayer.containerRef?.current ?? null) : null;
		};

		// Focus behind the dialog: take the key first, or whatever holds focus back
		// there answers it (the composer's Tab changes mode).
		const pullTabIn = (e: KeyboardEvent) => {
			const container = strictContainer(e);
			if (!container || container.contains(document.activeElement)) return;
			trapTabKey(e, container);
			e.stopPropagation();
		};

		// Focus inside it: go last, so a control that uses Tab itself (a suggestion
		// list, an editor) has already claimed it.
		const wrapTab = (e: KeyboardEvent) => {
			const container = strictContainer(e);
			if (container) trapTabKey(e, container);
		};

		// Use capture phase to handle Escape before it reaches child components
		window.addEventListener('keydown', handleEscape, { capture: true });
		window.addEventListener('keydown', pullTabIn, { capture: true });
		window.addEventListener('keydown', wrapTab);

		return () => {
			window.removeEventListener('keydown', handleEscape, { capture: true });
			window.removeEventListener('keydown', pullTabIn, { capture: true });
			window.removeEventListener('keydown', wrapTab);
		};
	}, []); // Empty deps - handler uses ref to get latest stack

	useEffect(() => {
		registerLayerIdReader(() => layerStackRef.current.getLayers().map((layer) => layer.id));
		return () => registerLayerIdReader(null);
	}, []);

	// Phones have no Escape key: a swipe down from the top of the screen closes
	// the top layer through the same path. Inert everywhere else (see the hook).
	const swipeDismissApi = useMemo(
		() => ({
			hasTopLayer: () => !!layerStackRef.current.getTopLayer(),
			closeTopLayer: () => layerStackRef.current.closeTopLayer(),
		}),
		[]
	);
	useLayerSwipeDismiss(swipeDismissApi);

	// `maestro-cli nav dismiss` and a spoken "close that" press Escape on the top
	// modal through the same path, from outside the React tree.
	useEffect(() => {
		registerDismissTopLayer(() => layerStackRef.current.closeTopLayer({ skipPassive: true }));
		return () => registerDismissTopLayer(null);
	}, []);

	const {
		registerLayer,
		unregisterLayer,
		updateLayerHandler,
		getTopLayer,
		closeTopLayer,
		getLayers,
		hasOpenLayers,
		hasOpenModal,
		layerCount,
		layers,
	} = layerStack;

	// Stabilize the main context value WITHOUT depending on `layerCount` so
	// opening/closing any modal never invalidates every `useLayerStack()`
	// consumer across the app tree. Callers needing reactive open/closed
	// state subscribe via `useLayerCount()` or `useLayerSnapshot()`.
	const stableLayerStack = useMemo<LayerStackAPI>(
		() => ({
			registerLayer,
			unregisterLayer,
			updateLayerHandler,
			getTopLayer,
			closeTopLayer,
			getLayers,
			hasOpenLayers,
			hasOpenModal,
			get layerCount() {
				return layerStackRef.current.layerCount;
			},
			get layers() {
				return layerStackRef.current.layers;
			},
		}),
		[
			registerLayer,
			unregisterLayer,
			updateLayerHandler,
			getTopLayer,
			closeTopLayer,
			getLayers,
			hasOpenLayers,
			hasOpenModal,
		]
	);

	return (
		<LayerStackContext.Provider value={stableLayerStack}>
			<LayerCountContext.Provider value={layerCount}>
				<LayerSnapshotContext.Provider value={layers}>{children}</LayerSnapshotContext.Provider>
			</LayerCountContext.Provider>
		</LayerStackContext.Provider>
	);
}

/**
 * useLayerStack - Hook to access the layer stack API
 *
 * Must be used within a LayerStackProvider. Throws an error if used outside.
 *
 * @returns LayerStackAPI - Methods to register, unregister, and manage layers
 *
 * @example
 * const { registerLayer, unregisterLayer } = useLayerStack();
 *
 * useEffect(() => {
 *   const layerId = registerLayer({
 *     type: 'modal',
 *     priority: MODAL_PRIORITIES.SETTINGS,
 *     onEscape: () => setOpen(false),
 *     // ... other layer properties
 *   });
 *
 *   return () => unregisterLayer(layerId);
 * }, []);
 */
export function useLayerStack(): LayerStackAPI {
	const context = useContext(LayerStackContext);

	if (!context) {
		throw new Error('useLayerStack must be used within a LayerStackProvider');
	}

	return context;
}

/**
 * useLayerCount - Reactive hook to subscribe to the number of registered layers.
 *
 * Kept separate from `useLayerStack()` so registering/unregistering a modal only
 * re-renders consumers that explicitly need reactive layer count updates.
 */
export function useLayerCount(): number {
	const count = useContext(LayerCountContext);

	if (count === null) {
		throw new Error('useLayerCount must be used within a LayerStackProvider');
	}

	return count;
}

/**
 * useLayerSnapshot - Reactive hook to subscribe to the ordered layer stack snapshot.
 *
 * Updates on layer registration, unregistration, and simultaneous swaps without
 * invalidating stable `useLayerStack()` consumers across the rest of the app tree.
 */
export function useLayerSnapshot(): readonly Layer[] {
	const layers = useContext(LayerSnapshotContext);

	if (layers === null) {
		throw new Error('useLayerSnapshot must be used within a LayerStackProvider');
	}

	return layers;
}

/**
 * useHasOpenModal - Reactive boolean matching `useLayerStack().hasOpenModal()`.
 *
 * Subscribes only consumers that render conditionally on modal visibility without
 * re-rendering stable `useLayerStack()` callers across the rest of the app tree.
 */
export function useHasOpenModal(): boolean {
	const layers = useLayerSnapshot();
	return layers.some(
		(layer) =>
			layer.type === 'modal' && layer.blocksLowerLayers && layer.blocksAppShortcuts !== false
	);
}
