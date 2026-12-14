/**
 * `maestroRun:*` IPC. Installing and granting act for the user who turned the
 * feature on, so both refuse while MaestroRun is off, the same rule the CLI's
 * `maestro_run_command` WS verbs follow. Status reads stay open.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';

const h = vi.hoisted(() => ({
	enabled: true,
	service: null as Record<string, ReturnType<typeof vi.fn>> | null,
}));

vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);
vi.mock('../../../../main/maestro-run', () => ({
	getMaestroRunService: () => h.service,
}));

import {
	registerMaestroRunHandlers,
	setMaestroRunServiceFactory,
} from '../../../../main/ipc/handlers/maestroRun';

const ipc = createIpcMainHarness(ipcMain);

beforeEach(() => {
	ipc.clear();
	setMaestroRunServiceFactory(null);
	h.enabled = true;
	h.service = {
		status: vi.fn(() => ({ enabled: h.enabled })),
		install: vi.fn(async () => ({ enabled: true, installed: true })),
		requestAccess: vi.fn(async () => ({ enabled: true })),
	};
	registerMaestroRunHandlers();
});

describe('maestroRun IPC', () => {
	it('installs and requests access while the feature is on', async () => {
		await ipc.invoke('maestroRun:install');
		expect(h.service!.install).toHaveBeenCalledOnce();
		await ipc.invoke('maestroRun:requestAccess', { reveal: true });
		expect(h.service!.requestAccess).toHaveBeenCalledWith({ reveal: true });
	});

	it('refuses install and requestAccess while the feature is off, but still reports status', async () => {
		h.enabled = false;
		await expect(ipc.invoke('maestroRun:install')).rejects.toThrow('MaestroRunDisabled');
		await expect(ipc.invoke('maestroRun:requestAccess', {})).rejects.toThrow('MaestroRunDisabled');
		expect(h.service!.install).not.toHaveBeenCalled();
		expect(h.service!.requestAccess).not.toHaveBeenCalled();
		await expect(ipc.invoke('maestroRun:status')).resolves.toEqual({ enabled: false });
	});

	it('returns unsupported MaestroRunStatus on non-macOS without loading the service', async () => {
		h.service = null;
		const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
		const factory = vi.fn(() => null);
		setMaestroRunServiceFactory(factory);
		try {
			const status = (await ipc.invoke('maestroRun:status')) as Record<string, unknown>;
			expect(status).toMatchObject({
				supported: false,
				phase: 'unsupported',
				installedVersion: null,
				fullDiskAccess: 'unknown',
				installing: false,
				watchingForAccess: false,
			});
			const refreshed = (await ipc.invoke('maestroRun:refresh', { checkLatest: true })) as Record<
				string,
				unknown
			>;
			expect(refreshed).toMatchObject({
				supported: false,
				phase: 'unsupported',
			});
			expect(typeof refreshed.checkedAt).toBe('number');
			expect((refreshed.checkedAt as number) > 0).toBe(true);
		} finally {
			platformSpy.mockRestore();
		}
	});

	it('lazily constructs the service on macOS for status and refresh even when disabled', async () => {
		h.service = null;
		const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
		const lazyService = {
			status: vi.fn(() => ({ supported: true, enabled: false, phase: 'not-installed' })),
			refresh: vi.fn(async () => ({ supported: true, enabled: false, phase: 'not-installed' })),
		};
		const factory = vi.fn(() => lazyService as never);
		setMaestroRunServiceFactory(factory);
		try {
			await expect(ipc.invoke('maestroRun:status')).resolves.toEqual({
				supported: true,
				enabled: false,
				phase: 'not-installed',
			});
			await expect(ipc.invoke('maestroRun:refresh', { checkLatest: false })).resolves.toEqual({
				supported: true,
				enabled: false,
				phase: 'not-installed',
			});
			expect(factory).toHaveBeenCalled();
			expect(lazyService.refresh).toHaveBeenCalledWith({ checkLatest: false });
		} finally {
			platformSpy.mockRestore();
		}
	});
});
