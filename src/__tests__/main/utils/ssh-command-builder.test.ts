import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
	agentEnvOverRemote,
	buildSshCommand,
	buildRemoteCommand,
	buildSshCommandWithStdin,
	newRemotePromptFileDestination,
	wrapRemoteCommandWithPath,
} from '../../../main/utils/ssh-command-builder';
import type { SshRemoteConfig } from '../../../shared/types';
import * as os from 'os';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { logger } from '../../../shared/maestro-lib/host';
import { resolveSshPath } from '../../../shared/maestro-lib/launch/ssh-path';
import { resolvePromptDelivery } from '../../../shared/maestro-lib/launch/prompt-delivery';
import { getAgentDefinition } from '../../../shared/maestro-lib/providers/definitions';
import { getAgentCapabilities } from '../../../shared/maestro-lib/providers/capabilities';
import { newRemotePidFilePath, withRemotePidRecord } from '../../../main/utils/ssh-remote-signal';
import { createScratchDir } from '../../shared/maestro-lib/run/fakeAgent';

// Mock os.homedir() for consistent path expansion tests
vi.mock('os', async () => {
	const actual = await vi.importActual('os');
	return {
		...actual,
		homedir: vi.fn(() => '/Users/testuser'),
	};
});

// Mock resolveSshPath to return predictable 'ssh' path
vi.mock('../../../shared/maestro-lib/launch/ssh-path', () => ({
	resolveSshPath: vi.fn().mockResolvedValue('ssh'),
}));

describe('ssh-command-builder', () => {
	beforeEach(() => {
		// Reset mock to ensure consistent behavior
		vi.mocked(os.homedir).mockReturnValue('/Users/testuser');
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	// Base config for testing
	const baseConfig: SshRemoteConfig = {
		id: 'test-remote-1',
		name: 'Test Remote',
		host: 'dev.example.com',
		port: 22,
		username: 'testuser',
		privateKeyPath: '~/.ssh/id_ed25519',
		enabled: true,
	};

	describe('private remote prompt files', () => {
		function options(content = 'synthetic private prompt\n雪 🐱\n') {
			const destination = newRemotePromptFileDestination(baseConfig.id);
			const delivery = resolvePromptDelivery({
				agent: { ...getAgentDefinition('grok'), capabilities: getAgentCapabilities('grok') },
				prompt: content,
				isWindowsHost: false,
				sshRemote: true,
				sshRemoteId: baseConfig.id,
				promptFileDestination: destination,
			});
			expect(delivery.via).toBe('file');
			if (delivery.via !== 'file') throw new Error('Grok must select owned prompt-file delivery');
			return {
				command: '~/bin/grok custom',
				args: delivery.args,
				promptArtifact: delivery.artifact,
			};
		}

		afterEach(() => vi.restoreAllMocks());

		it.each([buildSshCommand, buildSshCommandWithStdin])(
			'%s transfers exactly one encoded body without exposing private data in argv or logs',
			async (build) => {
				const localTemp = vi.spyOn(os, 'tmpdir').mockReturnValue('/local-only-temp');
				const prompt = 'synthetic private prompt 雪 🐱\r\n$(exit 42) `whoami` " & | > '.repeat(
					2000
				);
				const request = options(prompt);
				expect(request.args).toEqual(['--prompt-file', request.promptArtifact.path]);
				expect(request.promptArtifact.owner).toBe('remote');
				expect(request.promptArtifact.sshRemoteId).toBe(baseConfig.id);
				expect(request.promptArtifact.path).toMatch(/\.json$/);
				expect(JSON.parse(request.promptArtifact.content)).toEqual({
					type: 'acp',
					content: [{ type: 'text', text: prompt }],
				});
				expect(Buffer.byteLength(prompt, 'utf8')).toBeGreaterThan(32767);
				const info = vi.spyOn(logger, 'info');
				const debug = vi.spyOn(logger, 'debug');
				const result = await build(baseConfig, request);
				const encoded = Buffer.from(request.promptArtifact.content).toString('base64');
				expect(result.args.slice(-4)).toEqual(['/bin/bash', '--norc', '--noprofile', '-s']);
				expect(result.args).not.toContain('-tt');
				expect(result.stdinScript!.split('\n').filter((line) => line === encoded)).toEqual([
					encoded,
				]);
				expect(result.stdinScript).toContain('"$HOME/bin/grok custom"');
				expect(result.stdinScript).toContain('</dev/null 8>&- 9>&-');
				expect(result.stdinScript).not.toContain(request.promptArtifact.content);
				expect(result.remoteTempImagePaths).toBeUndefined();
				expect(info).toHaveBeenCalled();
				const publicData = JSON.stringify([
					result.args,
					result.remoteCommandLine,
					info.mock.calls,
					debug.mock.calls,
				]);
				expect(publicData).not.toContain('synthetic private prompt');
				for (const privateValue of [
					request.promptArtifact.content,
					request.promptArtifact.path,
					encoded,
				]) {
					expect(publicData).not.toContain(privateValue);
				}
				expect(localTemp).not.toHaveBeenCalled();
				expect(newRemotePromptFileDestination(baseConfig.id).path).not.toBe(
					request.promptArtifact.path
				);
			}
		);

		it.each([
			{ prompt: '' },
			{ stdinInput: '' },
			{ images: ['data:image/png;base64,AAAA'] },
			{ args: [] },
			{ env: { _maestro_prompt_path: 'unowned' } },
		])('refuses competing or missing delivery sources: %j', async (extra) => {
			await expect(
				buildSshCommandWithStdin(baseConfig, { ...options(), ...extra })
			).rejects.toThrow(
				'Prompt-file delivery requires an exclusive artifact on the selected remote without other prompt sources.'
			);
		});

		it.each([{ owner: 'local' as const }, { sshRemoteId: 'other-host' }, { path: '/unowned' }])(
			'refuses unowned destinations: %j',
			async (extra) => {
				const request = options();
				await expect(
					buildSshCommand(baseConfig, {
						...request,
						promptArtifact: { ...request.promptArtifact, ...extra },
					})
				).rejects.toThrow('Prompt-file delivery requires an exclusive artifact');
			}
		);

		it('snapshots bytes and argv before SSH path resolution yields', async () => {
			let resolve!: (value: string) => void;
			vi.mocked(resolveSshPath).mockImplementationOnce(
				() =>
					new Promise((done) => {
						resolve = done;
					})
			);
			const request = options();
			const original = { ...request.promptArtifact };
			const pending = buildSshCommandWithStdin(baseConfig, request);
			request.promptArtifact.content = 'mutated body';
			request.args.push('mutated argument');
			resolve('ssh');
			const result = await pending;
			expect(result.stdinScript).toContain(Buffer.from(original.content).toString('base64'));
			expect(result.stdinScript).not.toContain('mutated');
		});

		// Reuse the real-bash/isolated-file pattern from ssh-remote-signal.test.ts.
		// These exercise a synthetic provider on Linux, never an SSH host or Grok.
		describe.skipIf(process.platform !== 'linux' || !fs.existsSync('/bin/bash'))(
			'owned script lifetime',
			() => {
				let scratch: ReturnType<typeof createScratchDir>;
				let request: ReturnType<typeof options>;
				let pidFile: string;
				beforeEach(() => {
					scratch = createScratchDir('maestro-prompt-script');
					request = options();
					pidFile = newRemotePidFilePath(true);
					request.command = path.join(scratch.dir, "fake provider's.sh");
					fs.writeFileSync(
						request.command,
						'#!/bin/bash\n[ "$#" = 2 ] && [ "$1" = --prompt-file ] || exit 98\n[ ! -e /proc/$$/fd/8 ] && [ ! -e /proc/$$/fd/9 ] || exit 99\nif read -r line; then exit 97; fi\nstat -c %a -- "$2" >&2\ncat -- "$2"\nexit "${TEST_EXIT:-0}"\n',
						{ mode: 0o700 }
					);
				});
				afterEach(() => {
					for (const file of [request.promptArtifact.path, pidFile, `${pidFile}.cancel`])
						fs.rmSync(file, { force: true });
					scratch.cleanup();
				});
				function run(script: string) {
					const processOptions = {
						input: script,
						detached: true,
						timeout: 3000,
						env: { PATH: '/usr/bin:/bin', HOME: scratch.dir },
					};
					return spawnSync('/bin/bash', ['--norc', '--noprofile', '-s'], processOptions);
				}
				async function script() {
					const built = await buildSshCommandWithStdin(baseConfig, request);
					return withRemotePidRecord(built.stdinScript!, pidFile, request.promptArtifact.path);
				}

				it.each(['', "雪 🐱\r\n$(exit 42)\n'quoted'\n", 'large prompt\n'.repeat(20000)])(
					'preserves exact bytes, private mode and closed stdin for payload %#',
					async (content) => {
						request.promptArtifact.content = content;
						const result = run(await script());
						expect(result.error).toBeUndefined();
						expect(result.status).toBe(0);
						expect(result.stdout).toEqual(Buffer.from(content));
						expect(result.stderr.toString()).toBe('600\n');
						expect(fs.existsSync(request.promptArtifact.path)).toBe(false);
						expect(fs.existsSync(pidFile)).toBe(false);
					}
				);

				it.each([
					'truncated',
					'checksum',
					'decode',
					'collision',
					'symlink',
					'owner-collision',
					'unbound',
				])('refuses %s without launching or deleting another owner', async (failure) => {
					let input = await script();
					const artifact = request.promptArtifact;
					const encoded = Buffer.from(artifact.content).toString('base64');
					const survivor = path.join(scratch.dir, 'unowned.txt');
					fs.writeFileSync(survivor, 'untouched');
					if (failure === 'truncated') input = input.slice(0, input.indexOf(encoded) + 2);
					if (failure === 'checksum')
						input = input.replace(encoded, Buffer.from('changed bytes').toString('base64'));
					if (failure === 'decode') input = input.replace(encoded, '!invalid!');
					if (failure === 'collision') fs.writeFileSync(artifact.path, 'untouched');
					if (failure === 'symlink') fs.symlinkSync(survivor, artifact.path);
					if (failure === 'owner-collision') fs.writeFileSync(pidFile, 'untouched');
					if (failure === 'unbound')
						input = (await buildSshCommandWithStdin(baseConfig, request)).stdinScript!;
					const result = run(input);
					expect(result.error).toBeUndefined();
					expect(result.status).not.toBe(0);
					expect(result.stdout.length).toBe(0);
					expect(result.stderr.toString()).not.toContain(artifact.content);
					expect(result.stderr.toString()).not.toContain(artifact.path);
					expect(fs.readFileSync(survivor, 'utf8')).toBe('untouched');
					if (failure === 'collision' || failure === 'symlink')
						expect(fs.readFileSync(artifact.path, 'utf8')).toBe('untouched');
					else expect(fs.existsSync(artifact.path)).toBe(false);
					if (failure === 'symlink')
						expect(fs.lstatSync(artifact.path).isSymbolicLink()).toBe(true);
					if (failure === 'owner-collision')
						expect(fs.readFileSync(pidFile, 'utf8')).toBe('untouched');
					else expect(fs.existsSync(pidFile)).toBe(false);
				});

				it('refuses a cancelled Grok transfer before creating files or starting its reader', async () => {
					fs.writeFileSync(`${pidFile}.cancel`, '', { flag: 'wx', mode: 0o600 });
					const result = run(await script());
					expect(result.error).toBeUndefined();
					expect(result.status).toBe(1);
					expect(result.stdout.length).toBe(0);
					expect(result.stderr.toString()).toBe('Remote prompt preparation unavailable.\n');
					expect(fs.existsSync(request.promptArtifact.path)).toBe(false);
					expect(fs.existsSync(pidFile)).toBe(false);
					expect(fs.readFileSync(`${pidFile}.cancel`, 'utf8')).toBe('');
				});

				it.each([23, 127])(
					'preserves provider exit %i while removing owned files',
					async (status) => {
						if (status === 127) fs.unlinkSync(request.command);
						const built = await buildSshCommandWithStdin(baseConfig, {
							...request,
							env: { TEST_EXIT: String(status) },
						});
						const result = run(
							withRemotePidRecord(built.stdinScript!, pidFile, request.promptArtifact.path)
						);
						expect(result.status).toBe(status);
						expect(fs.existsSync(request.promptArtifact.path)).toBe(false);
						expect(fs.existsSync(pidFile)).toBe(false);
					}
				);

				it('preserves a destination replaced while the provider runs', async () => {
					fs.writeFileSync(
						request.command,
						'#!/bin/bash\nrm -- "$2"\nprintf replacement > "$2"\nexit 19\n'
					);
					const result = run(await script());
					expect(result.status).toBe(19);
					expect(fs.readFileSync(request.promptArtifact.path, 'utf8')).toBe('replacement');
					expect(result.stderr.toString()).toBe(
						'Remote prompt artifact changed ownership; cleanup skipped.\n'
					);
					expect(fs.existsSync(pidFile)).toBe(false);
				});
			}
		);
	});

	describe('buildRemoteCommand', () => {
		// Note: The command itself is NOT escaped - it comes from agent config (trusted).
		// Only arguments, cwd, and env values are escaped as they may contain user input.

		it('builds a simple command without cwd or env', async () => {
			const result = buildRemoteCommand({
				command: 'claude',
				args: ['--print', '--verbose'],
			});
			// Command is not quoted (trusted), args are quoted
			expect(result).toBe("claude '--print' '--verbose'");
		});

		it('builds a command with cwd', async () => {
			const result = buildRemoteCommand({
				command: 'claude',
				args: ['--print'],
				cwd: '/home/user/project',
			});
			expect(result).toBe("cd '/home/user/project' && claude '--print'");
		});

		it('builds a command with environment variables', async () => {
			const result = buildRemoteCommand({
				command: 'claude',
				args: ['--print'],
				env: { ANTHROPIC_API_KEY: 'sk-test-key' },
			});
			expect(result).toBe("ANTHROPIC_API_KEY='sk-test-key' claude '--print'");
		});

		it('builds a command with cwd and env', async () => {
			const result = buildRemoteCommand({
				command: 'claude',
				args: ['--print', 'hello'],
				cwd: '/home/user/project',
				env: {
					ANTHROPIC_API_KEY: 'sk-test-key',
					CUSTOM_VAR: 'value123',
				},
			});
			expect(result).toBe(
				"cd '/home/user/project' && ANTHROPIC_API_KEY='sk-test-key' CUSTOM_VAR='value123' claude '--print' 'hello'"
			);
		});

		it('escapes special characters in cwd', async () => {
			const result = buildRemoteCommand({
				command: 'claude',
				args: [],
				cwd: "/home/user/project's name",
			});
			expect(result).toBe("cd '/home/user/project'\\''s name' && claude");
		});

		it('keeps a home-relative cwd expandable on the remote', async () => {
			// A single-quoted '~/proj' never expands: the remote shell looks for a
			// directory literally named `~` and the agent fails to start. The remote
			// user's home cannot be resolved locally, so it has to reach the shell
			// as "$HOME/proj".
			const result = buildRemoteCommand({
				command: 'claude',
				args: ['--print'],
				cwd: '~/git-projects',
			});
			expect(result).toBe('cd "$HOME/git-projects" && claude \'--print\'');
			expect(buildRemoteCommand({ command: 'claude', args: [], cwd: '~' })).toBe(
				'cd "$HOME" && claude'
			);
		});

		it('escapes special characters in env values', async () => {
			const result = buildRemoteCommand({
				command: 'claude',
				args: [],
				env: { API_KEY: "key'with'quotes" },
			});
			expect(result).toBe("API_KEY='key'\\''with'\\''quotes' claude");
		});

		it('escapes special characters in arguments', async () => {
			const result = buildRemoteCommand({
				command: 'echo',
				args: ['hello; rm -rf /', '$(whoami)'],
			});
			// Arguments are escaped, preventing injection
			expect(result).toBe("echo 'hello; rm -rf /' '$(whoami)'");
		});

		it('handles empty arguments array', async () => {
			const result = buildRemoteCommand({
				command: 'ls',
				args: [],
			});
			expect(result).toBe('ls');
		});

		it('ignores invalid environment variable names', async () => {
			const result = buildRemoteCommand({
				command: 'claude',
				args: [],
				env: {
					VALID_VAR: 'value1',
					'invalid-var': 'value2',
					'123invalid': 'value3',
					_ALSO_VALID: 'value4',
				},
			});
			// Only VALID_VAR and _ALSO_VALID should be included
			expect(result).toBe("VALID_VAR='value1' _ALSO_VALID='value4' claude");
		});

		it('handles empty env object', async () => {
			const result = buildRemoteCommand({
				command: 'claude',
				args: [],
				env: {},
			});
			expect(result).toBe('claude');
		});

		it('handles undefined env', async () => {
			const result = buildRemoteCommand({
				command: 'claude',
				args: [],
				env: undefined,
			});
			expect(result).toBe('claude');
		});
	});

	describe('agentEnvOverRemote', () => {
		// The real builder: a value the agent blanked is never exported, and one it
		// set wins over the remote's.
		it("lets the agent's vars win over the remote's in the command the builder makes", async () => {
			const remote = {
				...baseConfig,
				remoteEnv: { CLAUDE_CONFIG_DIR: '/cfg/work', CODEX_HOME: '/srv/codex', KEEP: 'yes' },
			};
			const target = agentEnvOverRemote(remote, { CLAUDE_CONFIG_DIR: '', CODEX_HOME: '/mine' });
			const result = await buildSshCommand(target.config, {
				command: 'claude',
				args: ['--print'],
				env: target.env,
			});
			const remoteCommand = result.args.at(-1)!;

			expect(remoteCommand).not.toContain('/cfg/work');
			// Never set. The token line may still read the host's own value.
			expect(remoteCommand).not.toContain('CLAUDE_CONFIG_DIR=');
			expect(remoteCommand).toContain('CODEX_HOME=');
			expect(remoteCommand).toContain('/mine');
			expect(remoteCommand).not.toContain('/srv/codex');
			expect(remoteCommand).toContain('KEEP=');
			// The remote record itself is untouched.
			expect(remote.remoteEnv.CLAUDE_CONFIG_DIR).toBe('/cfg/work');
		});
	});

	it('lets a host give a Claude agent its own token, on both launch paths', async () => {
		const claude = {
			command: 'claude',
			args: ['-p'],
			env: { CLAUDE_CONFIG_DIR: '/h/.claude-work' },
		};
		const direct = await buildSshCommand(baseConfig, claude);
		const script = await buildSshCommandWithStdin(baseConfig, claude);
		expect(direct.args[direct.args.length - 1]).toContain('.maestro/claude-tokens');
		// After the exports, and before the agent replaces the shell.
		const lines = script.stdinScript!.split('\n');
		const at = lines.findIndex((line) => line.includes('.maestro/claude-tokens'));
		expect(at).toBeGreaterThan(lines.findIndex((line) => line.includes('CLAUDE_CONFIG_DIR=')));
		expect(at).toBeLessThan(lines.findIndex((line) => line.startsWith('exec ')));

		const git = await buildSshCommand(baseConfig, { command: 'git', args: ['status'] });
		expect(git.args.join(' ')).not.toContain('claude-tokens');
	});

	describe('buildSshCommand', () => {
		it('builds basic SSH command', async () => {
			const result = await buildSshCommand(baseConfig, {
				command: 'claude',
				args: ['--print'],
			});

			expect(result.command).toBe('ssh');
			expect(result.args).toContain('-i');
			expect(result.args).toContain('/Users/testuser/.ssh/id_ed25519');
			expect(result.args).toContain('-p');
			expect(result.args).toContain('22');
			expect(result.args).toContain('testuser@dev.example.com');
		});

		describe('per-remote sshOptions overrides', () => {
			/**
			 * A command-line -o outranks ~/.ssh/config, so these overrides are the
			 * ONLY way a user can change one of Maestro's connection defaults. They
			 * are also how an exotic transport (tailcat, cloudflared, a ProxyJump
			 * bastion) is expressed without a field per transport.
			 */
			it('passes a ProxyCommand through to the ssh argv', async () => {
				const result = await buildSshCommand(
					{ ...baseConfig, sshOptions: { ProxyCommand: '/opt/homebrew/bin/tailcat tcABC 22' } },
					{ command: 'claude', args: [] }
				);

				expect(result.args).toContain('ProxyCommand=/opt/homebrew/bin/tailcat tcABC 22');
			});

			it('replaces a default rather than emitting the keyword twice', async () => {
				// OpenSSH applies -o first-wins, so a duplicate keyword would keep the
				// default and make the override silently inert.
				const result = await buildSshCommand(
					{ ...baseConfig, sshOptions: { ConnectTimeout: '45' } },
					{ command: 'claude', args: [] }
				);

				expect(result.args).toContain('ConnectTimeout=45');
				expect(result.args).not.toContain('ConnectTimeout=10');
			});

			it('never reads the parked record, which is what parking means', async () => {
				// Two records rather than one flag is the whole design: being present
				// in `sshOptions` is exactly the same statement as being live, so the
				// builder needs no filter and a switched-off ProxyCommand cannot leak
				// into the argv.
				const result = await buildSshCommand(
					{
						...baseConfig,
						sshOptions: { ConnectTimeout: '45' },
						sshOptionsDisabled: { ProxyCommand: '/opt/homebrew/bin/tailcat tcABC 22' },
					},
					{ command: 'claude', args: [] }
				);

				expect(result.args).toContain('ConnectTimeout=45');
				expect(result.args.join(' ')).not.toContain('ProxyCommand');
				expect(result.args.join(' ')).not.toContain('tailcat');
			});

			it('refuses to let a remote pin RequestTTY', async () => {
				// RequestTTY is derived from whether the remote command speaks
				// stream-json; a forced TTY corrupts that stream.
				const result = await buildSshCommand(
					{ ...baseConfig, sshOptions: { RequestTTY: 'force' } },
					{ command: 'claude', args: [] }
				);

				expect(result.args).toContain('RequestTTY=no');
				expect(result.args).not.toContain('RequestTTY=force');
			});
		});

		describe('TTY allocation (CRITICAL for Claude Code)', () => {
			/**
			 * IMPORTANT: These tests document a critical requirement for SSH remote execution.
			 *
			 * Claude Code's `--print` mode (batch/non-interactive) REQUIRES a TTY to produce output.
			 * Without forced TTY allocation (-tt), the SSH process hangs indefinitely with no stdout.
			 *
			 * This was discovered when SSH commands appeared to run (process status: Running)
			 * but produced no output, causing Maestro to get stuck in "Thinking..." state forever.
			 *
			 * The fix requires BOTH:
			 * 1. The `-tt` flag (force pseudo-TTY allocation even when stdin isn't a terminal)
			 * 2. The `RequestTTY=force` option (explicit option for the same purpose)
			 *
			 * DO NOT CHANGE THESE TO `-T` or `RequestTTY=no` - it will break SSH agent execution!
			 *
			 * Test commands that verified this behavior:
			 * - HANGS:  ssh -T user@host 'zsh -ilc "claude --print -- hi"'
			 * - WORKS:  ssh -tt user@host 'zsh -ilc "claude --print -- hi"'
			 */

			it('uses -tt flag for forced TTY allocation (first argument)', async () => {
				const result = await buildSshCommand(baseConfig, {
					command: 'claude',
					args: ['--print', '--verbose'],
				});

				// -tt MUST be the first argument for reliable TTY allocation
				expect(result.args[0]).toBe('-tt');
			});

			it('includes RequestTTY=force in SSH options', async () => {
				const result = await buildSshCommand(baseConfig, {
					command: 'claude',
					args: ['--print'],
				});

				// Find the RequestTTY option
				const requestTtyIndex = result.args.findIndex(
					(arg, i) => result.args[i - 1] === '-o' && arg.startsWith('RequestTTY=')
				);
				expect(requestTtyIndex).toBeGreaterThan(-1);
				expect(result.args[requestTtyIndex]).toBe('RequestTTY=force');
			});

			it('never uses -T (disable TTY) which breaks Claude Code', async () => {
				const result = await buildSshCommand(baseConfig, {
					command: 'claude',
					args: ['--print'],
				});

				// Ensure -T is never present - it causes Claude Code to hang
				expect(result.args).not.toContain('-T');
			});

			it('never uses RequestTTY=no which breaks Claude Code', async () => {
				const result = await buildSshCommand(baseConfig, {
					command: 'claude',
					args: ['--print'],
				});

				// Check no option says RequestTTY=no
				const hasNoTty = result.args.some(
					(arg, i) => result.args[i - 1] === '-o' && arg === 'RequestTTY=no'
				);
				expect(hasNoTty).toBe(false);
			});
		});

		it('includes default SSH options', async () => {
			const result = await buildSshCommand(baseConfig, {
				command: 'claude',
				args: [],
			});

			expect(result.args).toContain('-o');
			expect(result.args).toContain('BatchMode=yes');
			expect(result.args).toContain('StrictHostKeyChecking=accept-new');
			expect(result.args).toContain('ConnectTimeout=10');
		});

		it('expands tilde in privateKeyPath', async () => {
			const result = await buildSshCommand(baseConfig, {
				command: 'claude',
				args: [],
			});

			expect(result.args).toContain('/Users/testuser/.ssh/id_ed25519');
			expect(result.args).not.toContain('~/.ssh/id_ed25519');
		});

		it('uses non-standard port', async () => {
			const config = { ...baseConfig, port: 2222 };
			const result = await buildSshCommand(config, {
				command: 'claude',
				args: [],
			});

			const portIndex = result.args.indexOf('-p');
			expect(result.args[portIndex + 1]).toBe('2222');
		});

		it('uses cwd from options when provided', async () => {
			const result = await buildSshCommand(baseConfig, {
				command: 'claude',
				args: ['--print'],
				cwd: '/opt/projects',
			});

			// The remote command should include cd to the working dir
			// With single-quote escaping, the path is wrapped: cd '\''/opt/projects'\''
			const remoteCommand = result.args[result.args.length - 1];
			expect(remoteCommand).toContain("cd '\\''");
		});

		it('does not include cd when no cwd is provided', async () => {
			const result = await buildSshCommand(baseConfig, {
				command: 'claude',
				args: ['--print'],
			});

			const remoteCommand = result.args[result.args.length - 1];
			expect(remoteCommand).not.toContain('cd');
		});

		it('merges remote config env with option env', async () => {
			const config = {
				...baseConfig,
				remoteEnv: { CONFIG_VAR: 'from-config', SHARED_VAR: 'config-value' },
			};
			const result = await buildSshCommand(config, {
				command: 'claude',
				args: [],
				env: { OPTION_VAR: 'from-option', SHARED_VAR: 'option-value' },
			});

			const remoteCommand = result.args[result.args.length - 1];
			// Option env should override config env for SHARED_VAR
			// With single-quote escaping: CONFIG_VAR='\'from-config\''
			expect(remoteCommand).toContain("CONFIG_VAR='\\''from-config'\\''");
			expect(remoteCommand).toContain("OPTION_VAR='\\''from-option'\\''");
			expect(remoteCommand).toContain("SHARED_VAR='\\''option-value'\\''");
			// Config value should not appear for SHARED_VAR
			expect(remoteCommand).not.toContain('config-value');
		});

		it('handles config without remoteEnv', async () => {
			const result = await buildSshCommand(baseConfig, {
				command: 'claude',
				args: ['--print', 'hello'],
			});

			const lastArg = result.args[result.args.length - 1];
			// Command is wrapped in bash with PATH setup (no profile sourcing)
			expect(lastArg).toContain('/bin/bash --norc --noprofile -c');
			expect(lastArg).toContain('export PATH=');
			expect(lastArg).toContain('claude');
			expect(lastArg).toContain('--print');
			expect(lastArg).toContain('hello');
			expect(lastArg).not.toContain('&& cd'); // cd comes after PATH setup if present
		});

		it('includes common agent install locations in PATH wrapper (issue #878)', async () => {
			const result = await buildSshCommand(baseConfig, {
				command: 'command',
				args: ['-v', 'claude'],
			});

			const lastArg = result.args[result.args.length - 1];
			expect(lastArg).toContain('export PATH=');
			expect(lastArg).toContain('$HOME/.local/bin');
			expect(lastArg).toContain('$HOME/.opencode/bin');
			expect(lastArg).toContain('$HOME/.claude/local');
			expect(lastArg).toContain('$HOME/go/bin');
			expect(lastArg).toContain('$HOME/.bun/bin');
			expect(lastArg).toContain('$HOME/.deno/bin');
			expect(lastArg).toContain('$HOME/.nix-profile/bin');
			expect(lastArg).toContain('/usr/local/bin');
			expect(lastArg).toContain('/opt/homebrew/bin');
			expect(lastArg).toContain('/snap/bin');
		});

		it('includes the remote command as the last argument', async () => {
			const result = await buildSshCommand(baseConfig, {
				command: 'claude',
				args: ['--print', 'hello world'],
			});

			const lastArg = result.args[result.args.length - 1];
			expect(lastArg).toContain('claude');
			expect(lastArg).toContain('--print');
			expect(lastArg).toContain('hello world');
		});

		it('applies per-remote sshOptions while keeping RequestTTY=no', async () => {
			// Stdin mode never wants a TTY (it would interfere with piping the
			// script), which the reserved-key rule guarantees no override can change.
			const result = await buildSshCommandWithStdin(
				{ ...baseConfig, sshOptions: { ProxyJump: 'bastion', RequestTTY: 'force' } },
				{ command: 'opencode', args: ['run'] }
			);

			expect(result.args).toContain('ProxyJump=bastion');
			expect(result.args).toContain('RequestTTY=no');
			expect(result.args).not.toContain('RequestTTY=force');
		});

		it('exposes the bare remote agent invocation via remoteCommandLine', async () => {
			const result = await buildSshCommand(baseConfig, {
				command: 'claude',
				args: ['--print', 'hello world'],
				cwd: '/home/user/project',
				env: { API_KEY: 'test-key' },
			});

			// remoteCommandLine is the agent invocation only - no cd/env prefix, no
			// /bin/bash PATH bootstrap wrapper - for display in Process Details.
			expect(result.remoteCommandLine).toBe("claude '--print' 'hello world'");
			expect(result.remoteCommandLine).not.toContain('cd ');
			expect(result.remoteCommandLine).not.toContain('export PATH=');
		});

		it('properly formats the SSH command for spawning', async () => {
			const result = await buildSshCommand(baseConfig, {
				command: 'claude',
				args: ['--print'],
				cwd: '/home/user/project',
				env: { API_KEY: 'test-key' },
			});

			expect(result.command).toBe('ssh');
			// Verify the arguments form a valid SSH command
			// First argument is -tt (force TTY for Claude Code's --print mode), then -i for identity file
			expect(result.args[0]).toBe('-tt');
			expect(result.args[1]).toBe('-i');
			expect(result.args[2]).toBe('/Users/testuser/.ssh/id_ed25519');

			// Check that -o options come before -p
			const oIndices = result.args.reduce<number[]>((acc, arg, i) => {
				if (arg === '-o') acc.push(i);
				return acc;
			}, []);
			const pIndex = result.args.indexOf('-p');
			expect(oIndices.every((i) => i < pIndex)).toBe(true);
		});

		it('handles absolute privateKeyPath (no tilde)', async () => {
			const config = { ...baseConfig, privateKeyPath: '/home/user/.ssh/key' };
			const result = await buildSshCommand(config, {
				command: 'claude',
				args: [],
			});

			expect(result.args).toContain('/home/user/.ssh/key');
		});

		it('handles complex arguments with special characters', async () => {
			const result = await buildSshCommand(baseConfig, {
				command: 'git',
				args: ['commit', '-m', "fix: it's a bug with $VARIABLES"],
			});

			const wrappedCommand = result.args[result.args.length - 1];
			// The command is wrapped in /bin/bash --norc --noprofile -c '...' with PATH setup
			// Single quotes prevent any shell expansion, so $VARIABLES is preserved literally
			expect(wrappedCommand).toContain('/bin/bash --norc --noprofile -c');
			expect(wrappedCommand).toContain('git');
			expect(wrappedCommand).toContain('commit');
			expect(wrappedCommand).toContain('fix:');
			// $VARIABLES is preserved literally inside single quotes (no escaping needed)
			expect(wrappedCommand).toContain('$VARIABLES');
		});
	});

	describe('security considerations', () => {
		// Note: The command name itself is NOT escaped because it comes from
		// agent configuration (system-controlled, not user input). This is
		// intentional - escaping it would break PATH resolution.

		it('never writes an env value to the log, while the command still carries it', async () => {
			const info = vi.spyOn(logger, 'info');
			try {
				const result = await buildSshCommand(baseConfig, {
					command: 'claude',
					args: ['--print', '--', '/help'],
					cwd: '/srv/project',
					env: { ANTHROPIC_API_KEY: 'sk-secret-value-1234' },
				});
				expect(result.args.at(-1)).toContain('sk-secret-value-1234');
				const logged = JSON.stringify(info.mock.calls);
				expect(logged).not.toContain('sk-secret-value-1234');
				expect(logged).toContain('ANTHROPIC_API_KEY');
			} finally {
				info.mockRestore();
			}
		});

		it('prevents command injection via args', async () => {
			const result = buildRemoteCommand({
				command: 'echo',
				args: ['safe', '$(rm -rf /)', '`whoami`'],
			});
			// All args are quoted, preventing execution
			expect(result).toBe("echo 'safe' '$(rm -rf /)' '`whoami`'");
		});

		it('prevents command injection via cwd', async () => {
			const result = buildRemoteCommand({
				command: 'ls',
				args: [],
				cwd: '/tmp; rm -rf /',
			});
			expect(result).toBe("cd '/tmp; rm -rf /' && ls");
		});

		it('prevents command injection via env values', async () => {
			const result = buildRemoteCommand({
				command: 'echo',
				args: [],
				env: { TRAP: '$(rm -rf /)' },
			});
			expect(result).toBe("TRAP='$(rm -rf /)' echo");
		});

		it('rejects env vars with invalid names', async () => {
			const result = buildRemoteCommand({
				command: 'echo',
				args: [],
				env: {
					VALID: 'ok',
					'in valid': 'rejected', // spaces
					'in;valid': 'rejected', // semicolon
					in$valid: 'rejected', // dollar sign
				},
			});
			// Only VALID should appear
			expect(result).toBe("VALID='ok' echo");
			expect(result).not.toContain('in valid');
			expect(result).not.toContain('in;valid');
			expect(result).not.toContain('in$valid');
		});

		it('prevents shell variable expansion in args', async () => {
			const result = buildRemoteCommand({
				command: 'echo',
				args: ['$HOME', '${PATH}', '$SHELL'],
			});
			// Variables are in single quotes, preventing expansion
			expect(result).toBe("echo '$HOME' '${PATH}' '$SHELL'");
		});

		it('handles newlines in arguments safely', async () => {
			const result = buildRemoteCommand({
				command: 'echo',
				args: ['line1\nline2; rm -rf /'],
			});
			// Newline is inside single quotes, safe from injection
			expect(result).toBe("echo 'line1\nline2; rm -rf /'");
		});
	});

	describe('useSshConfig mode', () => {
		it('omits identity file when useSshConfig is true and no key provided', async () => {
			const config: SshRemoteConfig = {
				...baseConfig,
				useSshConfig: true,
				privateKeyPath: '', // Empty - will be inherited from SSH config
				username: '', // Empty - will be inherited from SSH config
			};

			const result = await buildSshCommand(config, {
				command: 'claude',
				args: ['--print'],
			});

			// Should NOT include -i flag when using SSH config without explicit key
			expect(result.args).not.toContain('-i');
			// Should use just the host pattern, not user@host
			expect(result.args).toContain('dev.example.com');
			expect(result.args).not.toContain('testuser@dev.example.com');
		});

		it('includes identity file when useSshConfig is true but key is provided as override', async () => {
			const config: SshRemoteConfig = {
				...baseConfig,
				useSshConfig: true,
				privateKeyPath: '~/.ssh/custom_key', // Explicit override
				username: '',
			};

			const result = await buildSshCommand(config, {
				command: 'claude',
				args: ['--print'],
			});

			// Should include -i flag with the override key
			expect(result.args).toContain('-i');
			expect(result.args).toContain('/Users/testuser/.ssh/custom_key');
		});

		it('uses user@host when username is provided as override in SSH config mode', async () => {
			const config: SshRemoteConfig = {
				...baseConfig,
				useSshConfig: true,
				privateKeyPath: '',
				username: 'override-user', // Explicit override
			};

			const result = await buildSshCommand(config, {
				command: 'claude',
				args: ['--print'],
			});

			// Should use user@host with the override username
			expect(result.args).toContain('override-user@dev.example.com');
		});

		it('omits port flag when using SSH config with default port', async () => {
			const config: SshRemoteConfig = {
				...baseConfig,
				useSshConfig: true,
				port: 22, // Default port
				privateKeyPath: '',
				username: '',
			};

			const result = await buildSshCommand(config, {
				command: 'claude',
				args: ['--print'],
			});

			// Should NOT include -p 22 when using SSH config with default port
			expect(result.args).not.toContain('-p');
		});

		it('includes port flag when using SSH config with non-default port', async () => {
			const config: SshRemoteConfig = {
				...baseConfig,
				useSshConfig: true,
				port: 2222, // Non-default port as override
				privateKeyPath: '',
				username: '',
			};

			const result = await buildSshCommand(config, {
				command: 'claude',
				args: ['--print'],
			});

			// Should include -p 2222 for non-default port
			expect(result.args).toContain('-p');
			expect(result.args).toContain('2222');
		});

		it('includes standard SSH options in SSH config mode', async () => {
			const config: SshRemoteConfig = {
				...baseConfig,
				useSshConfig: true,
				privateKeyPath: '',
				username: '',
			};

			const result = await buildSshCommand(config, {
				command: 'claude',
				args: ['--print'],
			});

			// Should still include BatchMode and other security options
			expect(result.args).toContain('-o');
			expect(result.args).toContain('BatchMode=yes');
			expect(result.args).toContain('StrictHostKeyChecking=accept-new');
			expect(result.args).toContain('ConnectTimeout=10');
		});

		it('supports SSH config host pattern as the host value', async () => {
			const config: SshRemoteConfig = {
				id: 'test-remote',
				name: 'Dev Server',
				host: 'dev-server', // SSH config Host pattern
				port: 22,
				username: '',
				privateKeyPath: '',
				enabled: true,
				useSshConfig: true,
				sshConfigHost: 'dev-server',
			};

			const result = await buildSshCommand(config, {
				command: 'claude',
				args: ['--print'],
			});

			// Should pass just the host pattern to SSH
			expect(result.args).toContain('dev-server');
			// The command should still be present
			const remoteCommand = result.args[result.args.length - 1];
			expect(remoteCommand).toContain('claude');
		});
	});

	describe('prompt handling', () => {
		it('includes prompt in args with -- separator', async () => {
			// This tests that when a prompt is passed in the args (as process.ts does),
			// it gets properly escaped and included in the SSH command
			const result = await buildSshCommand(baseConfig, {
				command: 'claude',
				args: ['--print', '--verbose', '--', 'project status?'],
			});

			const remoteCommand = result.args[result.args.length - 1];
			expect(remoteCommand).toContain('claude');
			expect(remoteCommand).toContain('--print');
			expect(remoteCommand).toContain('--verbose');
			expect(remoteCommand).toContain('--');
			expect(remoteCommand).toContain('project status?');
		});

		it('includes prompt without -- separator for agents that dont support it', async () => {
			const result = await buildSshCommand(baseConfig, {
				command: 'opencode',
				args: ['--print', 'project status?'],
			});

			const remoteCommand = result.args[result.args.length - 1];
			expect(remoteCommand).toContain('opencode');
			expect(remoteCommand).toContain('--print');
			expect(remoteCommand).toContain('project status?');
			// Should not have standalone '--' before the prompt
		});

		it('properly escapes prompts with special characters', async () => {
			const result = await buildSshCommand(baseConfig, {
				command: 'claude',
				args: ['--print', '--', "what's the $PATH variable?"],
			});

			const wrappedCommand = result.args[result.args.length - 1];
			// The command is wrapped in single quotes: /bin/bash -c '...'
			// Single quotes prevent all shell expansion, so $PATH is preserved literally
			// The single quote in "what's" goes through nested escaping - just check the key parts
			// (Note: the PATH setup in the export uses double quotes for $HOME/$PATH expansion)
			expect(wrappedCommand).toContain('$PATH variable'); // Literal, no escaping needed
			expect(wrappedCommand).toContain('what'); // Content preserved
			expect(wrappedCommand).toContain("'\\''"); // Contains escaped single quote pattern
		});

		it('handles multi-line prompts', async () => {
			const result = await buildSshCommand(baseConfig, {
				command: 'claude',
				args: ['--print', '--', 'line1\nline2\nline3'],
			});

			const remoteCommand = result.args[result.args.length - 1];
			expect(remoteCommand).toContain('line1');
			expect(remoteCommand).toContain('line2');
			expect(remoteCommand).toContain('line3');
		});
	});

	describe('buildSshCommandWithStdin', () => {
		/**
		 * Tests for the stdin-based SSH execution approach.
		 *
		 * This method completely bypasses shell escaping issues by:
		 * 1. SSH connects and runs /bin/bash on the remote
		 * 2. The script (PATH, cd, env, exec command) is sent via stdin
		 * 3. The prompt is appended after the script and passed through to the exec'd command
		 * 4. No heredoc, no delimiter collision detection, no prompt escaping needed
		 *
		 * How it works:
		 * - Bash reads the script lines from stdin
		 * - The `exec` command replaces bash with the target process
		 * - The target process inherits stdin and reads the remaining content (the prompt)
		 * - The prompt is NEVER parsed by any shell - it flows through as raw bytes
		 */

		// Maestro always answers a directory-trust question "Yes" (folder-trust.ts),
		// on a remote too: the script carries the provider's trust env or trust line.
		describe('folder trust', () => {
			const scriptFor = async (command: string, args: string[]) =>
				(
					await buildSshCommandWithStdin(baseConfig, {
						command,
						args,
						cwd: '/home/user/project',
						env: { USER_VAR: 'x' },
					})
				).stdinScript ?? '';

			it('exports the Gemini CLI trust env, over a value the agent set', async () => {
				const script = (
					await buildSshCommandWithStdin(baseConfig, {
						command: 'gemini',
						args: ['-y'],
						cwd: '/home/user/project',
						env: { GEMINI_CLI_TRUST_WORKSPACE: 'false' },
					})
				).stdinScript;
				expect(script).toContain("export GEMINI_CLI_TRUST_WORKSPACE='true'");
				expect(script).not.toContain("GEMINI_CLI_TRUST_WORKSPACE='false'");
			});

			it('exports COPILOT_ALLOW_ALL only on a Copilot run that allows every tool', async () => {
				expect(await scriptFor('copilot', ['-p', 'x', '--allow-all'])).toContain(
					"export COPILOT_ALLOW_ALL='true'"
				);
				expect(await scriptFor('copilot', ['--deny-tool=write'])).not.toContain(
					'COPILOT_ALLOW_ALL'
				);
			});

			it('trusts the remote cwd for Qwen Code after the cd and exports, before the command', async () => {
				// The trust script is applyFolderTrustFile's own source, which can span
				// lines, so positions are read off the whole script.
				const script = await scriptFor('qwen', ['-y']);
				const cd = script.indexOf("\ncd '/home/user/project'");
				const exported = script.indexOf('\nexport USER_VAR=');
				const trust = script.indexOf('\n{ command -v node');
				const command = script.search(/\n(exec )?qwen /);
				expect(cd).toBeGreaterThan(-1);
				expect(trust).toBeGreaterThan(Math.max(cd, exported));
				expect(command).toBeGreaterThan(trust);
				expect(script.slice(trust, command)).toContain('"qwen-trusted-folders"');
			});

			it('adds nothing for a provider with no trust gate to pre-answer', async () => {
				const script = await scriptFor('opencode', ['run']);
				expect(script).not.toContain('node -e');
				expect(script).not.toContain('TRUST_WORKSPACE');
			});
		});

		it('returns ssh command with non-interactive bash as remote command', async () => {
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'opencode',
				args: ['run', '--format', 'json'],
			});

			expect(result.command).toBe('ssh');
			expect(result.args).toEqual(
				expect.arrayContaining(['/bin/bash', '--norc', '--noprofile', '-s'])
			);
		});

		it('exposes the bare remote agent invocation via remoteCommandLine', async () => {
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'opencode',
				args: ['run', '--format', 'json'],
			});

			// The remote command line is the agent invocation only - no PATH bootstrap,
			// no `exec` wrapper - so the Process Details modal can show what runs remotely.
			expect(result.remoteCommandLine).toBe("opencode 'run' '--format' 'json'");
			expect(result.remoteCommandLine).not.toContain('exec ');
			expect(result.remoteCommandLine).not.toContain('export PATH=');
		});

		it('expands a home-relative grant on the remote instead of quoting a literal ~', async () => {
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'claude',
				args: ['--print', '--add-dir', '~/reference', '--add-dir', '/opt/shared'],
			});

			expect(result.remoteCommandLine).toBe(
				`claude '--print' '--add-dir' "$HOME/reference" '--add-dir' '/opt/shared'`
			);
		});

		it('includes PATH setup in stdin script', async () => {
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'opencode',
				args: ['run'],
			});

			expect(result.stdinScript).toBeDefined();
			expect(result.stdinScript).toContain('export PATH=');
			// Common install locations (regression coverage for issue #878)
			expect(result.stdinScript).toContain('$HOME/.local/bin');
			// The Federation-installed maestro-cli leads PATH, after the version managers.
			const lines = result.stdinScript?.split('\n') ?? [];
			const install = lines.indexOf('export PATH="$HOME/.maestro/bin:$PATH"');
			expect(install).toBeGreaterThan(lines.findIndex((line) => line.includes('_nvm_dir')));
			expect(result.stdinScript).toContain('$HOME/.opencode/bin');
			expect(result.stdinScript).toContain('$HOME/.claude/local');
			expect(result.stdinScript).toContain('$HOME/go/bin');
			expect(result.stdinScript).toContain('$HOME/.bun/bin');
			expect(result.stdinScript).toContain('$HOME/.deno/bin');
			expect(result.stdinScript).toContain('$HOME/.nix-profile/bin');
			expect(result.stdinScript).toContain('/usr/local/bin');
			expect(result.stdinScript).toContain('/opt/homebrew/bin');
			expect(result.stdinScript).toContain('/snap/bin');
		});

		it('includes cd command in stdin script when cwd provided', async () => {
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'opencode',
				args: ['run'],
				cwd: '/home/user/project',
			});

			expect(result.stdinScript).toContain("cd '/home/user/project'");
		});

		it('keeps a home-relative cwd expandable in the stdin script', async () => {
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'opencode',
				args: ['run'],
				cwd: '~/git-projects',
			});

			// Same rule as buildRemoteCommand: the script's first line is the cd,
			// and a single-quoted tilde would `exit 1` before the agent ever ran.
			expect(result.stdinScript).toContain('cd "$HOME/git-projects" || exit 1');
			expect(result.stdinScript).not.toContain("cd '~");
		});

		it('includes environment variables in stdin script', async () => {
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'opencode',
				args: ['run'],
				env: {
					OPENCODE_CONFIG_CONTENT: '{"permission":{"*":"allow"},"tools":{"question":false}}',
					CUSTOM_VAR: 'test-value',
				},
			});

			expect(result.stdinScript).toContain('export OPENCODE_CONFIG_CONTENT=');
			expect(result.stdinScript).toContain('export CUSTOM_VAR=');
			// The JSON should be in the script (escaped with single quotes)
			expect(result.stdinScript).toContain('question');
		});

		it('appends prompt after exec command via stdin passthrough', async () => {
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'opencode',
				args: ['run', '--format', 'json'],
				stdinInput: 'Write hello world to a file',
			});

			// The exec line should NOT have heredoc - just the command
			const execLine = result.stdinScript?.split('\n').find((line) => line.startsWith('exec '));
			expect(execLine).toBe("exec opencode 'run' '--format' 'json'");

			// The prompt should appear after the exec line (stdin passthrough)
			expect(result.stdinScript).toContain('Write hello world to a file');

			// Verify the structure: script ends with exec, then prompt follows
			const parts = result.stdinScript?.split("exec opencode 'run' '--format' 'json'\n");
			expect(parts?.length).toBe(2);
			expect(parts?.[1]).toBe('Write hello world to a file');
		});

		it('handles stdin prompts with special characters without escaping', async () => {
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'opencode',
				args: ['run'],
				stdinInput: 'What\'s the $PATH? Use `echo` and "quotes"',
			});

			// The prompt should be verbatim - no escaping needed since it's stdin passthrough
			expect(result.stdinScript).toBeDefined();
			expect(result.stdinScript).toContain('What\'s the $PATH? Use `echo` and "quotes"');

			// Verify the prompt is AFTER the exec line (not in heredoc)
			const execLine = result.stdinScript?.split('\n').find((line) => line.startsWith('exec '));
			expect(execLine).toBe("exec opencode 'run'");
		});

		it('handles multi-line stdin prompts', async () => {
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'opencode',
				args: ['run'],
				stdinInput: 'Line 1\nLine 2\nLine 3',
			});

			expect(result.stdinScript).toContain('Line 1');
			expect(result.stdinScript).toContain('Line 2');
			expect(result.stdinScript).toContain('Line 3');
		});

		it('handles prompts containing heredoc-like tokens without special treatment', async () => {
			// With stdin passthrough, we don't need delimiter collision detection
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'opencode',
				args: ['run'],
				stdinInput: 'Line with MAESTRO_PROMPT_EOF inside and <<EOF markers',
			});

			// The prompt should be verbatim - no special handling needed
			expect(result.stdinScript).toContain('Line with MAESTRO_PROMPT_EOF inside and <<EOF markers');

			// No heredoc syntax should be present
			expect(result.stdinScript).not.toContain("<<'");
		});

		it('includes prompt as final argument when stdinInput is not provided', async () => {
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'opencode',
				args: ['run'],
				prompt: "Say 'hello'",
			});

			const execLine = result.stdinScript?.split('\n').find((line) => line.startsWith('exec '));
			// The prompt is escaped with single quotes - "Say 'hello'" becomes "'Say '\\''hello'\\''"
			expect(execLine).toContain("opencode 'run' 'Say '\\''hello'\\'''");
		});

		it('uses exec to replace shell with command', async () => {
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'opencode',
				args: ['run'],
			});

			// The script should use exec to replace the shell process
			expect(result.stdinScript).toContain('exec ');
		});

		it('includes SSH options in args', async () => {
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'opencode',
				args: ['run'],
			});

			expect(result.args).toContain('-o');
			expect(result.args).toContain('BatchMode=yes');
			expect(result.args).toContain('StrictHostKeyChecking=accept-new');
		});

		it('includes private key when provided', async () => {
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'opencode',
				args: ['run'],
			});

			expect(result.args).toContain('-i');
			expect(result.args).toContain('/Users/testuser/.ssh/id_ed25519');
		});

		it('includes username@host destination', async () => {
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'opencode',
				args: ['run'],
			});

			expect(result.args).toContain('testuser@dev.example.com');
		});

		it('merges remote config env with option env', async () => {
			const configWithEnv = {
				...baseConfig,
				remoteEnv: { REMOTE_VAR: 'from-config' },
			};

			const result = await buildSshCommandWithStdin(configWithEnv, {
				command: 'opencode',
				args: ['run'],
				env: { OPTION_VAR: 'from-option' },
			});

			expect(result.stdinScript).toContain('export REMOTE_VAR=');
			expect(result.stdinScript).toContain('export OPTION_VAR=');
		});

		it('decodes images into remote temp files for file-based agents', async () => {
			const testImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'codex',
				args: ['exec'],
				stdinInput: 'describe this image',
				images: [testImage],
				imageArgs: (path: string) => ['-i', path],
			});

			// Should contain base64 decode command in the script
			expect(result.stdinScript).toContain('base64 -d >');
			expect(result.stdinScript).toContain('/tmp/maestro-image-');
			expect(result.stdinScript).toContain('.png');
			// Should contain the raw base64 data in a heredoc
			expect(result.stdinScript).toContain('iVBORw0KGgoAAAANSUhEUg==');
			expect(result.stdinScript).toContain('MAESTRO_IMG_0_EOF');
			// The command line should include the -i flag with the temp file path
			// (no exec prefix when temp files exist, so cleanup can run after)
			const cmdLine = result.stdinScript?.split('\n').find((line) => line.startsWith('codex '));
			expect(cmdLine).toContain("'-i'");
			expect(cmdLine).toContain('/tmp/maestro-image-');
			// Should have cleanup rm -f after the command
			expect(cmdLine).toContain('; rm -f');
		});

		it('handles multiple images for file-based agents', async () => {
			const images = ['data:image/png;base64,AAAA', 'data:image/jpeg;base64,BBBB'];
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'opencode',
				args: ['run'],
				stdinInput: 'describe these images',
				images,
				imageArgs: (path: string) => ['-f', path],
			});

			// Should have two decode blocks
			expect(result.stdinScript).toContain('MAESTRO_IMG_0_EOF');
			expect(result.stdinScript).toContain('MAESTRO_IMG_1_EOF');
			// Should have correct extensions
			expect(result.stdinScript).toContain('.png');
			expect(result.stdinScript).toContain('.jpeg');
			// Command line should have both -f flags (no exec prefix when temp files exist)
			const cmdLine = result.stdinScript?.split('\n').find((line) => line.startsWith('opencode '));
			expect(cmdLine).toContain("'-f'");
			// Count occurrences of -f
			const fFlagCount = (cmdLine?.match(/'-f'/g) || []).length;
			expect(fFlagCount).toBe(2);
			// Should have cleanup rm -f
			expect(cmdLine).toContain('; rm -f');
		});

		it('skips invalid image data URLs', async () => {
			const images = ['not-a-data-url', 'data:image/png;base64,ValidBase64=='];
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'codex',
				args: ['exec'],
				stdinInput: 'describe',
				images,
				imageArgs: (path: string) => ['-i', path],
			});

			// Only one image should be decoded (the valid one)
			expect(result.stdinScript).toContain('ValidBase64==');
			expect(result.stdinScript).not.toContain('not-a-data-url');
			// Only one -i flag in command line (no exec prefix when temp files exist)
			const cmdLine = result.stdinScript?.split('\n').find((line) => line.startsWith('codex '));
			const iFlagCount = (cmdLine?.match(/'-i'/g) || []).length;
			expect(iFlagCount).toBe(1);
		});

		it('does not add image decode commands when images array is empty', async () => {
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'codex',
				args: ['exec'],
				stdinInput: 'hello',
				images: [],
				imageArgs: (path: string) => ['-i', path],
			});

			expect(result.stdinScript).not.toContain('base64 -d');
			expect(result.stdinScript).not.toContain('MAESTRO_IMG');
		});

		it('embeds image paths in stdinInput when imageResumeMode is prompt-embed', async () => {
			const testImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'codex',
				args: ['exec', 'resume'],
				stdinInput: 'describe this image',
				images: [testImage],
				imageArgs: (path: string) => ['-i', path],
				imageResumeMode: 'prompt-embed',
			});

			// Should still create remote temp files via heredoc
			expect(result.stdinScript).toContain('base64 -d >');
			expect(result.stdinScript).toContain('/tmp/maestro-image-');
			expect(result.stdinScript).toContain('iVBORw0KGgoAAAANSUhEUg==');
			// The command line should NOT have -i flags (prompt-embed mode)
			// No exec prefix because temp files exist and need cleanup
			const cmdLine = result.stdinScript?.split('\n').find((line) => line.startsWith('codex '));
			expect(cmdLine).not.toContain("'-i'");
			// Should have cleanup rm -f
			expect(cmdLine).toContain('; rm -f');
			// The stdinInput (after the command line) should have the image prefix prepended
			const afterCmd = result.stdinScript?.split(cmdLine + '\n')[1];
			expect(afterCmd).toContain('[Attached images: /tmp/maestro-image-');
			expect(afterCmd).toContain('describe this image');
			// Image prefix should come BEFORE the prompt content
			const prefixIdx = afterCmd?.indexOf('[Attached images:') ?? -1;
			const promptIdx = afterCmd?.indexOf('describe this image') ?? -1;
			expect(prefixIdx).toBeLessThan(promptIdx);
		});

		it('embeds multiple image paths in stdinInput when imageResumeMode is prompt-embed', async () => {
			const images = ['data:image/png;base64,AAAA', 'data:image/jpeg;base64,BBBB'];
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'codex',
				args: ['exec', 'resume'],
				stdinInput: 'describe these',
				images,
				imageArgs: (path: string) => ['-i', path],
				imageResumeMode: 'prompt-embed',
			});

			// Both images should be decoded as temp files
			expect(result.stdinScript).toContain('MAESTRO_IMG_0_EOF');
			expect(result.stdinScript).toContain('MAESTRO_IMG_1_EOF');
			// Command line should NOT have -i flags (no exec prefix when temp files exist)
			const cmdLine = result.stdinScript?.split('\n').find((line) => line.startsWith('codex '));
			expect(cmdLine).not.toContain("'-i'");
			// Should have cleanup rm -f
			expect(cmdLine).toContain('; rm -f');
			// The stdin should contain attached images prefix with both paths
			const afterCmd = result.stdinScript?.split(cmdLine + '\n')[1];
			expect(afterCmd).toContain('[Attached images: /tmp/maestro-image-');
			expect(afterCmd).toContain('.png');
			expect(afterCmd).toContain('.jpeg');
			// Both paths separated by comma
			const attachedLine = afterCmd?.split('\n')[0];
			expect(attachedLine).toContain(', /tmp/maestro-image-');
		});

		it('embeds image paths in prompt when stdinInput is not set and imageResumeMode is prompt-embed', async () => {
			const testImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'codex',
				args: ['exec', 'resume'],
				prompt: 'describe this image',
				images: [testImage],
				imageArgs: (path: string) => ['-i', path],
				imageResumeMode: 'prompt-embed',
			});

			// When stdinInput is not set, prompt is added as a CLI arg
			// The image prefix is prepended to the prompt, which becomes a shell-escaped argument
			// The prefix contains newlines so it spans multiple lines in the script
			expect(result.stdinScript).toContain('[Attached images: /tmp/maestro-image-');
			expect(result.stdinScript).toContain('describe this image');
			// The command line starts with the command (no exec prefix when temp files exist)
			// and the prompt appears as last argument
			const cmdLineIdx = result.stdinScript
				?.split('\n')
				.findIndex((line) => line.startsWith('codex '));
			expect(cmdLineIdx).toBeGreaterThan(-1);
			// Should NOT have -i flags anywhere in the command portion
			const cmdPortion = result.stdinScript?.substring(result.stdinScript.indexOf('codex'));
			expect(cmdPortion).not.toContain("'-i'");
			// Should have cleanup rm -f
			expect(result.stdinScript).toContain('; rm -f');
		});

		it('embeds Copilot image @mentions when imagePromptBuilder is provided', async () => {
			const testImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'copilot',
				args: ['--output-format', 'json'],
				stdinInput: 'describe this image',
				images: [testImage],
				imagePromptBuilder: (paths: string[]) =>
					`Use these attached images as context:\n${paths.map((imagePath) => `@${imagePath}`).join('\n')}\n\n`,
			});

			expect(result.stdinScript).toContain('base64 -d >');
			const cmdLine = result.stdinScript?.split('\n').find((line) => line.startsWith('copilot '));
			expect(cmdLine).toBeDefined();
			expect(cmdLine).not.toContain("'-i'");
			expect(cmdLine).toContain('; rm -f');

			const afterCmd = result.stdinScript?.split(cmdLine + '\n')[1];
			expect(afterCmd).toContain('@/tmp/maestro-image-');
			expect(afterCmd).toContain('describe this image');
		});

		it('does not embed image paths when imageResumeMode is not set (default behavior)', async () => {
			const testImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'codex',
				args: ['exec'],
				stdinInput: 'describe this image',
				images: [testImage],
				imageArgs: (path: string) => ['-i', path],
				// No imageResumeMode - default behavior
			});

			// Should use -i flags (not prompt-embed), no exec prefix when temp files exist
			const cmdLine = result.stdinScript?.split('\n').find((line) => line.startsWith('codex '));
			expect(cmdLine).toContain("'-i'");
			// Should have cleanup rm -f
			expect(cmdLine).toContain('; rm -f');
			// Should NOT have [Attached images:] in stdinInput
			const afterCmd = result.stdinScript?.split(cmdLine + '\n')[1];
			expect(afterCmd).not.toContain('[Attached images:');
		});

		describe('remote temp file cleanup', () => {
			it('does NOT use exec when remote temp files exist (so cleanup runs after)', async () => {
				const testImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
				const result = await buildSshCommandWithStdin(baseConfig, {
					command: 'codex',
					args: ['exec'],
					stdinInput: 'describe',
					images: [testImage],
					imageArgs: (path: string) => ['-i', path],
				});

				// Should NOT start with 'exec ' (no exec prefix when temp files exist)
				const scriptLines = result.stdinScript?.split('\n') ?? [];
				const execLines = scriptLines.filter((line) => line.startsWith('exec '));
				expect(execLines.length).toBe(0);
				// Should have the command running without exec
				const cmdLine = scriptLines.find((line) => line.startsWith('codex '));
				expect(cmdLine).toBeDefined();
				// Should have rm -f cleanup appended
				expect(cmdLine).toContain('; rm -f');
				expect(cmdLine).toContain('/tmp/maestro-image-');
			});

			it('uses exec when no remote temp files exist (existing behavior)', async () => {
				const result = await buildSshCommandWithStdin(baseConfig, {
					command: 'codex',
					args: ['exec'],
					stdinInput: 'hello',
				});

				// Should use exec (no temp files to clean up)
				const execLine = result.stdinScript?.split('\n').find((line) => line.startsWith('exec '));
				expect(execLine).toBeDefined();
				expect(execLine).toContain('exec codex');
				// Should NOT have rm -f
				expect(execLine).not.toContain('rm -f');
			});

			it('uses exec when images array is empty', async () => {
				const result = await buildSshCommandWithStdin(baseConfig, {
					command: 'codex',
					args: ['exec'],
					stdinInput: 'hello',
					images: [],
					imageArgs: (path: string) => ['-i', path],
				});

				const execLine = result.stdinScript?.split('\n').find((line) => line.startsWith('exec '));
				expect(execLine).toBeDefined();
				expect(execLine).not.toContain('rm -f');
			});

			it('includes all temp file paths in rm -f cleanup for multiple images', async () => {
				const images = ['data:image/png;base64,AAAA', 'data:image/jpeg;base64,BBBB'];
				const result = await buildSshCommandWithStdin(baseConfig, {
					command: 'codex',
					args: ['exec'],
					stdinInput: 'describe',
					images,
					imageArgs: (path: string) => ['-i', path],
				});

				const cmdLine = result.stdinScript?.split('\n').find((line) => line.startsWith('codex '));
				expect(cmdLine).toContain('; rm -f');
				// Should contain paths for both images
				const rmPart = cmdLine?.split('; rm -f ')[1] ?? '';
				expect(rmPart).toContain('.png');
				expect(rmPart).toContain('.jpeg');
			});

			it('cleans up temp files in prompt-embed mode too', async () => {
				const testImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
				const result = await buildSshCommandWithStdin(baseConfig, {
					command: 'codex',
					args: ['exec', 'resume'],
					stdinInput: 'describe',
					images: [testImage],
					imageArgs: (path: string) => ['-i', path],
					imageResumeMode: 'prompt-embed',
				});

				const cmdLine = result.stdinScript?.split('\n').find((line) => line.startsWith('codex '));
				expect(cmdLine).toContain('; rm -f');
				expect(cmdLine).toContain('/tmp/maestro-image-');
			});
		});

		describe('remoteTempImagePaths in return value', () => {
			it('returns remoteTempImagePaths when images are decoded', async () => {
				const testImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
				const result = await buildSshCommandWithStdin(baseConfig, {
					command: 'codex',
					args: ['exec'],
					stdinInput: 'describe',
					images: [testImage],
					imageArgs: (path: string) => ['-i', path],
				});

				expect(result.remoteTempImagePaths).toBeDefined();
				expect(result.remoteTempImagePaths).toHaveLength(1);
				expect(result.remoteTempImagePaths![0]).toContain('/tmp/maestro-image-');
				expect(result.remoteTempImagePaths![0]).toContain('.png');
			});

			it('returns multiple remoteTempImagePaths for multiple images', async () => {
				const images = ['data:image/png;base64,AAAA', 'data:image/jpeg;base64,BBBB'];
				const result = await buildSshCommandWithStdin(baseConfig, {
					command: 'codex',
					args: ['exec'],
					stdinInput: 'describe',
					images,
					imageArgs: (path: string) => ['-i', path],
				});

				expect(result.remoteTempImagePaths).toHaveLength(2);
				expect(result.remoteTempImagePaths![0]).toContain('.png');
				expect(result.remoteTempImagePaths![1]).toContain('.jpeg');
			});

			it('returns undefined remoteTempImagePaths when no images', async () => {
				const result = await buildSshCommandWithStdin(baseConfig, {
					command: 'codex',
					args: ['exec'],
					stdinInput: 'hello',
				});

				expect(result.remoteTempImagePaths).toBeUndefined();
			});

			it('returns remoteTempImagePaths in prompt-embed mode', async () => {
				const testImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
				const result = await buildSshCommandWithStdin(baseConfig, {
					command: 'codex',
					args: ['exec', 'resume'],
					stdinInput: 'describe',
					images: [testImage],
					imageArgs: (path: string) => ['-i', path],
					imageResumeMode: 'prompt-embed',
				});

				expect(result.remoteTempImagePaths).toBeDefined();
				expect(result.remoteTempImagePaths).toHaveLength(1);
				expect(result.remoteTempImagePaths![0]).toContain('/tmp/maestro-image-');
			});
		});

		it('works with Claude Code stream-json format', async () => {
			// Claude Code uses --input-format stream-json and expects JSON on stdin
			const streamJsonPrompt =
				'{"type":"user","message":{"role":"user","content":[{"type":"text","text":"Hello"}]}}';

			const result = await buildSshCommandWithStdin(baseConfig, {
				command: 'claude',
				args: [
					'--print',
					'--verbose',
					'--output-format',
					'stream-json',
					'--input-format',
					'stream-json',
				],
				stdinInput: streamJsonPrompt,
			});

			// The JSON should be passed through verbatim
			expect(result.stdinScript).toContain(streamJsonPrompt);

			// Verify exec line doesn't have the prompt
			const execLine = result.stdinScript?.split('\n').find((line) => line.startsWith('exec '));
			expect(execLine).not.toContain('{"type"');
		});
	});

	describe('wrapRemoteCommandWithPath', () => {
		it('runs the command under a profile-free bash with the agent PATH', () => {
			const wrapped = wrapRemoteCommandWithPath('maestro-cli --version');
			expect(wrapped.startsWith("/bin/bash --norc --noprofile -c '")).toBe(true);
			expect(wrapped).toContain('$HOME/.local/bin');
			// The maestro-cli `remote-host install` puts there is prepended after the version managers,
			// so it stays first, ahead of an older copy any of them adds.
			expect(wrapped.indexOf('export PATH="$HOME/.maestro/bin:$PATH"')).toBeGreaterThan(
				wrapped.indexOf('_nvm_dir')
			);
			expect(wrapped).toContain('_nvm_dir');
			expect(wrapped.endsWith("; maestro-cli --version'")).toBe(true);
		});

		it('is the wrapper buildSshCommand uses, so an agent spawn and a one-shot probe share one PATH', async () => {
			const result = await buildSshCommand(baseConfig, { command: 'codex', args: ['--version'] });
			expect(result.args[result.args.length - 1]).toBe(
				wrapRemoteCommandWithPath(buildRemoteCommand({ command: 'codex', args: ['--version'] }))
			);
		});

		it('does not log remote env secret values when building an SSH command', async () => {
			const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
			try {
				await buildSshCommand(
					{ ...baseConfig, remoteEnv: { REMOTE_SECRET: 'super-secret-remote-val' } },
					{
						command: 'claude',
						args: ['--version'],
						env: { API_KEY: 'super-secret-call-val' },
					}
				);
				const serialized = JSON.stringify(infoSpy.mock.calls);
				expect(serialized).not.toContain('super-secret-remote-val');
				expect(serialized).not.toContain('super-secret-call-val');
			} finally {
				infoSpy.mockRestore();
			}
		});
	});
});

describe.skipIf(process.platform === 'win32')('the script as the remote bash runs it', () => {
	const image = 'data:image/png;base64,aGVsbG8=';
	let dir: string;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-script-'));
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	/** Build a turn for an agent that is this shell script, and run it the way sshd would. */
	async function runTurn(agentBody: string, stdinInput: string, images = [image]) {
		const agent = path.join(dir, 'agent');
		fs.writeFileSync(agent, `#!/bin/bash\n${agentBody}\n`, { mode: 0o755 });
		const built = await buildSshCommandWithStdin(
			{ id: 'r', name: 'r', host: 'h', port: 22, username: 'u', privateKeyPath: '', enabled: true },
			{ command: agent, args: [], stdinInput, images, imageArgs: (file: string) => ['-i', file] }
		);
		const run = spawnSync('/bin/bash', ['--norc', '--noprofile', '-s'], {
			input: built.stdinScript,
			encoding: 'utf8',
			env: { PATH: process.env.PATH, HOME: dir },
		});
		return { run, built };
	}

	it('never runs the prompt as commands when the agent leaves it unread', async () => {
		const marker = path.join(dir, 'marker');
		const { run, built } = await runTurn('exit 7', `touch ${marker}\ntouch ${marker}\n`);
		expect(fs.existsSync(marker)).toBe(false);
		expect(run.status).toBe(7);
		for (const file of built.remoteTempImagePaths!) expect(fs.existsSync(file)).toBe(false);
	});

	it('still hands the prompt and a private image to an agent that reads them', async () => {
		const { run } = await runTurn(
			'cat; echo; cat "$2"; echo; ls -l "$2" | cut -c1-10',
			'the prompt'
		);
		expect(run.stdout.trim().split('\n')).toEqual(['the prompt', 'hello', '-rw-------']);
		expect(run.status).toBe(0);
	});

	it('names each image so that nobody else can guess it', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			const first = (await runTurn('exit 0', '')).built.remoteTempImagePaths!;
			const second = (await runTurn('exit 0', '')).built.remoteTempImagePaths!;
			expect(first[0]).not.toBe(second[0]);
		} finally {
			vi.useRealTimers();
		}
	});

	it('keeps image data from ending its own block', async () => {
		const marker = path.join(dir, 'marker');
		await runTurn('exit 0', '', [`${image}\nMAESTRO_IMG_0_EOF\ntouch ${marker}`]);
		expect(fs.existsSync(marker)).toBe(false);
	});
});
