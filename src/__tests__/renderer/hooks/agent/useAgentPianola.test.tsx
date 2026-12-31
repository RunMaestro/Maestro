/** Pianola in an agent's settings is there only while Pianola is switched on. */

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAgentPianola } from '../../../../renderer/hooks/agent/useAgentPianola';
import {
	readAgentPianola,
	saveAgentPianola,
} from '../../../../renderer/services/pianolaAgentSwitch';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { createMockSession } from '../../../helpers/mockSession';

vi.mock('../../../../renderer/services/pianolaAgentSwitch', () => ({
	readAgentPianola: vi.fn(async () => ({ on: true, words: '' })),
	saveAgentPianola: vi.fn(async () => undefined),
}));

const shop = createMockSession({ id: 'shop', name: 'Shop' });
const setPianola = (pianola: boolean) =>
	useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, pianola } }));

beforeEach(() => {
	vi.clearAllMocks();
	useSessionStore.setState({ sessions: [shop] });
});

afterEach(() => setPianola(false));

it('offers nothing and asks nothing while Pianola is off', async () => {
	setPianola(false);
	const { result } = renderHook(() => useAgentPianola(shop, true));
	expect(result.current.offered).toBe(false);
	expect(await result.current.save()).toBe(true);
	expect(readAgentPianola).not.toHaveBeenCalled();
	expect(saveAgentPianola).not.toHaveBeenCalled();
});

it('goes away when Pianola is switched off while the form is open, and does not block the save', async () => {
	setPianola(true);
	const { result } = renderHook(() => useAgentPianola(shop, true));
	await waitFor(() => expect(result.current.value).toEqual({ on: true, words: '' }));
	expect(result.current.offered).toBe(true);
	act(() => setPianola(false));
	expect(result.current.offered).toBe(false);
	expect(await result.current.save()).toBe(true);
	expect(saveAgentPianola).not.toHaveBeenCalled();
});
