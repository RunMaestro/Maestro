/** The text About's version plate copies and `maestro-cli version` prints. */
import { describe, expect, it } from 'vitest';
import { formatAppDiagnostics, formatAppSystem } from '../../shared/appDiagnostics';

const INFO = {
	version: '1.2.3',
	commitHash: 'abc123',
	platform: 'darwin',
	arch: 'arm64',
	osVersion: '15.2',
	electron: '39.1.0',
};

describe('formatAppDiagnostics', () => {
	it('names the version, commit, OS, architecture and Electron', () => {
		expect(formatAppDiagnostics(INFO)).toBe(
			'Maestro 1.2.3 (abc123)\nmacOS 15.2 (darwin arm64)\nElectron 39.1.0'
		);
	});

	it('reports what a client was built with when the app could not be asked', () => {
		expect(formatAppDiagnostics({ version: '1.2.3', commitHash: 'abc123' })).toBe(
			'Maestro 1.2.3 (abc123)'
		);
		expect(formatAppDiagnostics({ version: '1.2.3', commitHash: '' })).toBe('Maestro 1.2.3');
	});
});

describe('formatAppSystem', () => {
	it('keeps the raw platform beside its name', () => {
		expect(formatAppSystem({ platform: 'win32', arch: 'x64', osVersion: '10.0.26100' })).toBe(
			'Windows 10.0.26100 (win32 x64)'
		);
	});

	it('passes an unknown platform through and is empty with none', () => {
		expect(formatAppSystem({ platform: 'freebsd', arch: 'x64' })).toBe('freebsd (freebsd x64)');
		expect(formatAppSystem({})).toBe('');
	});
});
