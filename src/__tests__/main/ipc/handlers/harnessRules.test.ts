/**
 * `harnessRules:*` IPC handler tests: verifies lazy initialization during the
 * startup deferral window so early Claude TUI failures still run recovery.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';

const h = vi.hoisted(() => ({
	service: null as Record<string, ReturnType<typeof vi.fn>> | null,
}));

vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);
vi.mock('../../../../main/harness-rules/harness-rules-service', () => ({
	getHarnessRulesService: () => h.service,
}));

import {
	registerHarnessRulesHandlers,
	setHarnessRulesServiceFactory,
} from '../../../../main/ipc/handlers/harnessRules';

const ipc = createIpcMainHarness(ipcMain);

beforeEach(() => {
	ipc.clear();
	h.service = null;
	setHarnessRulesServiceFactory(null);
	registerHarnessRulesHandlers();
});

describe('harnessRules IPC', () => {
	it('lazily constructs HarnessRulesService on early recoverFromTuiFailure/status/check IPC calls', async () => {
		const lazyService = {
			getStatus: vi.fn(async () => ({ setting: true })),
			check: vi.fn(async () => ({ ran: true })),
			recoverFromTuiFailure: vi.fn(async (serial: number | null) => ({
				newer: true,
				serial: (serial ?? 0) + 1,
			})),
		};
		const factory = vi.fn(() => {
			h.service = lazyService;
			return lazyService as never;
		});
		setHarnessRulesServiceFactory(factory);

		await expect(ipc.invoke('harnessRules:recoverFromTuiFailure', 3)).resolves.toEqual({
			newer: true,
			serial: 4,
		});
		expect(factory).toHaveBeenCalledTimes(1);
		expect(lazyService.recoverFromTuiFailure).toHaveBeenCalledWith(3);

		// Subsequent calls reuse the initialized singleton without invoking factory again.
		await expect(ipc.invoke('harnessRules:status')).resolves.toEqual({ setting: true });
		await expect(ipc.invoke('harnessRules:check')).resolves.toEqual({ ran: true });
		expect(factory).toHaveBeenCalledTimes(1);
		expect(lazyService.check).toHaveBeenCalledWith('cli');
	});

	it('rejects cleanly when neither singleton nor factory is available', async () => {
		await expect(ipc.invoke('harnessRules:recoverFromTuiFailure', null)).rejects.toThrow(
			/not available/
		);
	});
});
