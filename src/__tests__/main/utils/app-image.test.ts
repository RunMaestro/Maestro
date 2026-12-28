import { describe, expect, it } from 'vitest';
import { resolveAppImagePath } from '../../../main/utils/app-image';

describe('resolveAppImagePath', () => {
	it('returns APPIMAGE when APPDIR is set and execPath is inside APPDIR', () => {
		expect(
			resolveAppImagePath({
				appImage: '/home/user/Applications/Maestro.AppImage',
				appDir: '/tmp/.mount_Maestro123',
				execPath: '/tmp/.mount_Maestro123/maestro',
			})
		).toBe('/home/user/Applications/Maestro.AppImage');
	});

	it('returns null when APPIMAGE is set without APPDIR', () => {
		expect(
			resolveAppImagePath({
				appImage: '/home/user/Applications/Maestro.AppImage',
				appDir: undefined,
				execPath: '/usr/bin/maestro',
			})
		).toBeNull();
	});

	it('returns null when APPDIR does not contain execPath', () => {
		expect(
			resolveAppImagePath({
				appImage: '/home/user/Applications/Maestro.AppImage',
				appDir: '/tmp/.mount_OtherApp',
				execPath: '/usr/bin/maestro',
			})
		).toBeNull();
	});
});
