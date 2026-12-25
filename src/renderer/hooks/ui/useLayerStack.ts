/**
 * Layer Stack Management Hook
 *
 * This hook provides the core layer stack management functionality:
 * - Register/unregister layers dynamically
 * - Maintain priority-sorted stack
 * - Handle Escape key delegation to top layer
 * - Update handlers without re-registration (performance optimization)
 */

import { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import { Layer, LayerInput } from '../../types/layer';
import { generateId } from '../../utils/ids';
import { logger } from '../../utils/logger';

/**
 * Extend Window interface for debug API
 */
declare global {
	interface Window {
		__MAESTRO_DEBUG__?: {
			layers?: {
				list: () => void;
				top: () => void;
				simulate: {
					escape: () => void;
					closeAll: () => void;
				};
			};
		};
	}
}

/**
 * API for managing the layer stack
 */
export interface LayerStackAPI {
	/**
	 * Register a new layer in the stack
	 * @param layer - Layer configuration (without id)
	 * @returns Unique layer id
	 */
	registerLayer: (layer: LayerInput) => string;

	/**
	 * Remove a layer from the stack
	 * @param id - Layer id returned from registerLayer
	 */
	unregisterLayer: (id: string) => void;

	/**
	 * Update the Escape handler for an existing layer without re-registering
	 * This is a performance optimization to avoid re-sorting the stack
	 * @param id - Layer id
	 * @param handler - New Escape handler function
	 */
	updateLayerHandler: (id: string, handler: () => void) => void;

	/**
	 * Get the topmost layer in the stack
	 * @returns Top layer or undefined if stack is empty
	 */
	getTopLayer: () => Layer | undefined;

	/**
	 * Close the topmost layer by calling its Escape handler
	 * Respects onBeforeClose for modals
	 *
	 * `skipPassive` closes the topmost layer that owns the keyboard instead,
	 * passing over panels that declared `blocksAppShortcuts: false` (the Voice
	 * HUD): a spoken "close that" means the modal, never the surface listening.
	 * @returns true if layer was closed, false if close was prevented
	 */
	closeTopLayer: (options?: { skipPassive?: boolean }) => Promise<boolean>;

	/**
	 * Get all layers in priority order (highest priority last)
	 * @returns Array of all registered layers
	 */
	getLayers: () => Layer[];

	/**
	 * Check if any shortcut-blocking layer is currently open
	 *
	 * Layers that declared `blocksAppShortcuts: false` are skipped - they are
	 * passive panels that happen to be stacked, not surfaces that own the
	 * keyboard. For the structural "is anything stacked?" question use
	 * `layerCount`.
	 *
	 * @returns true if at least one such layer is registered
	 */
	hasOpenLayers: () => boolean;

	/**
	 * Check if any true modal (not overlay) is currently open
	 * Modals block ALL shortcuts, overlays allow some navigation shortcuts
	 *
	 * A modal-type layer that declared `blocksLowerLayers: false` (a dropdown, a
	 * docked search bar, a floating panel) is NOT a true modal: it said it does
	 * not block what is under it, so it must not silently block the keyboard
	 * either. Those fall through to the caller's overlay handling.
	 *
	 * @returns true if at least one true modal layer is registered
	 */
	hasOpenModal: () => boolean;

	/**
	 * Get the current layer count
	 * @returns Number of registered layers
	 */
	layerCount: number;

	/**
	 * Current ordered layer snapshot (reactive state for provider).
	 */
	layers: readonly Layer[];
}

/**
 * Does this layer suppress the app's global shortcuts while it is open?
 *
 * The flag is optional, so an undefined value means "yes" - every layer written
 * before passive panels existed keeps its old behavior, and only a surface that
 * explicitly opts out becomes transparent to the keyboard.
 */
function blocksAppShortcuts(layer: Layer): boolean {
	return layer.blocksAppShortcuts !== false;
}

/**
 * Hook that manages the layer stack
 * Should be used once at the root level via LayerStackContext
 */
export function useLayerStack(): LayerStackAPI {
	// State for all registered layers, sorted by priority
	const [layers, setLayers] = useState<Layer[]>([]);

	// Mirror layers in a ref so read/close callbacks keep stable identities
	// across modal open/close transitions and never invalidate LayerStackContext.
	const layersRef = useRef<Layer[]>(layers);
	layersRef.current = layers;

	// Ref map to store handler functions without triggering re-renders
	// Key: layer id, Value: current Escape handler
	const handlerRefs = useRef<Map<string, () => void>>(new Map());

	// What had keyboard focus when each layer opened.
	// Key: layer id, Value: the element to hand the caret back to on close.
	const focusOriginRefs = useRef<Map<string, HTMLElement>>(new Map());

	// The origin of the layer that closed most recently, kept alive for one
	// macrotask so a surface opened BY a closing surface can inherit it.
	// One command-palette entry closes the palette and opens the next surface in
	// the same tick, so by the time that surface registers, the palette's input
	// is already detached and `document.activeElement` is `document.body` - it
	// has no origin of its own to record, and the composer the user was actually
	// typing in is only reachable through the palette that knew about it.
	const handoffOriginRef = useRef<HTMLElement | null>(null);

	/**
	 * Register a new layer in the stack
	 */
	const registerLayer = useCallback((layer: LayerInput): string => {
		const id = `layer-${Date.now()}-${generateId().replace(/-/g, '')}`;
		const newLayer: Layer = { ...layer, id } as Layer;

		// Store the initial handler in the ref map
		handlerRefs.current.set(id, newLayer.onEscape);

		// Remember what the user was typing in before this layer took the
		// keyboard, so closing it can hand the caret back (see unregisterLayer).
		//
		// The caller's own snapshot wins when it supplied one, because it was
		// taken before this layer's host could focus its own content - reading
		// `document.activeElement` here would record the layer's own element in
		// that case, and an element that dies with the layer restores nothing.
		// A layer that opens into an empty focus inherits from the surface that
		// just closed, which is what carries the origin across a palette entry
		// that swaps one surface for another in a single tick.
		if (newLayer.capturesFocus !== false) {
			const supplied = 'focusOrigin' in newLayer ? newLayer.focusOrigin : document.activeElement;
			const own = supplied instanceof HTMLElement && supplied !== document.body ? supplied : null;
			const origin = own ?? handoffOriginRef.current;
			if (origin?.isConnected) {
				focusOriginRefs.current.set(id, origin);
			}
		}

		// Add layer and sort by priority (ascending order - lowest priority first)
		const next = [...layersRef.current, newLayer];
		next.sort((a, b) => a.priority - b.priority);
		layersRef.current = next;
		setLayers(next);

		return id;
	}, []);

	/**
	 * Unregister a layer from the stack
	 */
	const unregisterLayer = useCallback((id: string): void => {
		// Remove from handler refs
		handlerRefs.current.delete(id);

		const focusOrigin = focusOriginRefs.current.get(id);
		focusOriginRefs.current.delete(id);

		// Remove from layers state (only schedule a state update if present)
		const next = layersRef.current.filter((layer: Layer) => layer.id !== id);
		if (next.length !== layersRef.current.length) {
			layersRef.current = next;
			setLayers(next);
		}

		// Hand the caret back to whatever had it before this layer opened. Nothing
		// used to do this, so dismissing a modal left focus on `document.body`:
		// the pane behind it looked ready and then swallowed the next keystroke,
		// which in a keyboard-first app reads as the app locking up.
		//
		// Deferred a tick because the layer's DOM is still mounted at this point -
		// focusing now would be undone by its own teardown. Restored ONLY when
		// focus landed nowhere, which is the signal that no one else claimed it:
		// a modal that deliberately moves focus on its way out (opening a tab,
		// focusing a result) has already set an active element, and a surface that
		// restores focus itself via `useFocusOnClose` gets there first.
		if (!focusOrigin) return;

		// Publish the origin for a surface opening in this same tick to inherit,
		// and retire it once the restore below has had its turn - past that
		// point the hand-off is over, and a stale origin would pull the caret
		// somewhere the user has since navigated away from.
		handoffOriginRef.current = focusOrigin.isConnected ? focusOrigin : null;

		setTimeout(() => {
			handoffOriginRef.current = null;
			if (!focusOrigin.isConnected) return;
			const current = document.activeElement;
			if (current && current !== document.body && current.isConnected) return;
			focusOrigin.focus();
		}, 0);
	}, []);

	/**
	 * Update the Escape handler for an existing layer
	 * This is more efficient than unregistering and re-registering
	 */
	const updateLayerHandler = useCallback((id: string, handler: () => void): void => {
		handlerRefs.current.set(id, handler);
	}, []);

	/**
	 * Get the topmost layer (highest priority)
	 */
	const getTopLayer = useCallback((): Layer | undefined => {
		const current = layersRef.current;
		return current[current.length - 1];
	}, []);

	/**
	 * Get all layers in priority order
	 */
	const getLayers = useCallback((): Layer[] => {
		return [...layersRef.current];
	}, []);

	/**
	 * Check if any shortcut-blocking layer is open
	 */
	const hasOpenLayers = useCallback((): boolean => {
		return layersRef.current.some(blocksAppShortcuts);
	}, []);

	/**
	 * Check if any true modal (not overlay) is open
	 */
	const hasOpenModal = useCallback((): boolean => {
		return layersRef.current.some(
			(layer: Layer) =>
				layer.type === 'modal' && layer.blocksLowerLayers && blocksAppShortcuts(layer)
		);
	}, []);

	/**
	 * Close the topmost layer
	 * Handles onBeforeClose for modals
	 */
	const closeTopLayer = useCallback(
		async (options?: { skipPassive?: boolean }): Promise<boolean> => {
			const current = layersRef.current;
			const topLayer = options?.skipPassive
				? [...current].reverse().find(blocksAppShortcuts)
				: current[current.length - 1];
			if (!topLayer) return false;

			// Check if it's a modal with onBeforeClose callback
			if (topLayer.type === 'modal' && topLayer.onBeforeClose) {
				const canClose = await topLayer.onBeforeClose();
				if (!canClose) {
					return false; // Close was prevented
				}
			}

			// Get the handler from refs (most up-to-date version)
			const handler = handlerRefs.current.get(topLayer.id);
			if (handler) {
				handler();
			}

			return true;
		},
		[]
	);

	/**
	 * Debug API - only available in development mode
	 * Access via window.__MAESTRO_DEBUG__.layers in browser console
	 */
	useEffect(() => {
		if (process.env.NODE_ENV === 'development') {
			// Initialize __MAESTRO_DEBUG__ if it doesn't exist
			if (!window.__MAESTRO_DEBUG__) {
				window.__MAESTRO_DEBUG__ = {};
			}

			// Set up the layers debug API (reads layersRef so it never needs teardown on modal open/close)
			window.__MAESTRO_DEBUG__.layers = {
				/**
				 * List all layers in a formatted table
				 */
				list: () => {
					console.table(
						layersRef.current.map((layer: Layer) => ({
							id: layer.id,
							type: layer.type,
							priority: layer.priority,
							blocksLower: layer.blocksLowerLayers,
							blocksShortcuts: layer.blocksAppShortcuts !== false,
							focusTrap: layer.focusTrap,
							ariaLabel: layer.ariaLabel || 'N/A',
						}))
					);
				},

				/**
				 * Log the topmost layer
				 */
				top: () => {
					const current = layersRef.current;
					const topLayer = current[current.length - 1];
					if (topLayer) {
						logger.info('Top Layer:', undefined, topLayer);
					} else {
						logger.info('No layers in stack');
					}
				},

				/**
				 * Simulation utilities
				 */
				simulate: {
					/**
					 * Dispatch an Escape key event
					 */
					escape: () => {
						const event = new KeyboardEvent('keydown', {
							key: 'Escape',
							code: 'Escape',
							keyCode: 27,
							bubbles: true,
							cancelable: true,
						});
						window.dispatchEvent(event);
						logger.info('Escape key event dispatched');
					},

					/**
					 * Close all layers immediately
					 */
					closeAll: () => {
						const count = layersRef.current.length;
						layersRef.current = [];
						setLayers([]);
						handlerRefs.current.clear();
						logger.info(`Cleared ${count} layers from stack`);
					},
				},
			};

			// Cleanup on unmount
			return () => {
				if (window.__MAESTRO_DEBUG__) {
					delete window.__MAESTRO_DEBUG__.layers;
				}
			};
		}
	}, []);

	const layerCount = layers.length;

	return useMemo(
		() => ({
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
			layerCount,
			layers,
		]
	);
}
