import type { execFileNoThrow } from '../launch/exec-file';
import { withPrivateTempFile } from './local-fs';
import type { OpenCodeSessionPort } from './types';

const OPENCODE_SESSION_TIMEOUT_MS = 60_000;

/**
 * OpenCode's own session export and import. Its store is a SQLite file a background server keeps
 * open, so Maestro never reads or writes that file for a translation.
 */
export function createOpenCodeSessionPort(options: {
	binary: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	execFile: typeof execFileNoThrow;
}): OpenCodeSessionPort {
	const run = (args: string[]) =>
		options.execFile(options.binary, ['session', ...args], options.cwd, {
			env: { ...process.env, ...options.env },
			timeout: OPENCODE_SESSION_TIMEOUT_MS,
		});
	return {
		exportSession: async (sessionId) => {
			const result = await run(['export', sessionId]);
			if (result.exitCode === 0) return Buffer.from(result.stdout);
			const output = `${result.stderr}\n${result.stdout}`.trim();
			// Only OpenCode's own answer proves the session is gone; any other failure refuses.
			if (/session not found/i.test(output)) return null;
			throw new Error(`OpenCode could not export the session: ${output || result.exitCode}`);
		},
		importSession: (document, directory) =>
			withPrivateTempFile('session.json', document, async (file) => {
				const result = await run(['import', file, '--directory', directory]);
				if (result.exitCode !== 0)
					throw new Error(
						`OpenCode refused the session import: ${`${result.stderr}\n${result.stdout}`.trim() || result.exitCode}`
					);
			}),
	};
}
