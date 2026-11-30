import { describe, it, expect } from 'vitest';
import {
	GROK_NATIVE_REJECTED_VERSIONS,
	grokNativeStateFor,
	parseGrokVersion,
	selectGrokRoute,
	type GrokRouteSnapshot,
} from '../../../../shared/maestro-lib/grok/route';

// Captured verbatim from `grok --version` on grok 2.0.1 (stable label 1.0.92).
const REAL_VERSION_OUTPUT = 'grok 2.0.1 (b06756fd6256, public 1.0.92) [unified]';

const snapshot = (
	native: GrokRouteSnapshot['native'],
	version: string | null = null
): GrokRouteSnapshot => ({
	executable: { path: '/synthetic/grok' },
	agentVersion: version,
	platform: 'synthetic-arch',
	account: 'account-a',
	host: 'host-a',
	configGeneration: 'gen-1',
	target: 'local',
	native,
});

describe('parseGrokVersion', () => {
	it('prefers the public release label on real grok output', () => {
		expect(parseGrokVersion(REAL_VERSION_OUTPUT)).toBe('1.0.92');
	});

	it('falls back to the first version when no public label is printed', () => {
		expect(parseGrokVersion('grok 1.0.77')).toBe('1.0.77');
	});

	it('returns null when the output has no version', () => {
		expect(parseGrokVersion('usage: grok [OPTIONS]')).toBeNull();
		expect(parseGrokVersion('')).toBeNull();
	});
});

describe('grokNativeStateFor', () => {
	it('treats an unknown or unparseable version as unverified, never refused', () => {
		expect(grokNativeStateFor(null)).toBe('unverified');
		expect(grokNativeStateFor('9.9.9')).toBe('unverified');
	});

	it('marks a version listed as verified', () => {
		expect(grokNativeStateFor('1.0.92')).toBe('verified');
	});

	it('marks only a recorded broken version as rejected', () => {
		expect(GROK_NATIVE_REJECTED_VERSIONS).toEqual([]);
		expect(grokNativeStateFor('1.0.92')).not.toBe('rejected');
	});
});

describe('native route tolerance', () => {
	it('attempts a newer, unlisted binary on the headless route for an unattended turn', () => {
		const result = selectGrokRoute(
			{ permissionMode: 'full', consent: 'none' },
			snapshot({ state: 'unverified' }, '3.0.0')
		);
		expect(result.ok).toBe(true);
	});

	it('still refuses a rejected binary rather than running it', () => {
		const result = selectGrokRoute(
			{ permissionMode: 'full', consent: 'none' },
			snapshot({ state: 'rejected' }, '9.9.9')
		);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.missing).toContain('native-unqualified');
	});

	it('never lets an unverified binary satisfy a Standard-mode permission round trip', () => {
		// Headless output cannot answer a permission prompt, so Standard turns still need
		// the ACP route. Tolerance applies to the version gate, not to this safety gap.
		const result = selectGrokRoute(
			{ permissionMode: 'standard', consent: 'interactive' },
			snapshot({ state: 'unverified' }, '3.0.0')
		);
		expect(result.ok).toBe(false);
	});
});
