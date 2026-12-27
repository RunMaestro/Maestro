/**
 * @file usePianolaRules.test.ts
 * @description A change made here must not erase a rule added elsewhere, and
 * must never replace a rules file that cannot be read.
 */

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePianolaRules } from '../../../../renderer/components/PianolaDashboard/usePianolaRules';
import type { PianolaRule } from '../../../../shared/pianola/types';

vi.mock('../../../../renderer/stores/notificationStore', () => ({ notifyToast: vi.fn() }));

const rule = (id: string): PianolaRule => ({
	id,
	enabled: true,
	scope: 'global',
	match: { topicIncludes: [id] },
	action: 'escalate',
	priority: 100,
	createdAt: 1,
	updatedAt: 1,
});

let file: { rules: PianolaRule[]; malformed: boolean };
let originalMaestro: typeof window.maestro;
const saveRules = vi.fn(async (rules: PianolaRule[]) => {
	file = { rules, malformed: false };
	return rules;
});

beforeEach(() => {
	file = { rules: [rule('mine')], malformed: false };
	originalMaestro = window.maestro;
	window.maestro = {
		...window.maestro,
		pianola: {
			...window.maestro?.pianola,
			getRules: vi.fn(async () => file),
			getSuggestions: vi.fn(async () => ({ generatedAt: 0, proposals: [] })),
			saveRules,
		},
	} as unknown as typeof window.maestro;
});

afterEach(() => {
	window.maestro = originalMaestro;
	vi.clearAllMocks();
});

describe('usePianolaRules', () => {
	it('keeps a rule the CLI added after this window loaded', async () => {
		const { result } = renderHook(() => usePianolaRules());
		await waitFor(() => expect(result.current.rules).toHaveLength(1));
		file = { rules: [rule('mine'), rule('from-cli')], malformed: false };
		await act(async () => {
			await result.current.setRuleEnabled('mine', false);
		});
		expect(file.rules.map((entry) => [entry.id, entry.enabled])).toEqual([
			['mine', false],
			['from-cli', true],
		]);
	});

	it('refuses to write over a file it cannot read', async () => {
		const { result } = renderHook(() => usePianolaRules());
		await waitFor(() => expect(result.current.loaded).toBe(true));
		file = { rules: [], malformed: true };
		await act(async () => {
			await expect(result.current.saveRule(rule('new'))).resolves.toBe(false);
		});
		expect(saveRules).not.toHaveBeenCalled();
		expect(result.current.malformed).toBe(true);
	});
});
