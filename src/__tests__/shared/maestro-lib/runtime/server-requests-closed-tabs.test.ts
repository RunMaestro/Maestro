/**
 * @fileoverview A headless host answers `closed_tab_command` (G5): the desktop's message for
 * Cmd+Shift+T and `maestro-cli tab closed / reopen`, over the runtime's `tabs.closed` and
 * `tabs.reopen`, so a Federation peer reopens a hosted agent's tab where it runs.
 */

import { describe, expect, it, vi } from 'vitest';
import { createRequestHandler } from '../../../../shared/maestro-lib/runtime/server-requests';
import type { MaestroClient } from '../../../../shared/maestro-lib/client/types';

const summary = { index: 0, type: 'ai', label: 'Tax', tabId: 't1', closedAt: 5 };

describe('closed_tab_command on a headless host', () => {
	it('lists and reopens through the runtime', async () => {
		const closed = vi.fn(async () => ({ ok: true as const, value: [summary] }));
		const reopen = vi.fn(async () => ({ ok: true as const, value: { tabId: 't1' } }));
		const handle = createRequestHandler({ tabs: { closed, reopen } } as unknown as MaestroClient);
		expect(await handle({ type: 'closed_tab_command', action: 'list', sessionId: 'a1' })).toEqual({
			type: 'closed_tab_command_result',
			success: true,
			closedTabs: [summary],
		});
		expect(
			await handle({ type: 'closed_tab_command', action: 'reopen', sessionId: 'a1', tabId: 't1' })
		).toEqual({ type: 'closed_tab_command_result', success: true, tabId: 't1', tabType: 'ai' });
		expect(reopen).toHaveBeenCalledWith('a1', { tabId: 't1' });
	});

	it('refuses a malformed request and a runtime that keeps no closed tabs, saying so', async () => {
		const handle = createRequestHandler({ tabs: {} } as unknown as MaestroClient);
		expect(
			await handle({ type: 'closed_tab_command', action: 'reopen', sessionId: 'a1', index: -1 })
		).toMatchObject({ type: 'closed_tab_command_result', success: false });
		expect(
			await handle({ type: 'closed_tab_command', action: 'list', sessionId: 'a1' })
		).toMatchObject({ type: 'closed_tab_command_result', success: false });
	});

	it('routes a scoped History entry without defaulting to the newest archive slot', async () => {
		const reopen = vi.fn(async () => ({ ok: true as const, value: { tabId: 'rebuilt' } }));
		const handle = createRequestHandler({ tabs: { reopen } } as unknown as MaestroClient);
		const request = {
			type: 'closed_tab_command',
			action: 'reopen',
			sessionId: 'a1',
			historyEntryId: 'h1',
		};
		const binding = {
			version: 1,
			state: 'bound',
			provider: 'grok',
			nativeSessionId: 'native',
			accountRef: 'account',
			cwd: '/work',
			host: { kind: 'local', identity: 'host' },
		};
		expect(await handle(request)).toMatchObject({ success: false });
		expect(
			await handle({ ...request, index: 0, expectedNativeSessionBinding: binding })
		).toMatchObject({ success: false });
		expect(reopen).not.toHaveBeenCalled();
		expect(await handle({ ...request, expectedNativeSessionBinding: binding })).toMatchObject({
			success: true,
			tabId: 'rebuilt',
		});
		expect(reopen).toHaveBeenCalledWith('a1', {
			historyEntryId: 'h1',
			expectedNativeSessionBinding: binding,
		});
	});
});
