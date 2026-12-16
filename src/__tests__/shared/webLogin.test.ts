import { describe, it, expect, vi } from 'vitest';
import {
	isDesktopOnlyEncoreFlag,
	screenWebSettingWrite,
	normalizeWebDisplayName,
	normalizeWebUsername,
	validateWebPassword,
	validateWebUsername,
	WEB_LOGIN_PASSWORD_MIN,
} from '../../shared/webLogin';

describe('validateWebUsername', () => {
	it('accepts lowercase letters, digits, dot, dash, underscore', () => {
		expect(validateWebUsername('pedram')).toBeNull();
		expect(validateWebUsername('p.amini-1_x')).toBeNull();
	});

	it('normalizes case and whitespace before checking', () => {
		expect(validateWebUsername('  Pedram ')).toBeNull();
		expect(normalizeWebUsername('  Pedram ')).toBe('pedram');
	});

	it('rejects too short, too long, bad characters, bad leading character', () => {
		expect(validateWebUsername('p')).toMatch(/at least/);
		expect(validateWebUsername('a'.repeat(33))).toMatch(/at most/);
		expect(validateWebUsername('ped ram')).toMatch(/may contain/);
		expect(validateWebUsername('.pedram')).toMatch(/may contain/);
	});
});

describe('validateWebPassword', () => {
	it('enforces the minimum length', () => {
		expect(validateWebPassword('a'.repeat(WEB_LOGIN_PASSWORD_MIN - 1))).toMatch(/at least/);
		expect(validateWebPassword('a'.repeat(WEB_LOGIN_PASSWORD_MIN))).toBeNull();
	});

	it('rejects a non-string', () => {
		expect(validateWebPassword(undefined as unknown as string)).toMatch(/at least/);
	});
});

describe('normalizeWebDisplayName', () => {
	it('falls back to the username when blank', () => {
		expect(normalizeWebDisplayName('   ', 'pedram')).toBe('pedram');
		expect(normalizeWebDisplayName(undefined, 'pedram')).toBe('pedram');
	});

	it('trims and caps', () => {
		expect(normalizeWebDisplayName('  Pedram Amini ', 'pedram')).toBe('Pedram Amini');
		expect(normalizeWebDisplayName('x'.repeat(100), 'pedram')).toHaveLength(64);
	});
});

describe('screenWebSettingWrite', () => {
	const stored = () => ({ webLogin: true, directorNotes: false });

	it('names webLogin as the desktop-only flag', () => {
		expect(isDesktopOnlyEncoreFlag('webLogin')).toBe(true);
		expect(isDesktopOnlyEncoreFlag('directorNotes')).toBe(false);
		expect(isDesktopOnlyEncoreFlag({})).toBe(false);
	});

	it('keeps webLogin at its stored value and passes the other flags', () => {
		expect(
			screenWebSettingWrite('encoreFeatures', { webLogin: false, directorNotes: true }, stored)
		).toEqual({ ok: true, value: { webLogin: true, directorNotes: true } });
	});

	it('pins webLogin when the write omits it or is not an object', () => {
		expect(screenWebSettingWrite('encoreFeatures', { directorNotes: true }, stored)).toEqual({
			ok: true,
			value: { directorNotes: true, webLogin: true },
		});
		expect(screenWebSettingWrite('encoreFeatures', null, stored)).toEqual({
			ok: true,
			value: { webLogin: true },
		});
	});

	it('refuses a dotted write to webLogin and allows one to another flag', () => {
		const refused = screenWebSettingWrite('encoreFeatures.webLogin', false, stored);
		expect(refused.ok).toBe(false);
		expect(screenWebSettingWrite('encoreFeatures.directorNotes', true, stored)).toEqual({
			ok: true,
			value: true,
		});
	});

	it('passes unrelated keys through without reading the stored flags', () => {
		const read = vi.fn(stored);
		expect(screenWebSettingWrite('fontSize', 16, read)).toEqual({ ok: true, value: 16 });
		expect(read).not.toHaveBeenCalled();
	});
});
