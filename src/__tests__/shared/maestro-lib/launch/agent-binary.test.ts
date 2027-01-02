/**
 * @file agent-binary.test.ts
 * @description Which binary an agent's turn executes: the agent's own custom
 * path, then the provider's, then local detection or the remote's bare binary.
 */

import { describe, it, expect, vi } from 'vitest';
import {
	findAgentOwnCommand,
	resolveAgentBinary,
	resolveAgentOwnCommand,
} from '../../../../shared/maestro-lib/launch/agent-binary';
import {
	checkBinaryExists,
	checkCustomPath,
} from '../../../../shared/maestro-lib/launch/path-prober';

vi.mock('../../../../shared/maestro-lib/launch/path-prober', () => ({
	checkBinaryExists: vi.fn(async () => ({ exists: false })),
	checkCustomPath: vi.fn(async () => ({ exists: false })),
}));

const found = (p: string) => vi.fn(async () => ({ exists: true, path: p }));
const missing = () => vi.fn(async () => ({ exists: false }));
const detected = (p?: string) => vi.fn(async () => p);

describe('resolveAgentOwnCommand', () => {
	it('finds a bare name on PATH and a path on disk', async () => {
		vi.mocked(checkBinaryExists).mockResolvedValueOnce({ exists: true, path: '/bin/gemini' });
		vi.mocked(checkCustomPath).mockResolvedValueOnce({ exists: true, path: '/Users/me/agent' });

		expect(await resolveAgentOwnCommand(' gemini ')).toBe('/bin/gemini');
		expect(await resolveAgentOwnCommand('~/agent')).toBe('/Users/me/agent');
		expect(checkBinaryExists).toHaveBeenCalledExactlyOnceWith('gemini');
		expect(checkCustomPath).toHaveBeenCalledExactlyOnceWith('~/agent');
	});

	it('keeps a command it cannot find, so the failure can name it', async () => {
		expect(await resolveAgentOwnCommand('gemini')).toBe('gemini');
		expect(await resolveAgentOwnCommand('/gone/gemini')).toBe('/gone/gemini');
		expect(await resolveAgentOwnCommand('  ')).toBe('');
	});

	it('can also say that a command is missing, for a check before the first turn', async () => {
		expect(await findAgentOwnCommand('gemini')).toBeUndefined();
		expect(await findAgentOwnCommand('/gone/gemini')).toBeUndefined();
	});
});

describe('resolveAgentBinary', () => {
	it("prefers the agent's own custom path over the provider's and the detector's", async () => {
		const getDetectedPath = detected('/usr/local/bin/claude');

		const result = await resolveAgentBinary({
			sessionCustomPath: '/opt/pinned/claude',
			providerCustomPath: '/opt/provider/claude',
			sshEnabled: false,
			getDetectedPath,
			checkPath: found('/opt/pinned/claude'),
		});

		expect(result).toBe('/opt/pinned/claude');
		expect(getDetectedPath).not.toHaveBeenCalled();
	});

	it('uses the path the check resolved, not the one that was typed', async () => {
		const result = await resolveAgentBinary({
			sessionCustomPath: '~/bin/claude',
			sshEnabled: false,
			getDetectedPath: detected(),
			checkPath: found('/Users/me/bin/claude'),
		});

		expect(result).toBe('/Users/me/bin/claude');
	});

	it("falls back to the provider's path and warns when the agent's own path is invalid", async () => {
		const onWarn = vi.fn();

		const result = await resolveAgentBinary({
			sessionCustomPath: '/gone/claude',
			providerCustomPath: '/opt/provider/claude',
			sshEnabled: false,
			getDetectedPath: detected('/usr/local/bin/claude'),
			checkPath: missing(),
			onWarn,
		});

		expect(result).toBe('/opt/provider/claude');
		expect(onWarn).toHaveBeenCalledTimes(1);
		expect(onWarn.mock.calls[0][0]).toContain('/gone/claude');
	});

	it("uses the provider's path when the agent has none of its own", async () => {
		const checkPath = found('/unused');

		const result = await resolveAgentBinary({
			providerCustomPath: '/opt/provider/claude',
			sshEnabled: false,
			getDetectedPath: detected('/usr/local/bin/claude'),
			checkPath,
		});

		expect(result).toBe('/opt/provider/claude');
		expect(checkPath).not.toHaveBeenCalled();
	});

	it('uses the detected path when nothing is configured', async () => {
		const result = await resolveAgentBinary({
			sshEnabled: false,
			getDetectedPath: detected('/usr/local/bin/claude'),
		});

		expect(result).toBe('/usr/local/bin/claude');
	});

	it('returns undefined when the provider is not installed', async () => {
		const result = await resolveAgentBinary({
			sshEnabled: false,
			getDetectedPath: detected(undefined),
		});

		expect(result).toBeUndefined();
	});

	it.each(['/usr/local/bin/claude', undefined])(
		'falls back to local detection (%s) after an invalid agent path without a provider override',
		async (detectedPath) => {
			const checkPath = missing();
			const getDetectedPath = detected(detectedPath);
			const onWarn = vi.fn();

			const result = await resolveAgentBinary({
				sessionCustomPath: '/gone/claude',
				sshEnabled: false,
				getDetectedPath,
				checkPath,
				onWarn,
			});

			expect(result).toBe(detectedPath);
			expect(checkPath).toHaveBeenCalledExactlyOnceWith('/gone/claude');
			expect(getDetectedPath).toHaveBeenCalledTimes(1);
			expect(onWarn).toHaveBeenCalledTimes(1);
			expect(onWarn.mock.calls[0][0]).toContain('/gone/claude');
		}
	);

	it.each([
		{
			name: 'session override wins over provider override',
			sessionCustomPath: '~/Session Tools/grok',
			providerCustomPath: '/opt/Provider Tools/grok',
			expected: '~/Session Tools/grok',
		},
		{
			// The provider path names a LOCAL file; a tab spawn never sends it remote either.
			name: 'provider override alone is never sent to the remote',
			sessionCustomPath: undefined,
			providerCustomPath: '/opt/Provider Tools/grok',
			expected: undefined,
		},
		{
			name: 'empty session override leaves remote binary selection to the planner',
			sessionCustomPath: '',
			providerCustomPath: '~/Provider Tools/grok',
			expected: undefined,
		},
		{
			name: 'leading and trailing spaces are preserved',
			sessionCustomPath: ' /remote/Session Tools/grok ',
			providerCustomPath: '/opt/Provider Tools/grok',
			expected: ' /remote/Session Tools/grok ',
		},
		{
			name: 'no overrides leaves remote binary selection to the planner',
			sessionCustomPath: undefined,
			providerCustomPath: undefined,
			expected: undefined,
		},
		{
			name: 'empty overrides leave remote binary selection to the planner',
			sessionCustomPath: '',
			providerCustomPath: '',
			expected: undefined,
		},
	])('resolves SSH $name without consulting the local host', async (testCase) => {
		const checkPath = found('/local/checked/grok');
		const getDetectedPath = detected('/local/detected/grok');
		const onWarn = vi.fn();

		const result = await resolveAgentBinary({
			sessionCustomPath: testCase.sessionCustomPath,
			providerCustomPath: testCase.providerCustomPath,
			sshEnabled: true,
			getDetectedPath,
			checkPath,
			onWarn,
		});

		expect(result).toBe(testCase.expected);
		expect(checkPath).not.toHaveBeenCalled();
		expect(getDetectedPath).not.toHaveBeenCalled();
		expect(onWarn).not.toHaveBeenCalled();
	});
});
