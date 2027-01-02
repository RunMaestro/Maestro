import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	livePanelMaxWidth,
	usePersistedPanelWidth,
} from '../../../../renderer/hooks/ui/usePersistedPanelWidth';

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

describe('livePanelMaxWidth', () => {
	const LIVE = { minWidth: 300, maxWidth: 700, reserve: 320 };

	it('leaves the reserve to the rest of the surface', () => {
		expect(livePanelMaxWidth(900, LIVE)).toBe(900 - 320);
	});

	it('never goes below the minimum or above the stored bound', () => {
		expect(livePanelMaxWidth(400, LIVE)).toBe(300);
		expect(livePanelMaxWidth(4000, LIVE)).toBe(700);
	});

	it('keeps the stored bound until the container is measured', () => {
		expect(livePanelMaxWidth(0, LIVE)).toBe(700);
		expect(livePanelMaxWidth(Number.NaN, LIVE)).toBe(700);
	});
});
