import React, { memo } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, act, renderHook } from '@testing-library/react';
import {
	LayerStackProvider,
	useLayerStack,
	useLayerCount,
} from '../../../renderer/contexts/LayerStackContext';

describe('LayerStackContext reference stability and useLayerCount', () => {
	it('keeps useLayerStack() identity stable and does not re-render consumers when layers register/unregister', () => {
		let apiConsumerRenders = 0;
		let countConsumerRenders = 0;
		const seenApis: Array<ReturnType<typeof useLayerStack>> = [];
		const seenCounts: number[] = [];
		let capturedApi: ReturnType<typeof useLayerStack> | null = null;

		const ApiConsumer = memo(function ApiConsumer() {
			apiConsumerRenders++;
			const api = useLayerStack();
			seenApis.push(api);
			capturedApi = api;
			return <div data-testid="api-consumer" />;
		});

		const CountConsumer = memo(function CountConsumer() {
			countConsumerRenders++;
			const count = useLayerCount();
			seenCounts.push(count);
			return <div data-testid="count-consumer">{count}</div>;
		});

		render(
			<LayerStackProvider>
				<ApiConsumer />
				<CountConsumer />
			</LayerStackProvider>
		);

		expect(apiConsumerRenders).toBe(1);
		expect(countConsumerRenders).toBe(1);
		expect(seenCounts).toEqual([0]);
		expect(capturedApi).not.toBeNull();

		let id1 = '';
		let id2 = '';
		act(() => {
			id1 = capturedApi!.registerLayer({
				type: 'modal',
				priority: 100,
				blocksLowerLayers: true,
				capturesFocus: true,
				focusTrap: 'strict',
				onEscape: vi.fn(),
			});
		});

		// Main context consumer must NOT have re-rendered!
		expect(apiConsumerRenders).toBe(1);
		// Reactive count consumer MUST update.
		expect(countConsumerRenders).toBe(2);
		expect(seenCounts).toEqual([0, 1]);
		// Live reads through the stable API always reflect current layers.
		expect(capturedApi!.getLayers()).toHaveLength(1);
		expect(capturedApi!.getTopLayer()?.id).toBe(id1);
		expect(capturedApi!.hasOpenLayers()).toBe(true);
		expect(capturedApi!.hasOpenModal()).toBe(true);
		expect(capturedApi!.layerCount).toBe(1);

		act(() => {
			id2 = capturedApi!.registerLayer({
				type: 'modal',
				priority: 200,
				blocksLowerLayers: true,
				capturesFocus: true,
				focusTrap: 'strict',
				onEscape: vi.fn(),
			});
		});

		expect(apiConsumerRenders).toBe(1);
		expect(seenCounts).toEqual([0, 1, 2]);
		expect(capturedApi!.getTopLayer()?.id).toBe(id2);
		expect(capturedApi!.layerCount).toBe(2);

		act(() => {
			capturedApi!.unregisterLayer(id2);
		});

		expect(apiConsumerRenders).toBe(1);
		expect(seenCounts).toEqual([0, 1, 2, 1]);
		expect(capturedApi!.getTopLayer()?.id).toBe(id1);

		act(() => {
			capturedApi!.unregisterLayer(id1);
		});

		expect(apiConsumerRenders).toBe(1);
		expect(seenCounts).toEqual([0, 1, 2, 1, 0]);
		expect(capturedApi!.getTopLayer()).toBeUndefined();
		expect(capturedApi!.hasOpenLayers()).toBe(false);
		expect(capturedApi!.hasOpenModal()).toBe(false);
		expect(seenApis).toHaveLength(1);
	});

	it('throws when useLayerCount is called outside LayerStackProvider', () => {
		const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			expect(() => {
				renderHook(() => useLayerCount());
			}).toThrow('useLayerCount must be used within a LayerStackProvider');
		} finally {
			consoleSpy.mockRestore();
		}
	});
});
