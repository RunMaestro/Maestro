import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	_resetPromptCacheForTests,
	arePromptsLoaded,
	getPrompt,
	hasPrompt,
	loadPromptIds,
} from '../../../renderer/services/promptCache';

describe('promptCache', () => {
	beforeEach(() => {
		_resetPromptCacheForTests();
		vi.clearAllMocks();
	});

	it('caches successful prompts even when another prompt in the same batch returns success: false', async () => {
		vi.mocked(window.maestro.prompts.get).mockImplementation(async (id: string) => {
			if (id === 'wizard-system') {
				return { success: false, error: 'missing prompt file' };
			}
			return { success: true, content: `body:${id}` };
		});

		await expect(
			loadPromptIds(['autorun-synopsis', 'wizard-system', 'context-transfer'])
		).rejects.toThrow('Failed to load wizard-system prompt: missing prompt file');

		expect(hasPrompt('autorun-synopsis')).toBe(true);
		expect(getPrompt('autorun-synopsis')).toBe('body:autorun-synopsis');
		expect(hasPrompt('context-transfer')).toBe(true);
		expect(getPrompt('context-transfer')).toBe('body:context-transfer');
		expect(hasPrompt('wizard-system')).toBe(false);
		expect(arePromptsLoaded(['autorun-synopsis', 'context-transfer'])).toBe(true);
		expect(arePromptsLoaded(['autorun-synopsis', 'wizard-system'])).toBe(false);
	});

	it('caches successful prompts even when another IPC call rejects', async () => {
		vi.mocked(window.maestro.prompts.get).mockImplementation(async (id: string) => {
			if (id === 'wizard-inline-new') {
				throw new Error('ipc channel failed');
			}
			return { success: true, content: `ok:${id}` };
		});

		await expect(loadPromptIds(['context-grooming', 'wizard-inline-new'])).rejects.toThrow(
			'ipc channel failed'
		);

		expect(getPrompt('context-grooming')).toBe('ok:context-grooming');
		expect(hasPrompt('wizard-inline-new')).toBe(false);
	});

	it('skips already-cached IDs unless force is true and deduplicates within a call', async () => {
		vi.mocked(window.maestro.prompts.get).mockResolvedValue({ success: true, content: 'v1' });

		await loadPromptIds(['autorun-synopsis', 'autorun-synopsis']);
		expect(window.maestro.prompts.get).toHaveBeenCalledTimes(1);
		expect(getPrompt('autorun-synopsis')).toBe('v1');

		await loadPromptIds(['autorun-synopsis']);
		expect(window.maestro.prompts.get).toHaveBeenCalledTimes(1);

		vi.mocked(window.maestro.prompts.get).mockResolvedValue({ success: true, content: 'v2' });
		await loadPromptIds(['autorun-synopsis'], true);
		expect(window.maestro.prompts.get).toHaveBeenCalledTimes(2);
		expect(getPrompt('autorun-synopsis')).toBe('v2');
	});
});
