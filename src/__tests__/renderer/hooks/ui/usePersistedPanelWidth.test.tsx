import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { usePersistedPanelWidth } from '../../../../renderer/hooks/ui/usePersistedPanelWidth';

const KEY = 'maestro:test:panelWidth';
const BOUNDS = { defaultWidth: 300, minWidth: 200, maxWidth: 500 } as const;

describe('usePersistedPanelWidth', () => {
	beforeEach(() => {
		localStorage.removeItem(KEY);
	});

	afterEach(() => {
		localStorage.removeItem(KEY);
	});

	it('reports the default and not customized when nothing is stored', () => {
		const { result } = renderHook(() => usePersistedPanelWidth(KEY, BOUNDS));
		expect(result.current.width).toBe(300);
		expect(result.current.isCustomized).toBe(false);
	});

	it('reports customized after the user sets a width, and stores it', () => {
		const { result } = renderHook(() => usePersistedPanelWidth(KEY, BOUNDS));
		act(() => result.current.setWidth(420));
		expect(result.current.width).toBe(420);
		expect(result.current.isCustomized).toBe(true);
		expect(localStorage.getItem(KEY)).toBe('420');
	});

	it('reports customized on mount when a width is already stored', () => {
		localStorage.setItem(KEY, '350');
		const { result } = renderHook(() => usePersistedPanelWidth(KEY, BOUNDS));
		expect(result.current.width).toBe(350);
		expect(result.current.isCustomized).toBe(true);
	});

	it('returns to the default and not customized after reset', () => {
		localStorage.setItem(KEY, '350');
		const { result } = renderHook(() => usePersistedPanelWidth(KEY, BOUNDS));
		act(() => result.current.reset());
		expect(result.current.width).toBe(300);
		expect(result.current.isCustomized).toBe(false);
		expect(localStorage.getItem(KEY)).toBeNull();
	});
});
