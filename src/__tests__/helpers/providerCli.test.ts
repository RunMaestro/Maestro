import { describe, expect, it } from 'vitest';
import { runProviderCli } from './providerCli';

describe('runProviderCli', () => {
	it('reports the exit code of a command that ends without reading its prompt', async () => {
		// More than a pipe holds, so the write is still pending when the command exits.
		const result = await runProviderCli(process.execPath, ['-e', 'process.exit(3)'], {
			cwd: process.cwd(),
			env: process.env,
			timeoutMs: 30_000,
			stdin: 'x'.repeat(4 * 1024 * 1024),
		});

		expect(result.code).toBe(3);
		expect(result.timedOut).toBe(false);
	});
});
