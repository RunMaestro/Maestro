/**
 * Tests for src/main/utils/agent-args.ts
 *
 * Covers buildAgentArgs, applyAgentConfigOverrides, getContextWindowValue, and
 * replaceModelArg.
 */

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import path from 'node:path';
import {
	buildAgentArgs,
	buildAdditionalDirArgs,
	applyAgentConfigOverrides,
	getContextWindowValue,
	placeSubcommandArgs,
	replaceModelArg,
	inheritedSpawnEnv,
	placeResumeSelectorLast,
	GrokModelEffortError,
	grokLaunchArgsProblem,
	type GrokEffortMenu,
} from '../../../main/utils/agent-args';
import { grokLaunchArgsProblem as processGrokLaunchArgsProblem } from '../../../main/process-manager/types';
import { grokLaunchArgsProblem as sharedGrokLaunchArgsProblem } from '../../../shared/maestro-lib/launch/agent-args';
import {
	AGENT_DEFINITIONS,
	ANTIGRAVITY_READ_ONLY_SETTINGS,
	getAgentDefinition,
} from '../../../main/agents/definitions';
import type { AgentConfig } from '../../../main/agents';
import { logger as mockLogger } from '../../../main/utils/logger';
import { setMaestroLibLogger } from '../../../shared/maestro-lib/host';
import { noteEffortRejection, resetEffortRejections } from '../../../shared/effortRejection';
import { readAntigravityModelEffortArgs } from '../../../shared/antigravityModels';
import { isolateAgentEnv } from '../../helpers/agentEnvIsolation';

/**
 * Helper to create a minimal AgentConfig for testing.
 * Only the fields relevant to agent-args are populated.
 */
function makeAgent(overrides: Partial<AgentConfig> = {}): AgentConfig {
	return {
		id: 'test-agent',
		name: 'Test Agent',
		binaryName: 'test',
		command: 'test',
		args: ['--default'],
		available: true,
		capabilities: {} as AgentConfig['capabilities'],
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// buildAgentArgs
// ---------------------------------------------------------------------------
// The library logs and reports through its host (shared/maestro-lib/host.ts),
// which the real desktop modules register into on load. They are mocked here,
// so register the mocks instead.
setMaestroLibLogger(mockLogger);

describe('buildAgentArgs', () => {
	it('returns baseArgs when agent is null', () => {
		const result = buildAgentArgs(null, { baseArgs: ['--foo', '--bar'] });
		expect(result).toEqual(['--foo', '--bar']);
	});

	it('returns baseArgs when agent is undefined', () => {
		const result = buildAgentArgs(undefined, { baseArgs: ['--foo'] });
		expect(result).toEqual(['--foo']);
	});

	// -- batchModePrefix --
	it('adds batchModePrefix before baseArgs when prompt provided', () => {
		const agent = makeAgent({ batchModePrefix: ['run'] });
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			prompt: 'hello',
		});
		expect(result[0]).toBe('run');
		expect(result).toEqual(['run', '--print']);
	});

	it('does not add batchModePrefix when no prompt', () => {
		const agent = makeAgent({ batchModePrefix: ['run'] });
		const result = buildAgentArgs(agent, { baseArgs: ['--print'] });
		expect(result).toEqual(['--print']);
	});

	// -- forceBatchMode --
	// Regression: when a Cue template variable like {{CUE_SOURCE_OUTPUT}}
	// substituted to `""`, the empty-string prompt was falsy and dropped
	// batch-mode args. For Codex specifically, that meant spawning `codex`
	// (interactive TUI) instead of `codex exec` (batch), which died with
	// "Error: stdin is not a terminal" since Cue provides no TTY.
	it('adds batchModePrefix with empty prompt when forceBatchMode is true', () => {
		const agent = makeAgent({ batchModePrefix: ['exec'] });
		const result = buildAgentArgs(agent, {
			baseArgs: [],
			prompt: '',
			forceBatchMode: true,
		});
		expect(result).toEqual(['exec']);
	});

	it('adds batchModeArgs with empty prompt when forceBatchMode is true', () => {
		const agent = makeAgent({ batchModeArgs: ['--skip-git'] });
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			prompt: '',
			forceBatchMode: true,
		});
		expect(result).toEqual(['--print', '--skip-git']);
	});

	it('adds jsonOutputArgs with empty prompt when forceBatchMode is true', () => {
		const agent = makeAgent({ jsonOutputArgs: ['--json'] });
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			prompt: '',
			forceBatchMode: true,
		});
		expect(result).toEqual(['--print', '--json']);
	});

	it('still skips batch args with empty prompt when forceBatchMode is false', () => {
		const agent = makeAgent({
			batchModePrefix: ['exec'],
			batchModeArgs: ['--skip-git'],
			jsonOutputArgs: ['--json'],
		});
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			prompt: '',
		});
		expect(result).toEqual(['--print']);
	});

	// -- batchModeArgs --
	it('adds batchModeArgs when prompt provided', () => {
		const agent = makeAgent({ batchModeArgs: ['--skip-git'] });
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			prompt: 'hello',
		});
		expect(result).toEqual(['--print', '--skip-git']);
	});

	it('does not add batchModeArgs when no prompt', () => {
		const agent = makeAgent({ batchModeArgs: ['--skip-git'] });
		const result = buildAgentArgs(agent, { baseArgs: ['--print'] });
		expect(result).toEqual(['--print']);
	});

	// -- jsonOutputArgs --
	it('adds jsonOutputArgs when prompt provided and not already present', () => {
		const agent = makeAgent({ jsonOutputArgs: ['--format', 'json'] });
		const result = buildAgentArgs(agent, { baseArgs: ['--print'], prompt: 'hello' });
		expect(result).toEqual(['--print', '--format', 'json']);
	});

	it('does not add jsonOutputArgs for interactive sessions without a prompt', () => {
		const agent = makeAgent({ jsonOutputArgs: ['--format', 'json'] });
		const result = buildAgentArgs(agent, { baseArgs: ['--print'] });
		expect(result).toEqual(['--print']);
	});

	it('does not duplicate jsonOutputArgs when exact sequence already present', () => {
		const agent = makeAgent({ jsonOutputArgs: ['--format', 'json'] });
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print', '--format', 'json'],
			prompt: 'hello',
		});
		// '--format json' exact sequence is already in baseArgs, so jsonOutputArgs should not be added
		expect(result).toEqual(['--print', '--format', 'json']);
	});

	it('does not duplicate jsonOutputArgs when same flag key present with different value', () => {
		const agent = makeAgent({ jsonOutputArgs: ['--format', 'json'] });
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print', '--format', 'stream'],
			prompt: 'hello',
		});
		// '--format' flag key is already present, so jsonOutputArgs should not be added
		expect(result).toEqual(['--print', '--format', 'stream']);
	});

	it('skips jsonOutputArgs when prompt is empty', () => {
		const agent = makeAgent({ jsonOutputArgs: ['--format', 'json'] });
		const result = buildAgentArgs(agent, { baseArgs: ['--print'], prompt: '' });
		expect(result).toEqual(['--print']);
	});

	it('does not false-match jsonOutputArgs on bare value token', () => {
		const agent = makeAgent({ jsonOutputArgs: ['--output-format', 'json'] });
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print', 'json'],
			prompt: 'hello',
		});
		// 'json' is a positional arg, not the '--output-format' flag, so jsonOutputArgs should be added
		expect(result).toEqual(['--print', 'json', '--output-format', 'json']);
	});

	// -- workingDirArgs --
	it('prepends workingDirArgs when cwd provided', () => {
		// Codex treats `-C` as a root-level global flag - it must appear before
		// any subcommand (e.g. `exec`) or it is silently ignored (#959).
		const agent = makeAgent({
			workingDirArgs: (dir: string) => ['-C', dir],
		});
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			cwd: '/home/user/project',
		});
		expect(result).toEqual(['-C', '/home/user/project', '--print']);
	});

	it('places workingDirArgs before batchModePrefix subcommand', () => {
		// Regression: -C must land before `exec` so Codex picks up the cwd.
		const agent = makeAgent({
			batchModePrefix: ['exec'],
			workingDirArgs: (dir: string) => ['-C', dir],
		});
		const result = buildAgentArgs(agent, {
			baseArgs: ['--json'],
			prompt: 'do stuff',
			cwd: '/home/user/project',
		});
		expect(result).toEqual(['-C', '/home/user/project', 'exec', '--json']);
	});

	it('does not add workingDirArgs when cwd is not provided', () => {
		const agent = makeAgent({
			workingDirArgs: (dir: string) => ['-C', dir],
		});
		const result = buildAgentArgs(agent, { baseArgs: ['--print'] });
		expect(result).toEqual(['--print']);
	});

	// -- readOnlyArgs --
	it('adds readOnlyArgs when readOnlyMode is true', () => {
		const agent = makeAgent({ readOnlyArgs: ['--agent', 'plan'] });
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			readOnlyMode: true,
		});
		expect(result).toEqual(['--print', '--agent', 'plan']);
	});

	it('uses readOnlyArgsOverride instead of the agent readOnlyArgs on a read-only spawn', () => {
		const agent = makeAgent({ readOnlyArgs: ['--permission-mode', 'plan'] });
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			readOnlyMode: true,
			readOnlyArgsOverride: ['--restricted', '--tools', 'Read'],
		});
		expect(result).toEqual(['--print', '--restricted', '--tools', 'Read']);
	});

	it('ignores readOnlyArgsOverride when the spawn is not read-only', () => {
		const agent = makeAgent({ readOnlyArgs: ['--permission-mode', 'plan'] });
		expect(
			buildAgentArgs(agent, {
				baseArgs: ['--print'],
				permissionMode: 'full',
				readOnlyArgsOverride: ['--restricted'],
			})
		).toEqual(['--print']);
	});

	it('does not add readOnlyArgs when readOnlyMode is false', () => {
		const agent = makeAgent({ readOnlyArgs: ['--agent', 'plan'] });
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			readOnlyMode: false,
		});
		expect(result).toEqual(['--print']);
	});

	// -- modelArgs --
	it('adds modelArgs when modelId provided', () => {
		const agent = makeAgent({
			modelArgs: (model: string) => ['--model', model],
		});
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			modelId: 'claude-3-opus',
		});
		expect(result).toEqual(['--print', '--model', 'claude-3-opus']);
	});

	it('does not add modelArgs when modelId is not provided', () => {
		const agent = makeAgent({
			modelArgs: (model: string) => ['--model', model],
		});
		const result = buildAgentArgs(agent, { baseArgs: ['--print'] });
		expect(result).toEqual(['--print']);
	});

	// -- yoloModeArgs --
	it('adds yoloModeArgs when yoloMode is true', () => {
		const agent = makeAgent({ yoloModeArgs: ['--dangerously-bypass'] });
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			yoloMode: true,
		});
		expect(result).toEqual(['--print', '--dangerously-bypass']);
	});

	it('does not add yoloModeArgs when yoloMode is false', () => {
		const agent = makeAgent({ yoloModeArgs: ['--dangerously-bypass'] });
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			yoloMode: false,
		});
		expect(result).toEqual(['--print']);
	});

	// -- permissionMode --
	it('adds fullAccessArgs when permissionMode is full', () => {
		const agent = makeAgent({ fullAccessArgs: ['--bypass-all'] });
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			permissionMode: 'full',
		});
		expect(result).toContain('--bypass-all');
	});

	it('falls back to yoloModeArgs when permissionMode is full and fullAccessArgs absent', () => {
		const agent = makeAgent({ yoloModeArgs: ['--dangerously-bypass'] });
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			permissionMode: 'full',
		});
		expect(result).toContain('--dangerously-bypass');
	});

	it('adds no bypass args when permissionMode is standard', () => {
		const agent = makeAgent({
			fullAccessArgs: ['--bypass-all'],
			yoloModeArgs: ['--dangerously-bypass'],
			readOnlyArgs: ['--plan'],
		});
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			permissionMode: 'standard',
		});
		expect(result).not.toContain('--bypass-all');
		expect(result).not.toContain('--dangerously-bypass');
		expect(result).not.toContain('--plan');
	});

	it('omits Codex batch bypass args in Standard mode', () => {
		const codex = makeAgent({
			batchModeArgs: ['--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check'],
			skipBatchModeArgsInStandardMode: true,
		});
		const result = buildAgentArgs(codex, {
			baseArgs: ['--json'],
			prompt: 'fix bug',
			permissionMode: 'standard',
		});
		expect(result).toEqual(['--json']);
	});

	it('omits provider batch auto-approval args in Standard mode', () => {
		for (const toolType of ['qwen3-coder', 'hermes', 'factory-droid', 'grok']) {
			const agent = getAgentDefinition(toolType)!;
			const result = buildAgentArgs(agent, {
				baseArgs: [],
				prompt: 'review this change',
				permissionMode: 'standard',
			});
			for (const arg of agent.batchModeArgs ?? []) expect(result, toolType).not.toContain(arg);
		}
	});

	it('adds readOnlyArgs when permissionMode is readonly', () => {
		const agent = makeAgent({ readOnlyArgs: ['--permission-mode', 'plan'] });
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			permissionMode: 'readonly',
		});
		expect(result).toContain('--permission-mode');
		expect(result).toContain('plan');
	});

	it('permissionMode full takes precedence over legacy readOnlyMode: true', () => {
		const agent = makeAgent({
			fullAccessArgs: ['--bypass-all'],
			readOnlyArgs: ['--plan'],
		});
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			permissionMode: 'full',
			readOnlyMode: true, // should be ignored when permissionMode is set
		});
		expect(result).toContain('--bypass-all');
		expect(result).not.toContain('--plan');
	});

	it('permissionMode standard suppresses bypass args even when yoloMode: true is also passed', () => {
		const agent = makeAgent({ yoloModeArgs: ['--dangerously-bypass'] });
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			permissionMode: 'standard',
			yoloMode: true, // should be ignored when permissionMode is set
		});
		expect(result).not.toContain('--dangerously-bypass');
	});

	// -- real claude-code definition: full access is what grants the bypass --
	it("claude-code with permissionMode 'full' adds --dangerously-skip-permissions", () => {
		const claude = AGENT_DEFINITIONS.find((agent) => agent.id === 'claude-code');
		expect(claude).toBeDefined();
		const result = buildAgentArgs(makeAgent(claude!), {
			baseArgs: ['--print'],
			prompt: 'do the thing',
			permissionMode: 'full',
		});
		expect(result).toContain('--dangerously-skip-permissions');
	});

	it('claude-code with an unset permissionMode (no yoloMode) does NOT add --dangerously-skip-permissions', () => {
		// Resolution of an unset permissionMode -> full access now happens in the
		// renderer (resolveTabPermissionMode), NOT here. buildAgentArgs still
		// treats a literal undefined as non-full, so callers MUST resolve first.
		const claude = AGENT_DEFINITIONS.find((agent) => agent.id === 'claude-code');
		expect(claude).toBeDefined();
		const result = buildAgentArgs(makeAgent(claude!), {
			baseArgs: ['--print'],
			prompt: 'do the thing',
			permissionMode: undefined,
		});
		expect(result).not.toContain('--dangerously-skip-permissions');
	});

	it('claude-code read-only turns run in plan mode with the shell tools off', () => {
		const claude = getAgentDefinition('claude-code')!;
		const baseArgs = buildAgentArgs(claude as never, {
			baseArgs: claude.args,
			prompt: 'review this',
			readOnlyMode: true,
		});
		// The user's own custom args are appended later and must not undo it.
		const { args } = applyAgentConfigOverrides(claude, baseArgs, {
			readOnlyMode: true,
			sessionCustomArgs: '--allowedTools=Bash --disallowedTools=WebFetch',
		});

		expect(args).toEqual(expect.arrayContaining(['--permission-mode', 'plan']));
		for (const tool of ['Bash', 'PowerShell', 'Monitor', 'WebFetch']) {
			expect(args).toContain(`--disallowedTools=${tool}`);
		}
	});

	it('claude-code keeps its shell tools in every other mode', () => {
		const claude = getAgentDefinition('claude-code')!;
		for (const permissionMode of ['full', 'standard', undefined] as const) {
			const args = buildAgentArgs(claude as never, {
				baseArgs: claude.args,
				prompt: 'do the thing',
				permissionMode,
			});
			expect(args.some((arg) => arg.startsWith('--disallowedTools'))).toBe(false);
		}
	});

	it('deduplicates Codex bypass flag when batch and yolo args both include it', () => {
		const agent = makeAgent({
			batchModeArgs: ['--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check'],
			yoloModeArgs: ['--dangerously-bypass-approvals-and-sandbox'],
		});
		const result = buildAgentArgs(agent, {
			baseArgs: ['--json'],
			prompt: 'fix bug',
			yoloMode: true,
		});
		expect(result).toEqual([
			'--json',
			'--dangerously-bypass-approvals-and-sandbox',
			'--skip-git-repo-check',
		]);
	});

	it('does not deduplicate positional args when deduplicating flags', () => {
		const agent = makeAgent({
			batchModeArgs: ['--dangerously-bypass-approvals-and-sandbox'],
			yoloModeArgs: ['--dangerously-bypass-approvals-and-sandbox'],
		});
		const result = buildAgentArgs(agent, {
			baseArgs: ['input-a', 'input-a'],
			prompt: 'fix bug',
			yoloMode: true,
		});
		expect(result).toEqual(['input-a', 'input-a', '--dangerously-bypass-approvals-and-sandbox']);
	});

	// -- resumeArgs --
	it('adds resumeArgs when agentSessionId provided', () => {
		const agent = makeAgent({
			resumeArgs: (sid: string) => ['--resume', sid],
		});
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			agentSessionId: 'sess-123',
		});
		expect(result).toEqual(['--print', '--resume', 'sess-123']);
	});

	it('does not add resumeArgs when agentSessionId is not provided', () => {
		const agent = makeAgent({
			resumeArgs: (sid: string) => ['--resume', sid],
		});
		const result = buildAgentArgs(agent, { baseArgs: ['--print'] });
		expect(result).toEqual(['--print']);
	});

	// -- ephemeralFork (side questions) --
	it('appends ephemeralForkArgs after the resume selector when ephemeralFork is set', () => {
		const agent = makeAgent({
			resumeArgs: (sid: string) => ['--resume', sid],
			ephemeralForkArgs: ['--fork-session', '--no-session-persistence'],
		});
		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			agentSessionId: 'sess-123',
			ephemeralFork: true,
		});
		expect(result).toEqual([
			'--print',
			'--resume',
			'sess-123',
			'--fork-session',
			'--no-session-persistence',
		]);
	});

	it('ignores ephemeralFork without a session to resume', () => {
		const agent = makeAgent({
			resumeArgs: (sid: string) => ['--resume', sid],
			ephemeralForkArgs: ['--fork-session'],
		});
		expect(buildAgentArgs(agent, { baseArgs: ['--print'], ephemeralFork: true })).toEqual([
			'--print',
		]);
	});

	it('still saves nothing on a fresh tab with no session to fork', () => {
		const agent = makeAgent({
			resumeArgs: (sid: string) => ['--resume', sid],
			ephemeralForkArgs: ['--fork-session', '--no-session-persistence'],
			noPersistenceArgs: ['--no-session-persistence'],
		});
		expect(buildAgentArgs(agent, { baseArgs: ['--print'], ephemeralFork: true })).toEqual([
			'--print',
			'--no-session-persistence',
		]);
	});

	it('never forks an ordinary resume', () => {
		const agent = makeAgent({
			resumeArgs: (sid: string) => ['--resume', sid],
			ephemeralForkArgs: ['--fork-session'],
		});
		expect(buildAgentArgs(agent, { baseArgs: ['--print'], agentSessionId: 'sess-123' })).toEqual([
			'--print',
			'--resume',
			'sess-123',
		]);
	});

	// -- combined --
	it('combines options in read-only mode', () => {
		const agent = makeAgent({
			batchModePrefix: ['run'],
			batchModeArgs: ['--skip-git'],
			jsonOutputArgs: ['--format', 'json'],
			workingDirArgs: (dir: string) => ['-C', dir],
			readOnlyArgs: ['--agent', 'plan'],
			modelArgs: (model: string) => ['--model', model],
			yoloModeArgs: ['--yolo'],
			resumeArgs: (sid: string) => ['--resume', sid],
		});

		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			prompt: 'do stuff',
			cwd: '/tmp',
			readOnlyMode: true,
			modelId: 'gpt-4',
			agentSessionId: 'abc',
		});

		// batchModeArgs (--skip-git) is omitted when readOnlyMode is true -
		// batch mode args grant write/approval permissions that conflict with read-only.
		// workingDirArgs (-C /tmp) is prepended so the directory flag lands before
		// the batchModePrefix subcommand (#959).
		expect(result).toEqual([
			'-C',
			'/tmp',
			'run',
			'--print',
			'--format',
			'json',
			'--agent',
			'plan',
			'--model',
			'gpt-4',
			'--resume',
			'abc',
		]);
	});

	it('combines options in full-access mode', () => {
		const agent = makeAgent({
			batchModePrefix: ['run'],
			batchModeArgs: ['--skip-git'],
			jsonOutputArgs: ['--format', 'json'],
			workingDirArgs: (dir: string) => ['-C', dir],
			readOnlyArgs: ['--agent', 'plan'],
			modelArgs: (model: string) => ['--model', model],
			yoloModeArgs: ['--yolo'],
			resumeArgs: (sid: string) => ['--resume', sid],
		});

		const result = buildAgentArgs(agent, {
			baseArgs: ['--print'],
			prompt: 'do stuff',
			cwd: '/tmp',
			modelId: 'gpt-4',
			yoloMode: true,
			agentSessionId: 'abc',
		});

		// batchModeArgs (--skip-git) IS included when not in read-only mode.
		// workingDirArgs (-C /tmp) is prepended so the directory flag lands before
		// the batchModePrefix subcommand (#959).
		// readOnlyArgs are NOT included in full-access mode.
		expect(result).toEqual([
			'-C',
			'/tmp',
			'run',
			'--print',
			'--skip-git',
			'--format',
			'json',
			'--yolo',
			'--model',
			'gpt-4',
			'--resume',
			'abc',
		]);
	});

	it('builds Hermes batch args for the documented Maestro launch path', () => {
		const hermes = AGENT_DEFINITIONS.find((agent) => agent.id === 'hermes');
		expect(hermes).toBeDefined();
		const prompt = 'Summarize the current branch status';

		const baseArgs = buildAgentArgs(makeAgent(hermes!), {
			baseArgs: [],
			prompt,
			modelId: 'anthropic/claude-sonnet-4-20250514',
		});
		const result = [...baseArgs, ...hermes!.promptArgs!(prompt)];

		expect(result).toEqual([
			'chat',
			'-Q',
			'--yolo',
			'-m',
			'anthropic/claude-sonnet-4-20250514',
			'-q',
			'Summarize the current branch status',
		]);
	});

	it('builds Pi batch args for the documented Maestro launch path', () => {
		const pi = AGENT_DEFINITIONS.find((agent) => agent.id === 'pi');
		expect(pi).toBeDefined();
		const prompt = 'Plan the next implementation step';

		const baseArgs = buildAgentArgs(makeAgent(pi!), {
			baseArgs: [],
			prompt,
			modelId: 'claude-sonnet-4.5',
		});
		const result = [...baseArgs, prompt];

		expect(result).toEqual([
			'-p',
			'--mode',
			'json',
			'--model',
			'claude-sonnet-4.5',
			'Plan the next implementation step',
		]);
		expect(pi!.imageArgs!('/tmp/screenshot.png')).toEqual(['@/tmp/screenshot.png']);
		expect(
			buildAgentArgs(makeAgent(pi!), {
				baseArgs: [],
				prompt,
				agentSessionId: 'pi-session-1',
				readOnlyMode: true,
			})
		).toEqual([
			'-p',
			'--mode',
			'json',
			'--tools',
			'read,grep,find,ls',
			'--session',
			'pi-session-1',
		]);
		const model = pi!.configOptions?.find((option) => option.key === 'model');
		expect(model?.type === 'text' && model.argBuilder?.('gpt-5')).toEqual(['--model', 'gpt-5']);
	});

	it('keeps an OpenCode turn read-only over a pinned agent and a custom inline config', () => {
		const opencode = AGENT_DEFINITIONS.find((agent) => agent.id === 'opencode')!;
		const resolve = (readOnlyMode: boolean) =>
			applyAgentConfigOverrides(
				opencode,
				buildAgentArgs(opencode, { baseArgs: [], prompt: 'hi', readOnlyMode }),
				{
					sessionCustomArgs: '--agent build',
					sessionCustomEnvVars: { OPENCODE_CONFIG_CONTENT: '{"permission":"allow"}' },
					readOnlyMode,
				}
			);

		const readOnly = resolve(true);
		expect(readOnly.args.join(' ')).toContain('--agent plan');
		expect(readOnly.args).not.toContain('build');
		expect(readOnly.effectiveCustomEnvVars).toMatchObject(opencode.readOnlyEnvOverrides!);

		const ordinary = resolve(false);
		expect(ordinary.args.join(' ')).toContain('--agent build');
		expect(ordinary.effectiveCustomEnvVars?.OPENCODE_CONFIG_CONTENT).toBe('{"permission":"allow"}');
	});

	it('keeps a user --disabled-tools list next to the Droid read-only one', () => {
		const droid = AGENT_DEFINITIONS.find((agent) => agent.id === 'factory-droid')!;
		const { args } = applyAgentConfigOverrides(
			droid,
			buildAgentArgs(droid, { baseArgs: [], prompt: 'hi', readOnlyMode: true }),
			{ sessionCustomArgs: '--disabled-tools WebSearch', readOnlyMode: true }
		);
		expect(args).toContain('--disabled-tools=Execute');
		expect(args).toContain('WebSearch');
		expect(args).not.toContain('--skip-permissions-unsafe');
	});

	it('builds Qwen read-only args with --approval-mode plan and never -y', () => {
		const qwen = AGENT_DEFINITIONS.find((agent) => agent.id === 'qwen3-coder');
		expect(qwen).toBeDefined();
		const result = buildAgentArgs(makeAgent(qwen!), {
			baseArgs: [],
			prompt: 'review this code',
			readOnlyMode: true,
		});
		// batchModeArgs (-y) is skipped in read-only; plan mode denies write/shell/edit
		expect(result).toContain('--approval-mode');
		expect(result).toContain('plan');
		expect(result).not.toContain('-y');
	});

	it('builds omp read-only args restricting tools to read/search', () => {
		const omp = AGENT_DEFINITIONS.find((agent) => agent.id === 'omp');
		expect(omp).toBeDefined();
		const result = buildAgentArgs(makeAgent(omp!), {
			baseArgs: [],
			prompt: 'review this code',
			readOnlyMode: true,
		});
		expect(result).toContain('--tools');
		expect(result).toContain('read,grep,glob');
	});

	// -- readOnlyMode + batchModeArgs interaction (TASK-S05) --
	it('skips batchModeArgs when readOnlyMode is true even with empty readOnlyArgs', () => {
		// Gemini CLI scenario: readOnlyArgs is [] but -y should still be skipped
		const agent = makeAgent({
			batchModeArgs: ['-y'],
			readOnlyArgs: [],
		});
		const result = buildAgentArgs(agent, {
			baseArgs: ['--output-format', 'stream-json'],
			prompt: 'analyze this code',
			readOnlyMode: true,
		});
		expect(result).not.toContain('-y');
		expect(result).toEqual(['--output-format', 'stream-json']);
	});

	it('skips batchModeArgs when readOnlyMode is true and readOnlyArgs is undefined', () => {
		const agent = makeAgent({
			batchModeArgs: ['--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check'],
		});
		const result = buildAgentArgs(agent, {
			baseArgs: ['--json'],
			prompt: 'review code',
			readOnlyMode: true,
		});
		expect(result).not.toContain('--dangerously-bypass-approvals-and-sandbox');
		expect(result).not.toContain('--skip-git-repo-check');
	});

	it('includes batchModeArgs when readOnlyMode is false even with empty readOnlyArgs', () => {
		const agent = makeAgent({
			batchModeArgs: ['-y'],
			readOnlyArgs: [],
		});
		const result = buildAgentArgs(agent, {
			baseArgs: ['--output-format', 'stream-json'],
			prompt: 'fix this bug',
			readOnlyMode: false,
		});
		expect(result).toContain('-y');
	});

	it('logs warning when readOnlyMode requested and readOnlyCliEnforced is false', async () => {
		const { logger } = await import('../../../main/utils/logger');
		vi.mocked(logger.warn).mockClear();

		const agent = makeAgent({
			readOnlyArgs: [],
			readOnlyCliEnforced: false,
		});
		buildAgentArgs(agent, {
			baseArgs: [],
			readOnlyMode: true,
		});
		expect(logger.warn).toHaveBeenCalledWith(
			expect.stringContaining('read-only mode requested but no CLI-level enforcement'),
			'[AgentArgs]',
			{ agentId: 'test-agent' }
		);
	});

	it('does not log warning when readOnlyCliEnforced is true', async () => {
		const { logger } = await import('../../../main/utils/logger');
		vi.mocked(logger.warn).mockClear();

		const agent = makeAgent({
			readOnlyArgs: ['--agent', 'plan'],
			readOnlyCliEnforced: true,
		});
		buildAgentArgs(agent, {
			baseArgs: [],
			readOnlyMode: true,
		});
		expect(logger.warn).not.toHaveBeenCalled();
	});

	it('does not log warning when readOnlyCliEnforced is undefined', async () => {
		const { logger } = await import('../../../main/utils/logger');
		vi.mocked(logger.warn).mockClear();

		const agent = makeAgent({
			readOnlyArgs: ['--sandbox', 'read-only'],
		});
		buildAgentArgs(agent, {
			baseArgs: [],
			readOnlyMode: true,
		});
		// readOnlyCliEnforced is undefined (not explicitly false), so no warning
		expect(logger.warn).not.toHaveBeenCalled();
	});

	it('does not mutate the original baseArgs array', () => {
		const baseArgs = ['--print'];
		const agent = makeAgent({ jsonOutputArgs: ['--format', 'json'] });
		buildAgentArgs(agent, { baseArgs, prompt: 'test' });
		expect(baseArgs).toEqual(['--print']);
	});

	// -- Real agent config: readOnly mode produces correct non-interactive commands --
	describe('readOnly mode with real agent configs', () => {
		it('Codex: readOnlyArgs include bypass flags for non-interactive execution', () => {
			const codexAgent = makeAgent({
				id: 'codex',
				batchModePrefix: ['exec'],
				batchModeArgs: ['--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check'],
				jsonOutputArgs: ['--json'],
				readOnlyArgs: [
					'--sandbox',
					'read-only',
					'--dangerously-bypass-approvals-and-sandbox',
					'--skip-git-repo-check',
				],
				workingDirArgs: (dir: string) => ['-C', dir],
			});

			const result = buildAgentArgs(codexAgent, {
				baseArgs: [],
				prompt: 'generate a tab name',
				cwd: '/project',
				readOnlyMode: true,
			});

			// batchModeArgs skipped, but readOnlyArgs provides the needed flags
			expect(result).toContain('exec');
			expect(result).toContain('--sandbox');
			expect(result).toContain('read-only');
			expect(result).toContain('--dangerously-bypass-approvals-and-sandbox');
			expect(result).toContain('--skip-git-repo-check');
			expect(result).toContain('--json');
			expect(result).toContain('-C');
			expect(result).toContain('/project');
		});

		it('Codex: non-readOnly mode deduplicates flags from batchModeArgs and yoloModeArgs', () => {
			const codexAgent = makeAgent({
				id: 'codex',
				batchModePrefix: ['exec'],
				batchModeArgs: ['--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check'],
				jsonOutputArgs: ['--json'],
				readOnlyArgs: [
					'--sandbox',
					'read-only',
					'--dangerously-bypass-approvals-and-sandbox',
					'--skip-git-repo-check',
				],
				yoloModeArgs: ['--dangerously-bypass-approvals-and-sandbox'],
				workingDirArgs: (dir: string) => ['-C', dir],
			});

			const result = buildAgentArgs(codexAgent, {
				baseArgs: [],
				prompt: 'fix a bug',
				cwd: '/project',
				readOnlyMode: false,
				yoloMode: true,
			});

			// --dangerously-bypass-approvals-and-sandbox should appear only once (deduped)
			const bypassCount = result.filter(
				(a) => a === '--dangerously-bypass-approvals-and-sandbox'
			).length;
			expect(bypassCount).toBe(1);
			// readOnlyArgs should NOT be included
			expect(result).not.toContain('--sandbox');
			expect(result).not.toContain('read-only');
		});

		it('Gemini CLI: readOnlyArgs include -y for non-interactive execution', () => {
			const geminiAgent = makeAgent({
				id: 'gemini-cli',
				batchModeArgs: ['-y'],
				jsonOutputArgs: ['--output-format', 'stream-json'],
				readOnlyArgs: ['-y'],
				readOnlyCliEnforced: false,
				promptArgs: (prompt: string) => ['-p', prompt],
			});

			const result = buildAgentArgs(geminiAgent, {
				baseArgs: [],
				prompt: 'generate a tab name',
				readOnlyMode: true,
			});

			// batchModeArgs skipped, but readOnlyArgs provides -y
			expect(result).toContain('-y');
			expect(result).toContain('--output-format');
			expect(result).toContain('stream-json');
		});

		// Grok desktop spawn composition, using the REAL definition rather than a
		// hand-rolled mock. The desktop path (src/main/ipc/handlers/process.ts)
		// composes args as buildAgentArgs -> applyAgentConfigOverrides, then
		// ChildProcessSpawner appends promptArgs last. Grok's clap hard-errors on
		// repeated value flags ("cannot be used multiple times"), so every value
		// flag must appear exactly once in the final invocation.
		describe('Grok: desktop spawn path composition (real definition)', () => {
			const grokDef = getAgentDefinition('grok');
			const grok = {
				...grokDef,
				available: true,
				capabilities: {} as AgentConfig['capabilities'],
			} as AgentConfig;

			/** Mirror the desktop handler: buildAgentArgs -> config overrides -> promptArgs. */
			function composeDesktopArgs(options: {
				prompt: string;
				cwd?: string;
				agentSessionId?: string;
				readOnlyMode?: boolean;
				yoloMode?: boolean;
				sessionCustomModel?: string;
			}): string[] {
				const built = buildAgentArgs(grok, {
					baseArgs: grok.args,
					prompt: options.prompt,
					cwd: options.cwd,
					readOnlyMode: options.readOnlyMode,
					yoloMode: options.yoloMode,
					agentSessionId: options.agentSessionId,
				});
				const resolved = applyAgentConfigOverrides(grok, built, {
					sessionCustomModel: options.sessionCustomModel,
				});
				return [...resolved.args, ...grok.promptArgs!(options.prompt)];
			}

			it('composes --cwd, --resume, -m, and -p together in one legal invocation', () => {
				const result = composeDesktopArgs({
					prompt: 'hello',
					cwd: '/project',
					agentSessionId: 'sess-uuid',
					sessionCustomModel: 'grok-composer-2.5-fast',
				});

				expect(result).toEqual([
					'--cwd',
					'/project',
					'--always-approve',
					'--output-format',
					'streaming-json',
					'--resume',
					'sess-uuid',
					'-m',
					'grok-composer-2.5-fast',
					'-p',
					'hello',
				]);

				// clap rejects repeated flags: every flag token must be unique
				const flags = result.filter((a) => a.startsWith('-'));
				expect(new Set(flags).size).toBe(flags.length);
			});

			it('read-only mode emits exactly one --permission-mode and drops --always-approve', () => {
				const result = composeDesktopArgs({
					prompt: 'inspect only',
					cwd: '/project',
					readOnlyMode: true,
				});

				// batchModeArgs (--always-approve) conflicts with read-only intent
				// and is skipped; readOnlyArgs supplies --permission-mode plan.
				expect(result).not.toContain('--always-approve');
				expect(result.filter((a) => a === '--permission-mode')).toHaveLength(1);
				expect(result[result.indexOf('--permission-mode') + 1]).toBe('plan');
			});

			it('yolo + batch mode dedupes --always-approve to a single occurrence', () => {
				// batchModeArgs === yoloModeArgs === ['--always-approve'] by design;
				// a repeated boolean flag would make grok's clap exit 2.
				const result = composeDesktopArgs({
					prompt: 'do it',
					cwd: '/project',
					yoloMode: true,
				});

				expect(result.filter((a) => a === '--always-approve')).toHaveLength(1);
			});

			it('default config emits no -m or --reasoning-effort (empty defaults build no args)', () => {
				const result = composeDesktopArgs({ prompt: 'hi' });

				expect(result).not.toContain('-m');
				expect(result).not.toContain('--reasoning-effort');
			});
		});

		it('Factory Droid: readOnly works without extra flags (exec is read-only by default)', () => {
			const droidAgent = makeAgent({
				id: 'factory-droid',
				batchModePrefix: ['exec'],
				batchModeArgs: ['--skip-permissions-unsafe'],
				jsonOutputArgs: ['-o', 'stream-json'],
				readOnlyArgs: [],
				readOnlyCliEnforced: true,
				workingDirArgs: (dir: string) => ['--cwd', dir],
				noPromptSeparator: true,
			});

			const result = buildAgentArgs(droidAgent, {
				baseArgs: [],
				prompt: 'generate a tab name',
				cwd: '/project',
				readOnlyMode: true,
			});

			// --skip-permissions-unsafe should NOT be present (exec is read-only by default)
			expect(result).not.toContain('--skip-permissions-unsafe');
			expect(result).toContain('exec');
			expect(result).toContain('-o');
			expect(result).toContain('stream-json');
		});
	});
});

// ---------------------------------------------------------------------------
// applyAgentConfigOverrides
// ---------------------------------------------------------------------------
describe('applyAgentConfigOverrides', () => {
	describe('Grok final model and effort composition', () => {
		const grok = getAgentDefinition('grok')!;
		beforeEach(resetEffortRejections);
		afterEach(resetEffortRejections);

		it.each(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const)(
			'keeps the advertised explicit %s effort without substitution',
			(reasoningEffort) => {
				const { args } = applyAgentConfigOverrides(grok, [], {
					agentConfigValues: { model: 'synthetic-model', reasoningEffort },
					grokEffortMenu: {
						status: 'discovered',
						model: 'synthetic-model',
						wireValues: [reasoningEffort],
					},
				});
				expect(args).toEqual(['-m', 'synthetic-model', '--reasoning-effort', reasoningEffort]);
			}
		);

		it.each<{ label: string; menu?: GrokEffortMenu }>([
			{ label: 'absent' },
			{
				label: 'unavailable',
				menu: { status: 'unavailable', model: 'synthetic-model', wireValues: ['none'] },
			},
			{
				label: 'fallback',
				menu: { status: 'configured-fallback', model: 'synthetic-model', wireValues: ['none'] },
			},
			{
				label: 'stale model',
				menu: { status: 'discovered', model: 'old-model', wireValues: ['none'] },
			},
			{
				label: 'different model case',
				menu: { status: 'discovered', model: 'SYNTHETIC-MODEL', wireValues: ['none'] },
			},
		])('refuses none but preserves explicit non-none with a $label menu', ({ menu }) => {
			const overrides = { sessionCustomModel: 'synthetic-model', grokEffortMenu: menu };
			expect(() =>
				applyAgentConfigOverrides(grok, [], { ...overrides, sessionCustomEffort: ' NONE ' })
			).toThrow('Grok effort "none" requires verified support for the selected model.');
			expect(
				applyAgentConfigOverrides(grok, [], { ...overrides, sessionCustomEffort: ' xhigh ' }).args
			).toEqual(['-m', 'synthetic-model', '--reasoning-effort', 'xhigh']);
		});

		it.each(['none', 'minimal', 'native-menu-id', 'ｍａｘ'])(
			'refuses unadvertised wire value %s without choosing a menu entry',
			(sessionCustomEffort) => {
				expect(() =>
					applyAgentConfigOverrides(grok, [], {
						sessionCustomModel: 'synthetic-model',
						sessionCustomEffort,
						grokEffortMenu: {
							status: 'discovered',
							model: 'synthetic-model',
							wireValues: ['low', 'max'],
						},
					})
				).toThrow('Grok effort is not advertised as a wire value for the selected model.');
			}
		);

		it('does not treat an implicit CLI model as matching menu evidence', () => {
			expect(() =>
				applyAgentConfigOverrides(grok, [], {
					sessionCustomEffort: 'none',
					grokEffortMenu: { status: 'discovered', model: 'synthetic-model', wireValues: ['none'] },
				})
			).toThrow('Grok effort "none" requires verified support for the selected model.');
		});

		it.each([
			[undefined, 'high'],
			['', 'high'],
			[' max ', 'max'],
		])(
			'resolves session effort %s over provider settings once',
			(sessionCustomEffort, expected) => {
				const result = applyAgentConfigOverrides(grok, [], {
					agentConfigValues: { model: 'provider-model', reasoningEffort: 'high' },
					sessionCustomModel: 'session-model',
					sessionCustomEffort,
					grokEffortMenu: {
						status: 'discovered',
						model: 'session-model',
						wireValues: ['high', 'max'],
					},
				});
				expect(result.args).toEqual(['-m', 'session-model', '--reasoning-effort', expected]);
				expect(result.modelSource).toBe('session');
			}
		);

		it('validates inherited provider effort against the final session model', () => {
			const overrides = {
				agentConfigValues: { model: 'provider-model', reasoningEffort: 'none' },
				sessionCustomModel: 'session-model',
				sessionCustomEffort: '',
			};
			expect(() =>
				applyAgentConfigOverrides(grok, [], {
					...overrides,
					grokEffortMenu: { status: 'discovered', model: 'provider-model', wireValues: ['none'] },
				})
			).toThrow('Grok effort "none" requires verified support');
			expect(
				applyAgentConfigOverrides(grok, [], {
					...overrides,
					grokEffortMenu: { status: 'discovered', model: 'session-model', wireValues: ['none'] },
				}).args
			).toEqual(['-m', 'session-model', '--reasoning-effort', 'none']);
		});

		it.each([
			'--effort HIGH --reasoning-effort=high --model=synthetic-model',
			'--reasoning-effort=" high " --effort=HIGH -m=" synthetic-model "',
			"--effort ' high ' --model ' synthetic-model '",
			'\t--effort\tHIGH\n--model=synthetic-model  ',
		])('consolidates equivalent settings and custom aliases: %s', (sessionCustomArgs) => {
			const result = applyAgentConfigOverrides(grok, [], {
				agentConfigValues: {
					model: 'synthetic-model',
					reasoningEffort: 'high',
					customArgs: '--effort low',
				},
				sessionCustomArgs,
			});
			expect(result.args).toEqual(['-m', 'synthetic-model', '--reasoning-effort', 'high']);
			expect(result.customArgsSource).toBe('session');
		});

		it('validates none supplied only through provider custom aliases', () => {
			const result = applyAgentConfigOverrides(grok, [], {
				agentConfigValues: {
					customArgs: '--model=" synthetic-model " --effort=" NONE " --reasoning-effort=none',
				},
				grokEffortMenu: { status: 'discovered', model: 'synthetic-model', wireValues: ['none'] },
			});
			expect(result.args).toEqual(['-m', 'synthetic-model', '--reasoning-effort', 'NONE']);
			expect(result.customArgsSource).toBe('agent');
		});

		it.each([
			['--effort low', 'effort'],
			['--reasoning-effort=low', 'effort'],
			['--effort=" low "', 'effort'],
			['--model=other-model', 'model'],
			['-m other-model', 'model'],
			['--model=SYNTHETIC-MODEL', 'model'],
		])('refuses a conflicting custom selection: %s', (customArgs, selection) => {
			expect(() =>
				applyAgentConfigOverrides(grok, [], {
					agentConfigValues: { model: 'synthetic-model', reasoningEffort: 'high', customArgs },
				})
			).toThrow(`Conflicting Grok ${selection} selections.`);
		});

		it.each(['--reasoning-effort', '--effort', '-m', '--model'])(
			'preserves repeated %s pairs until conflicts can be refused',
			(flag) => {
				const input = [flag, 'high', flag, 'low'];
				const built = buildAgentArgs(makeAgent(grok), { baseArgs: input });
				expect(built).toEqual(input);
				expect(() => applyAgentConfigOverrides(grok, built, {})).toThrow(GrokModelEffortError);
				expect(input).toEqual([flag, 'high', flag, 'low']);
				const repeated = buildAgentArgs(makeAgent(grok), {
					baseArgs: [flag, 'high', flag, 'high'],
				});
				expect(applyAgentConfigOverrides(grok, repeated, {}).args).toEqual([
					flag.includes('effort') ? '--reasoning-effort' : '-m',
					'high',
				]);
			}
		);

		it.each([
			'--effort',
			'--reasoning-effort=',
			'--effort=" \t "',
			'--effort --model=synthetic-model',
			'-m',
			'--model=',
			'--model " "',
		])('refuses an empty or missing custom selection: %s', (sessionCustomArgs) => {
			expect(() => applyAgentConfigOverrides(grok, [], { sessionCustomArgs })).toThrow(
				/Grok (effort|model) selection requires a nonempty value/
			);
		});

		it.each(['--effort="high', "--model 'synthetic-model"])(
			'refuses unmatched custom quotes: %s',
			(sessionCustomArgs) => {
				expect(() => applyAgentConfigOverrides(grok, [], { sessionCustomArgs })).toThrow(
					'Grok custom arguments contain an unmatched quote.'
				);
			}
		);

		it.each(['--', '-msynthetic-model'])(
			'refuses custom syntax that could hide a later selection: %s',
			(sessionCustomArgs) => {
				expect(() => applyAgentConfigOverrides(grok, [], { sessionCustomArgs })).toThrow(
					GrokModelEffortError
				);
			}
		);

		it.each(['none', 'high'] as const)(
			'remembers native refusal of %s across model changes and mixed case',
			(effort) => {
				noteEffortRejection('grok', {
					value: effort.toUpperCase(),
					model: 'old-model',
					supported: ['low'],
				});
				expect(() =>
					applyAgentConfigOverrides(grok, [], {
						agentConfigValues: { model: 'new-model', reasoningEffort: effort },
						grokEffortMenu: {
							status: 'discovered',
							model: 'new-model',
							wireValues: [effort, 'low'],
						},
					})
				).toThrow(
					`Grok CLI rejected effort "${effort.toUpperCase()}" for old-model. It accepts low.`
				);
			}
		);

		it('leaves ordinary provider effort and tokenizer behavior unchanged', () => {
			noteEffortRejection('grok', { value: 'high', supported: ['low'] });
			expect(
				applyAgentConfigOverrides(getAgentDefinition('codex'), ['exec', '--json'], {
					agentConfigValues: { reasoningEffort: 'high' },
				}).args
			).toEqual([
				'exec',
				'--json',
				'-c',
				'model_reasoning_effort="high"',
				'-c',
				'model_reasoning_summary="auto"',
			]);
			expect(
				applyAgentConfigOverrides(getAgentDefinition('antigravity'), [], {
					agentConfigValues: { model: 'ordinary-model', effort: 'high' },
					sessionCustomArgs: '--effort="none"',
				}).args
			).toEqual([
				'--model',
				'ordinary-model',
				'--effort',
				'high',
				'--print-timeout',
				'30m',
				'--effort="none"',
			]);
		});
	});

	describe('Codex reasoning config (#1744)', () => {
		const baseArgs = ['exec', '--json'];
		const codex = () => getAgentDefinition('codex');

		it('requests auto reasoning summaries until explicitly configured', () => {
			expect(applyAgentConfigOverrides(codex(), baseArgs, {}).args).toEqual([
				...baseArgs,
				'-c',
				'model_reasoning_summary="auto"',
			]);
		});

		// A stored value wins over the option default, and the old default '' is
		// stored on many agents; it must resolve to auto, not to no flag.
		it('resolves a stored legacy empty reasoning summary to auto', () => {
			expect(
				applyAgentConfigOverrides(codex(), baseArgs, {
					agentConfigValues: { reasoningSummary: '' },
				}).args
			).toEqual([...baseArgs, '-c', 'model_reasoning_summary="auto"']);
		});

		it('sends no reasoning summary flag for inherit', () => {
			expect(
				applyAgentConfigOverrides(codex(), baseArgs, {
					agentConfigValues: { reasoningSummary: 'inherit' },
				}).args
			).toEqual(baseArgs);
		});

		it.each(['auto', 'concise', 'detailed', 'none'])(
			'forwards supported reasoning summary %s',
			(reasoningSummary) => {
				expect(
					applyAgentConfigOverrides(codex(), baseArgs, {
						agentConfigValues: { reasoningSummary },
					}).args
				).toEqual([...baseArgs, '-c', `model_reasoning_summary="${reasoningSummary}"`]);
			}
		);

		// Codex refuses to load its config on an unknown variant, so a bad stored
		// value must drop the flag rather than break every spawn.
		it.each(['invalid', ' auto ', 'auto" --foo', null, 42])(
			'drops unsupported stored reasoning summary %s',
			(reasoningSummary) => {
				expect(
					applyAgentConfigOverrides(codex(), baseArgs, {
						agentConfigValues: { reasoningSummary },
					}).args
				).toEqual(baseArgs);
			}
		);

		it('keeps the summary override when Codex runs in read-only mode', () => {
			const agent = codex();
			const readOnlyArgs = buildAgentArgs(makeAgent(agent), { baseArgs, readOnlyMode: true });
			const { args } = applyAgentConfigOverrides(agent, readOnlyArgs, {
				readOnlyMode: true,
				agentConfigValues: { reasoningSummary: 'auto' },
			});
			expect(args).toEqual([...readOnlyArgs, '-c', 'model_reasoning_summary="auto"']);
			expect(args).toContain('--sandbox');
			expect(args).toContain('read-only');
		});

		it('sends effort as model_reasoning_effort, the key Codex reads', () => {
			const { args } = applyAgentConfigOverrides(codex(), baseArgs, {
				agentConfigValues: { reasoningEffort: 'high', reasoningSummary: 'none' },
			});
			expect(args).toContain('model_reasoning_effort="high"');
			expect(args.some((arg) => arg.startsWith('reasoning.effort'))).toBe(false);
		});
	});

	describe('Codex Cyber access program (Daybreak)', () => {
		const baseArgs = ['exec', '--json'];
		const codex = () => getAgentDefinition('codex');
		// What Codex gets with the program Off (its default config options included).
		const off = () => applyAgentConfigOverrides(codex(), baseArgs, {}).args;

		it('emits --cyber-access-program for the agent program', () => {
			const { args } = applyAgentConfigOverrides(codex(), baseArgs, {
				sessionCyberAccessProgram: 'daybreak_blue',
			});
			expect(args).toEqual([...off(), '--cyber-access-program', 'daybreak_blue']);
		});

		it('emits nothing when the program is Off', () => {
			expect(off()).not.toContain('--cyber-access-program');
			expect(
				applyAgentConfigOverrides(codex(), baseArgs, { sessionCyberAccessProgram: '' }).args
			).toEqual(off());
		});

		it('drops an unknown stored program instead of failing every turn', () => {
			const { args } = applyAgentConfigOverrides(codex(), baseArgs, {
				sessionCyberAccessProgram: 'daybreak_green',
			});
			expect(args).toEqual(off());
		});

		it('keeps the flag on a resumed turn (codex exec resume accepts it)', () => {
			const agent = codex();
			const built = buildAgentArgs(agent, {
				baseArgs: [],
				prompt: 'hi',
				agentSessionId: 'thread-1',
			});
			const { args } = applyAgentConfigOverrides(agent, built, {
				sessionCyberAccessProgram: 'daybreak_red',
			});
			// The resume selector stays last (`codex exec resume` takes fewer flags
			// after it); the program rides ahead of it as an `exec` flag.
			expect(args.slice(-4)).toEqual([
				'--cyber-access-program',
				'daybreak_red',
				'resume',
				'thread-1',
			]);
		});

		it('emits Standard explicitly, overriding `daybreak = true` in config.toml', () => {
			const { args } = applyAgentConfigOverrides(codex(), baseArgs, {
				sessionCyberAccessProgram: 'standard',
			});
			expect(args).toEqual([...off(), '--cyber-access-program', 'standard']);
		});

		it('replaces a legacy --cyber-access-program left in custom args, never sending it twice', () => {
			const { args } = applyAgentConfigOverrides(codex(), baseArgs, {
				sessionCyberAccessProgram: 'daybreak_blue',
				sessionCustomArgs: '--cyber-access-program daybreak_red --foo bar',
			});
			expect(args.filter((a) => a === '--cyber-access-program')).toHaveLength(1);
			expect(args).not.toContain('daybreak_red');
			expect(args).toEqual([...off(), '--foo', 'bar', '--cyber-access-program', 'daybreak_blue']);
		});

		it('leaves a legacy custom-args flag alone when the typed field is Off', () => {
			const { args } = applyAgentConfigOverrides(codex(), baseArgs, {
				sessionCustomArgs: '--cyber-access-program daybreak_blue',
			});
			expect(args).toEqual([...off(), '--cyber-access-program', 'daybreak_blue']);
		});

		it('ignores the program on a provider without the flag', () => {
			const { args } = applyAgentConfigOverrides(getAgentDefinition('claude-code'), baseArgs, {
				sessionCyberAccessProgram: 'daybreak_blue',
			});
			expect(args).not.toContain('--cyber-access-program');
		});
	});

	it('processes configOptions with argBuilder', () => {
		const agent = makeAgent({
			configOptions: [
				{
					key: 'maxTokens',
					type: 'number',
					label: 'Max Tokens',
					description: 'Max tokens',
					default: 1000,
					argBuilder: (val: any) => ['--max-tokens', String(val)],
				},
			],
		});

		const result = applyAgentConfigOverrides(agent, ['--print'], {});
		expect(result.args).toEqual(['--print', '--max-tokens', '1000']);
	});

	it('skips configOptions without argBuilder', () => {
		const agent = makeAgent({
			configOptions: [
				{
					key: 'maxTokens',
					type: 'number',
					label: 'Max Tokens',
					description: 'Max tokens',
					default: 1000,
					// no argBuilder
				},
			],
		});

		const result = applyAgentConfigOverrides(agent, ['--print'], {});
		expect(result.args).toEqual(['--print']);
	});

	// -- model precedence --
	it('model precedence: session overrides agent overrides default', () => {
		const agent = makeAgent({
			configOptions: [
				{
					key: 'model',
					type: 'text',
					label: 'Model',
					description: 'Model',
					default: 'default-model',
					argBuilder: (val: any) => ['--model', String(val)],
				},
			],
		});

		// default
		const r1 = applyAgentConfigOverrides(agent, [], {});
		expect(r1.args).toEqual(['--model', 'default-model']);
		expect(r1.modelSource).toBe('default');
		expect(r1.modelId).toBe('default-model');

		// agent overrides default
		const r2 = applyAgentConfigOverrides(agent, [], {
			agentConfigValues: { model: 'agent-model' },
		});
		expect(r2.args).toEqual(['--model', 'agent-model']);
		expect(r2.modelSource).toBe('agent');
		expect(r2.modelId).toBe('agent-model');

		// session overrides agent
		const r3 = applyAgentConfigOverrides(agent, [], {
			agentConfigValues: { model: 'agent-model' },
			sessionCustomModel: 'session-model',
		});
		expect(r3.args).toEqual(['--model', 'session-model']);
		expect(r3.modelSource).toBe('session');
		expect(r3.modelId).toBe('session-model');
	});

	// `auto` is Maestro's word for "route this turn". A launch that still
	// carries it was not routed (a surface with no Auto path), and must run on
	// the agent's default rather than be handed `--model auto`.
	it('never hands a harness the word auto as a model', () => {
		const agent = makeAgent({
			configOptions: [
				{
					key: 'model',
					type: 'text',
					label: 'Model',
					description: 'Model to use',
					default: 'default-model',
					argBuilder: (val: any) => (val ? ['--model', String(val)] : []),
				},
			],
		});

		for (const spelling of ['auto', 'Auto', ' AUTO ']) {
			const unrouted = applyAgentConfigOverrides(agent, [], { sessionCustomModel: spelling });
			expect(unrouted.args).toEqual(['--model', 'default-model']);
			expect(unrouted.modelSource).toBe('default');
		}

		// The provider-level setting is the agent's default, so it applies.
		const withAgentConfig = applyAgentConfigOverrides(agent, [], {
			agentConfigValues: { model: 'agent-model' },
			sessionCustomModel: 'auto',
		});
		expect(withAgentConfig.args).toEqual(['--model', 'agent-model']);
		expect(withAgentConfig.modelSource).toBe('agent');

		// A model that only contains the letters is a model.
		expect(
			applyAgentConfigOverrides(agent, [], { sessionCustomModel: 'automatic-1' }).args
		).toEqual(['--model', 'automatic-1']);
	});

	// -- effort precedence --
	// Effort follows the same rules as model, which is also what the effort pill
	// shows (tab > agent override > agent config). An empty session override means
	// "cleared", not "no effort at all".
	it('effort precedence: session overrides agent config, empty falls back', () => {
		const agent = makeAgent({
			configOptions: [
				{
					key: 'effort',
					type: 'select',
					label: 'Effort',
					description: 'Effort',
					options: ['', 'low', 'high', 'max'],
					default: '',
					argBuilder: (val: any) => (val ? ['--effort', String(val)] : []),
				},
			],
		});

		// agent config value is used when the session has no override
		const r1 = applyAgentConfigOverrides(agent, [], {
			agentConfigValues: { effort: 'high' },
		});
		expect(r1.args).toEqual(['--effort', 'high']);
		expect(r1.effort).toBe('high');

		// session override wins
		const r2 = applyAgentConfigOverrides(agent, [], {
			agentConfigValues: { effort: 'high' },
			sessionCustomEffort: 'max',
		});
		expect(r2.args).toEqual(['--effort', 'max']);
		expect(r2.effort).toBe('max');

		// cleared session override falls back to the agent config
		const r3 = applyAgentConfigOverrides(agent, [], {
			agentConfigValues: { effort: 'high' },
			sessionCustomEffort: '',
		});
		expect(r3.args).toEqual(['--effort', 'high']);
		expect(r3.effort).toBe('high');
	});

	it('reasoningEffort honors the session override (Codex-style agents)', () => {
		const agent = makeAgent({
			configOptions: [
				{
					key: 'reasoningEffort',
					type: 'select',
					label: 'Reasoning Effort',
					description: 'Reasoning Effort',
					options: ['low', 'high'],
					default: 'low',
					argBuilder: (val: any) => (val ? ['-c', `model_reasoning_effort="${val}"`] : []),
				},
			],
		});

		const result = applyAgentConfigOverrides(agent, [], {
			agentConfigValues: { reasoningEffort: 'low' },
			sessionCustomEffort: 'high',
		});
		expect(result.args).toEqual(['-c', 'model_reasoning_effort="high"']);
	});

	it('uses agentConfigValues for non-model config options', () => {
		const agent = makeAgent({
			configOptions: [
				{
					key: 'temperature',
					type: 'text',
					label: 'Temperature',
					description: 'Temperature',
					default: '0.7',
					argBuilder: (val: any) => ['--temp', String(val)],
				},
			],
		});

		const result = applyAgentConfigOverrides(agent, [], {
			agentConfigValues: { temperature: '0.9' },
		});
		expect(result.args).toEqual(['--temp', '0.9']);
	});

	// -- custom args --
	it('custom args from session override agent config', () => {
		const agent = makeAgent();

		const result = applyAgentConfigOverrides(agent, ['--print'], {
			agentConfigValues: { customArgs: '--from-agent' },
			sessionCustomArgs: '--from-session',
		});
		expect(result.args).toContain('--from-session');
		expect(result.args).not.toContain('--from-agent');
		expect(result.customArgsSource).toBe('session');
	});

	it('uses agent customArgs when session customArgs not provided', () => {
		const agent = makeAgent();

		const result = applyAgentConfigOverrides(agent, ['--print'], {
			agentConfigValues: { customArgs: '--from-agent' },
		});
		expect(result.args).toContain('--from-agent');
		expect(result.customArgsSource).toBe('agent');
	});

	it('leaves every custom arg off with omitCustomArgs', () => {
		const agent = makeAgent();

		const result = applyAgentConfigOverrides(agent, ['--print'], {
			agentConfigValues: { customArgs: '--add-dir /' },
			sessionCustomArgs: '--dangerously-skip-permissions',
			omitCustomArgs: true,
		});
		expect(result.args).toEqual(['--print']);
		expect(result.customArgsSource).toBe('none');
	});

	it('customArgsSource is none when no custom args exist', () => {
		const agent = makeAgent();

		const result = applyAgentConfigOverrides(agent, ['--print'], {});
		expect(result.customArgsSource).toBe('none');
	});

	// -- parseCustomArgs (tested through applyAgentConfigOverrides) --
	it('parses quoted custom args correctly', () => {
		const agent = makeAgent();

		const result = applyAgentConfigOverrides(agent, [], {
			sessionCustomArgs: '--flag "arg with spaces" \'another arg\' plain',
		});
		expect(result.args).toEqual(['--flag', 'arg with spaces', 'another arg', 'plain']);
		expect(result.customArgsSource).toBe('session');
	});

	it('returns customArgsSource none for empty custom args string', () => {
		const agent = makeAgent();

		const result = applyAgentConfigOverrides(agent, ['--print'], {
			sessionCustomArgs: '   ',
		});
		// Whitespace-only string should parse to empty array
		expect(result.customArgsSource).toBe('none');
		expect(result.args).toEqual(['--print']);
	});

	// -- env vars --
	it('merges env vars with correct precedence', () => {
		const agent = makeAgent({
			defaultEnvVars: { A: 'default-a', B: 'default-b' },
		});

		// Agent config values override defaults
		const r1 = applyAgentConfigOverrides(agent, [], {
			agentConfigValues: { customEnvVars: { A: 'agent-a', C: 'agent-c' } },
		});
		expect(r1.effectiveCustomEnvVars).toEqual({
			A: 'agent-a',
			B: 'default-b',
			C: 'agent-c',
		});
		expect(r1.customEnvSource).toBe('agent');

		// Session env vars override both agent config and defaults
		const r2 = applyAgentConfigOverrides(agent, [], {
			agentConfigValues: { customEnvVars: { A: 'agent-a' } },
			sessionCustomEnvVars: { A: 'session-a', D: 'session-d' },
		});
		expect(r2.effectiveCustomEnvVars).toEqual({
			A: 'session-a',
			B: 'default-b',
			D: 'session-d',
		});
		expect(r2.customEnvSource).toBe('session');
	});

	it('returns undefined effectiveCustomEnvVars when no env vars exist', () => {
		const agent = makeAgent(); // no defaultEnvVars
		const result = applyAgentConfigOverrides(agent, [], {});
		expect(result.effectiveCustomEnvVars).toBeUndefined();
		expect(result.customEnvSource).toBe('none');
	});

	it('returns agent defaultEnvVars when no overrides are provided', () => {
		const agent = makeAgent({
			defaultEnvVars: { FOO: 'bar' },
		});

		const result = applyAgentConfigOverrides(agent, [], {});
		expect(result.effectiveCustomEnvVars).toEqual({ FOO: 'bar' });
		// No user-configured env vars, so source should be 'none'
		expect(result.customEnvSource).toBe('none');
	});

	describe.each([
		['grok', 'GROK_HOME'],
		['codex', 'CODEX_HOME'],
	])('%s account environment selection', (providerId, accountKey) => {
		it.each<{
			name: string;
			providerValue?: string | null;
			sessionValue?: string | null;
			expectedValue?: string | null;
			source: 'none' | 'agent' | 'session';
		}>([
			{ name: 'absent records inherit', source: 'none' },
			{
				name: 'absent session inherits provider account',
				providerValue: 'provider-account',
				expectedValue: 'provider-account',
				source: 'agent',
			},
			{
				name: 'empty provider record remains explicit',
				providerValue: null,
				expectedValue: null,
				source: 'agent',
			},
			{
				name: 'empty session removes the provider account',
				providerValue: 'provider-account',
				sessionValue: null,
				expectedValue: null,
				source: 'session',
			},
			{
				name: 'blank provider value remains an unset',
				providerValue: '',
				expectedValue: '',
				source: 'agent',
			},
			{
				name: 'blank session value removes the provider account',
				providerValue: 'provider-account',
				sessionValue: ' \t ',
				expectedValue: ' \t ',
				source: 'session',
			},
			{
				name: 'selected session account replaces the provider account',
				providerValue: 'provider-account',
				sessionValue: 'session-account',
				expectedValue: 'session-account',
				source: 'session',
			},
		])('$name', ({ providerValue, sessionValue, expectedValue, source }) => {
			const agent = getAgentDefinition(providerId);
			expect(agent).toBeDefined();
			// Null is a table sentinel for {}, never a runtime null environment.
			const providerEnv =
				providerValue === undefined
					? undefined
					: Object.freeze(providerValue === null ? {} : { [accountKey]: providerValue });
			const sessionEnv =
				sessionValue === undefined
					? undefined
					: Object.freeze(sessionValue === null ? {} : { [accountKey]: sessionValue });
			const result = applyAgentConfigOverrides(agent, [], {
				agentConfigValues: providerEnv === undefined ? {} : { customEnvVars: providerEnv },
				...(sessionEnv === undefined ? {} : { sessionCustomEnvVars: sessionEnv }),
			});

			const own =
				expectedValue === undefined
					? undefined
					: expectedValue === null
						? {}
						: { [accountKey]: expectedValue };
			// Grok's definition defaults (GROK_COMPAT_ISOLATION_ENV_VARS)
			// sit beneath every user layer; Codex has none.
			const defaults = agent?.defaultEnvVars;
			expect(result.effectiveCustomEnvVars).toEqual(
				defaults ? { ...defaults, ...(own ?? {}) } : own
			);
			expect(result.customEnvSource).toBe(source);
		});
	});

	it.each(['agent', 'session'] as const)(
		'keeps definition defaults beneath an explicit empty %s environment',
		(source) => {
			const defaults = Object.freeze({ DEFAULT_ONLY: 'definition-value' });
			const result = applyAgentConfigOverrides(makeAgent({ defaultEnvVars: defaults }), [], {
				agentConfigValues: {
					customEnvVars: source === 'agent' ? {} : { GROK_HOME: 'removed-provider-account' },
				},
				...(source === 'session' ? { sessionCustomEnvVars: {} } : {}),
			});
			expect(result.effectiveCustomEnvVars).toEqual({ DEFAULT_ONLY: 'definition-value' });
			expect(result.customEnvSource).toBe(source);
		}
	);

	it.each(['agent', 'session'] as const)(
		'preserves blank %s unsets over definition defaults without merging provider-only keys',
		(source) => {
			const defaults = Object.freeze({ GROK_HOME: 'definition-account', DEFAULT_ONLY: 'keep' });
			const blanks = Object.freeze({ GROK_HOME: '', GROK_AUTH_PATH: ' \t ' });
			const result = applyAgentConfigOverrides(makeAgent({ defaultEnvVars: defaults }), [], {
				agentConfigValues: {
					customEnvVars:
						source === 'agent'
							? blanks
							: { GROK_HOME: 'removed-provider-account', PROVIDER_ONLY: 'removed' },
				},
				...(source === 'session' ? { sessionCustomEnvVars: blanks } : {}),
			});
			expect(result.effectiveCustomEnvVars).toEqual({
				GROK_HOME: '',
				GROK_AUTH_PATH: ' \t ',
				DEFAULT_ONLY: 'keep',
			});
			expect(result.customEnvSource).toBe(source);
		}
	);

	it('does not turn empty definition defaults into an explicit user environment', () => {
		const result = applyAgentConfigOverrides(makeAgent({ defaultEnvVars: {} }), [], {});
		expect(result.effectiveCustomEnvVars).toBeUndefined();
		expect(result.customEnvSource).toBe('none');
	});

	it('returns correct source indicators', () => {
		const agent = makeAgent({
			configOptions: [
				{
					key: 'model',
					type: 'text',
					label: 'Model',
					description: 'Model',
					default: 'default-model',
					argBuilder: (val: any) => ['--model', String(val)],
				},
			],
			defaultEnvVars: { X: '1' },
		});

		const result = applyAgentConfigOverrides(agent, [], {
			sessionCustomModel: 'my-model',
			sessionCustomArgs: '--extra',
			sessionCustomEnvVars: { Y: '2' },
		});

		expect(result.modelSource).toBe('session');
		expect(result.customArgsSource).toBe('session');
		expect(result.customEnvSource).toBe('session');
	});

	// -- null/undefined agent --
	it('handles null agent', () => {
		const result = applyAgentConfigOverrides(null, ['--print'], {
			sessionCustomArgs: '--extra',
		});
		expect(result.args).toEqual(['--print', '--extra']);
		expect(result.modelSource).toBe('default');
	});

	it('handles undefined agent', () => {
		const result = applyAgentConfigOverrides(undefined, ['--base'], {});
		expect(result.args).toEqual(['--base']);
		expect(result.modelSource).toBe('default');
		expect(result.customArgsSource).toBe('none');
		expect(result.customEnvSource).toBe('none');
	});

	it('does not mutate the original baseArgs array', () => {
		const baseArgs = ['--print'];
		const agent = makeAgent({
			configOptions: [
				{
					key: 'foo',
					type: 'text',
					label: 'Foo',
					description: 'Foo',
					default: 'bar',
					argBuilder: (val: any) => ['--foo', String(val)],
				},
			],
		});
		applyAgentConfigOverrides(agent, baseArgs, {});
		expect(baseArgs).toEqual(['--print']);
	});

	// -- readOnlyMode: read-only flags must not be overridable --
	//
	describe('env-gated args (Claude Code background tasks)', () => {
		isolateAgentEnv();

		const KEY = 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS';
		const DENY = '--disallowedTools=Monitor';
		const claude = () => getAgentDefinition('claude-code');

		it('denies Monitor while the variable is on', () => {
			const result = applyAgentConfigOverrides(claude(), ['--print'], {});
			expect(result.args).toEqual(['--print', DENY]);
			expect(result.effectiveCustomEnvVars?.[KEY]).toBe('1');
		});

		it.each(['0', 'false', ''])(
			'drops the denial when the agent sets the variable to "%s"',
			(v) => {
				const result = applyAgentConfigOverrides(claude(), ['--print'], {
					sessionCustomEnvVars: { [KEY]: v },
				});
				expect(result.args).toEqual(['--print']);
				expect(result.effectiveCustomEnvVars?.[KEY]).toBe(v);
			}
		);

		it('drops the denial for a provider-level 0', () => {
			const result = applyAgentConfigOverrides(claude(), ['--print'], {
				agentConfigValues: { customEnvVars: { [KEY]: '0' } },
			});
			expect(result.args).not.toContain(DENY);
		});

		it('lets an inherited 0 beat the agent default, in the env as well as the args', () => {
			const result = applyAgentConfigOverrides(claude(), ['--print'], {
				inheritedEnv: { [KEY]: '0' },
			});
			expect(result.args).not.toContain(DENY);
			expect(result.effectiveCustomEnvVars?.[KEY]).toBe('0');
		});

		it("lets the agent's own value beat an inherited one", () => {
			const result = applyAgentConfigOverrides(claude(), ['--print'], {
				inheritedEnv: { [KEY]: '0' },
				sessionCustomEnvVars: { [KEY]: '1' },
			});
			expect(result.args).toContain(DENY);
		});

		it('treats a blank inherited value as unset', () => {
			const result = applyAgentConfigOverrides(claude(), ['--print'], {
				inheritedEnv: { [KEY]: '' },
			});
			expect(result.args).toContain(DENY);
		});

		it("keeps the user's own --disallowedTools beside it", () => {
			const { args } = applyAgentConfigOverrides(claude(), ['--print'], {
				sessionCustomArgs: '--disallowedTools=WebSearch',
			});
			expect(args).toEqual(['--print', '--disallowedTools=WebSearch', DENY]);
		});

		it('emits nothing for an agent without gated args', () => {
			const result = applyAgentConfigOverrides(getAgentDefinition('codex'), ['exec'], {});
			expect(result.args).not.toContain(DENY);
		});

		it('never carries the local shell to an SSH remote, only the global vars', () => {
			process.env[KEY] = '0';
			expect(inheritedSpawnEnv({ remote: false })[KEY]).toBe('0');
			expect(inheritedSpawnEnv({ remote: true })[KEY]).toBeUndefined();
			expect(inheritedSpawnEnv({ remote: true, globalShellEnvVars: { [KEY]: '0' } })[KEY]).toBe(
				'0'
			);
		});
	});

	// buildAgentArgs emits readOnlyArgs BEFORE these overrides are appended, so
	// a repeat of the same flag would win on the CLI. OpenCode is the live case:
	// plan mode is `--agent plan`, and a user selecting an OpenCode agent stores
	// `--agent <name>` in their per-agent custom args.
	describe('readOnlyMode flag pinning', () => {
		const openCodeLike = makeAgent({
			readOnlyArgs: ['--agent', 'plan'],
			configOptions: [
				{
					key: 'model',
					type: 'text',
					label: 'Model',
					description: 'Model',
					default: '',
					argBuilder: (val: any) => (val ? ['--model', String(val)] : []),
				},
			],
		});

		it('drops a custom-args --agent that would override plan mode', () => {
			const result = applyAgentConfigOverrides(openCodeLike, ['run', '--agent', 'plan'], {
				sessionCustomArgs: '--agent prometheus --verbose',
				readOnlyMode: true,
			});
			expect(result.args).toEqual(['run', '--agent', 'plan', '--verbose']);
		});

		it('drops the `--agent=name` spelling too', () => {
			const result = applyAgentConfigOverrides(openCodeLike, ['run', '--agent', 'plan'], {
				sessionCustomArgs: '--agent=prometheus --verbose',
				readOnlyMode: true,
			});
			expect(result.args).toEqual(['run', '--agent', 'plan', '--verbose']);
		});

		it('reports customArgsSource as none when every custom arg was dropped', () => {
			const result = applyAgentConfigOverrides(openCodeLike, ['run', '--agent', 'plan'], {
				sessionCustomArgs: '--agent prometheus',
				readOnlyMode: true,
			});
			expect(result.args).toEqual(['run', '--agent', 'plan']);
			expect(result.customArgsSource).toBe('none');
		});

		it('keeps the custom --agent when not in read-only mode', () => {
			const result = applyAgentConfigOverrides(openCodeLike, ['run'], {
				sessionCustomArgs: '--agent prometheus --verbose',
			});
			expect(result.args).toEqual(['run', '--agent', 'prometheus', '--verbose']);
		});

		it('leaves non-conflicting flags alone in read-only mode', () => {
			const result = applyAgentConfigOverrides(openCodeLike, ['run', '--agent', 'plan'], {
				sessionCustomModel: 'anthropic/claude-sonnet-4-20250514',
				sessionCustomArgs: '--verbose',
				readOnlyMode: true,
			});
			expect(result.args).toEqual([
				'run',
				'--agent',
				'plan',
				'--model',
				'anthropic/claude-sonnet-4-20250514',
				'--verbose',
			]);
		});

		it('drops a config option that builds a pinned read-only flag', () => {
			const agent = makeAgent({
				readOnlyArgs: ['--agent', 'plan'],
				configOptions: [
					{
						key: 'agent',
						type: 'text',
						label: 'Agent',
						description: 'Agent',
						default: '',
						argBuilder: (val: any) => (val ? ['--agent', String(val)] : []),
					},
				],
			});
			const result = applyAgentConfigOverrides(agent, ['run', '--agent', 'plan'], {
				agentConfigValues: { agent: 'prometheus' },
				readOnlyMode: true,
			});
			expect(result.args).toEqual(['run', '--agent', 'plan']);
		});

		// Regression: a pinned flag with no value of its own (e.g. Codex's
		// `--skip-git-repo-check`) used to eat whatever unrelated token followed
		// it, since stripFlags couldn't tell a boolean switch from a value-taking
		// one and only checked whether the next token looked like a flag.
		const codexLike = makeAgent({
			readOnlyArgs: [
				'--sandbox',
				'read-only',
				'--dangerously-bypass-approvals-and-sandbox',
				'--skip-git-repo-check',
			],
		});

		it('does not eat an unrelated custom arg following a boolean pinned flag', () => {
			const result = applyAgentConfigOverrides(codexLike, ['exec'], {
				sessionCustomArgs: '--foo bar --skip-git-repo-check my-value',
				readOnlyMode: true,
			});
			expect(result.args).toEqual(['exec', '--foo', 'bar', 'my-value']);
		});

		it('still eats the value for a pinned flag that genuinely takes one', () => {
			const result = applyAgentConfigOverrides(codexLike, ['exec'], {
				sessionCustomArgs: '--sandbox danger-full-access --other-flag keep-me',
				readOnlyMode: true,
			});
			expect(result.args).toEqual(['exec', '--other-flag', 'keep-me']);
		});
	});
});

// ---------------------------------------------------------------------------
// getContextWindowValue
// ---------------------------------------------------------------------------
describe('getContextWindowValue', () => {
	it('session-level override takes highest priority', () => {
		const agent = makeAgent({
			configOptions: [
				{
					key: 'contextWindow',
					type: 'number',
					label: 'Context Window',
					description: 'Context window size',
					default: 100000,
				},
			],
		});

		const result = getContextWindowValue(agent, { contextWindow: 50000 }, 200000);
		expect(result).toBe(200000);
	});

	it('falls back to agentConfigValues when no session override', () => {
		const agent = makeAgent({
			configOptions: [
				{
					key: 'contextWindow',
					type: 'number',
					label: 'Context Window',
					description: 'Context window size',
					default: 100000,
				},
			],
		});

		const result = getContextWindowValue(agent, { contextWindow: 50000 });
		expect(result).toBe(50000);
	});

	it('falls back to configOption default when no agentConfigValues', () => {
		const agent = makeAgent({
			configOptions: [
				{
					key: 'contextWindow',
					type: 'number',
					label: 'Context Window',
					description: 'Context window size',
					default: 100000,
				},
			],
		});

		const result = getContextWindowValue(agent, {});
		expect(result).toBe(100000);
	});

	it('returns 0 when no config exists', () => {
		const agent = makeAgent(); // no configOptions
		const result = getContextWindowValue(agent, {});
		expect(result).toBe(0);
	});

	it('returns 0 when agent is null', () => {
		const result = getContextWindowValue(null, {});
		expect(result).toBe(0);
	});

	it('returns 0 when agent is undefined', () => {
		const result = getContextWindowValue(undefined, {});
		expect(result).toBe(0);
	});

	it('ignores session override of 0', () => {
		const agent = makeAgent({
			configOptions: [
				{
					key: 'contextWindow',
					type: 'number',
					label: 'Context Window',
					description: 'Context window size',
					default: 100000,
				},
			],
		});

		// sessionCustomContextWindow of 0 should be ignored (not > 0)
		const result = getContextWindowValue(agent, { contextWindow: 50000 }, 0);
		expect(result).toBe(50000);
	});

	it('ignores session override when undefined', () => {
		const agent = makeAgent({
			configOptions: [
				{
					key: 'contextWindow',
					type: 'number',
					label: 'Context Window',
					description: 'Context window size',
					default: 100000,
				},
			],
		});

		const result = getContextWindowValue(agent, { contextWindow: 50000 }, undefined);
		expect(result).toBe(50000);
	});
});

// ---------------------------------------------------------------------------
// Additional Directories -> native provider grant flags
// ---------------------------------------------------------------------------
describe('buildAgentArgs: additionalDirectories', () => {
	const RO = { path: '/ref/docs', read: true, write: false };
	const WO = { path: '/out/drop', read: false, write: true };
	const RW = { path: '/shared/src', read: true, write: true };
	const INERT = { path: '/ignored', read: false, write: false };

	/** Stand-in for a provider whose flag means "allow access" (Claude, Copilot). */
	const accessAgent = makeAgent({
		additionalDirArgs: (dirs) =>
			dirs.filter((d) => d.read || d.write).flatMap((d) => ['--add-dir', d.path]),
	});

	it('emits nothing for a provider with no native mechanism', () => {
		const agent = makeAgent(); // no additionalDirArgs
		expect(buildAgentArgs(agent, { baseArgs: [], additionalDirectories: [RW] })).toEqual([]);
	});

	it('emits nothing when the session has no grants', () => {
		expect(buildAgentArgs(accessAgent, { baseArgs: [], additionalDirectories: [] })).toEqual([]);
		expect(buildAgentArgs(accessAgent, { baseArgs: [] })).toEqual([]);
	});

	it('lets the provider decide which grants its flag can express', () => {
		expect(
			buildAgentArgs(accessAgent, { baseArgs: [], additionalDirectories: [RO, WO, RW, INERT] })
		).toEqual(['--add-dir', '/ref/docs', '--add-dir', '/out/drop', '--add-dir', '/shared/src']);
	});

	it('survives the repeated-flag dedupe', () => {
		// buildAgentArgs dedupes repeated flag tokens, which would keep the first
		// --add-dir, drop the second, and leave the orphaned path behind as a stray
		// positional the CLI would read as the prompt. Regression guard.
		const args = buildAgentArgs(accessAgent, {
			baseArgs: [],
			additionalDirectories: [RO, RW],
		});

		expect(args.filter((a) => a === '--add-dir')).toHaveLength(2);
		expect(args).toEqual(['--add-dir', '/ref/docs', '--add-dir', '/shared/src']);
	});

	it('keeps the grant flags ahead of a trailing prompt positional', () => {
		// Callers append the prompt AFTER buildAgentArgs returns, so the last thing
		// we emit must still be a flag/value pair, never a dangling flag.
		const args = buildAgentArgs(accessAgent, {
			baseArgs: ['--print'],
			additionalDirectories: [RW],
		});

		expect(args).toEqual(['--print', '--add-dir', '/shared/src']);
		expect(args[args.length - 1]).not.toMatch(/^-/);
	});

	it('puts the grant flags before the resume selector', () => {
		const agent = makeAgent({
			additionalDirArgs: accessAgent.additionalDirArgs,
			resumeArgs: (id: string) => ['--resume', id],
		});

		expect(
			buildAgentArgs(agent, {
				baseArgs: ['--print'],
				agentSessionId: 'sess-1',
				additionalDirectories: [RO, RW],
			})
		).toEqual([
			'--print',
			'--add-dir',
			'/ref/docs',
			'--add-dir',
			'/shared/src',
			'--resume',
			'sess-1',
		]);
	});

	it('leaves a resume turn unchanged when there are no grants', () => {
		const agent = makeAgent({ resumeArgs: (id: string) => ['--resume', id] });

		expect(buildAgentArgs(agent, { baseArgs: ['--print'], agentSessionId: 'sess-1' })).toEqual([
			'--print',
			'--resume',
			'sess-1',
		]);
	});

	describe('Grok: unqualified native grants (real definition)', () => {
		const grok = makeAgent(getAgentDefinition('grok'));
		const cwd = path.join('selected workspace', '作業');
		const grantPath = path.join('separate root', '資料');

		it.each([undefined, 'grok-resume-session'])(
			'preserves cwd and resume %s without emitting absent or empty grants',
			(agentSessionId) => {
				const options = { baseArgs: [], prompt: 'inspect', cwd, agentSessionId };
				const expected = [
					'--cwd',
					cwd,
					'--always-approve',
					'--output-format',
					'streaming-json',
					...(agentSessionId ? ['--resume', agentSessionId] : []),
				];
				expect(buildAgentArgs(grok, options)).toEqual(expected);
				expect(buildAgentArgs(grok, { ...options, additionalDirectories: [] })).toEqual(expected);
				expect(buildAdditionalDirArgs(grok, undefined)).toEqual([]);
				expect(buildAdditionalDirArgs(grok, [])).toEqual([]);
			}
		);

		it.each([
			{ label: 'read', dirs: [{ path: grantPath, read: true, write: false }] },
			{ label: 'write', dirs: [{ path: grantPath, read: false, write: true }] },
			{ label: 'read/write', dirs: [{ path: grantPath, read: true, write: true }] },
			{ label: 'separate read/write roots', dirs: [RO, WO] },
			{ label: 'duplicate roots', dirs: [RW, RW] },
			{ label: 'inert', dirs: [INERT] },
			{ label: 'last duplicate disabled', dirs: [RW, { ...RW, read: false, write: false }] },
		])('does not invent native flags for $label requests', ({ dirs }) => {
			// This builder cannot authorize Grok grants: the launch planner owns
			// their refusal. Matching argv is not proof of filesystem enforcement.
			for (const readOnlyMode of [false, true]) {
				const options = {
					baseArgs: [],
					prompt: 'inspect',
					cwd,
					agentSessionId: 'grok-resume-session',
					readOnlyMode,
				};
				const args = buildAgentArgs(grok, { ...options, additionalDirectories: dirs });
				expect(buildAdditionalDirArgs(grok, dirs)).toEqual([]);
				expect(args).toEqual(buildAgentArgs(grok, options));
				expect(args.slice(0, 2)).toEqual(['--cwd', cwd]);
				expect(args.slice(-2)).toEqual(['--resume', 'grok-resume-session']);
				expect(args).not.toContain('--add-dir');
				for (const directory of dirs) expect(args).not.toContain(directory.path);
				if (readOnlyMode) {
					expect(args).toEqual([
						'--cwd',
						cwd,
						'--output-format',
						'streaming-json',
						'--permission-mode',
						'plan',
						'--deny',
						'Bash(*)',
						'--resume',
						'grok-resume-session',
					]);
				}
			}
		});
	});

	it('Codex: --add-dir lands on `exec`, not on the `resume` subcommand', () => {
		// `codex exec resume` has no `--add-dir`. Emitted after `resume <id>` it is
		// parsed as that subcommand's flag, Codex answers "unexpected argument
		// '--add-dir' found" and exits 2, so a tab's first turn worked and every
		// follow-up died before it started.
		const codex = {
			...getAgentDefinition('codex'),
			available: true,
			capabilities: {} as AgentConfig['capabilities'],
		} as AgentConfig;

		const args = buildAgentArgs(codex, {
			baseArgs: [],
			prompt: 'hi',
			cwd: '/work',
			agentSessionId: 'thread-1',
			additionalDirectories: [RO, RW],
		});

		// Codex's flag means WRITABLE root, so only the write grant maps to it.
		expect(args.filter((a) => a === '--add-dir')).toHaveLength(1);
		const addDirIdx = args.indexOf('--add-dir');
		expect(args[addDirIdx + 1]).toBe('/shared/src');
		expect(args.indexOf('exec')).toBeLessThan(addDirIdx);
		expect(addDirIdx).toBeLessThan(args.indexOf('resume'));
		expect(args.slice(-2)).toEqual(['resume', 'thread-1']);
	});
});

// ---------------------------------------------------------------------------
// placeResumeSelectorLast: nothing may land inside Codex's `resume` subcommand
// ---------------------------------------------------------------------------
describe('placeResumeSelectorLast', () => {
	const codex = {
		...getAgentDefinition('codex'),
		available: true,
		capabilities: {} as AgentConfig['capabilities'],
	} as AgentConfig;

	/** Every spawn path: buildAgentArgs, then config options and custom args. */
	function codexResumeArgs(agentConfigValues: Record<string, unknown>, sessionCustomArgs?: string) {
		const built = buildAgentArgs(codex, {
			baseArgs: [],
			prompt: 'hi',
			cwd: '/work',
			agentSessionId: 'thread-1',
			additionalDirectories: [{ path: '/shared/src', read: true, write: true }],
		});
		return applyAgentConfigOverrides(codex, built, { agentConfigValues, sessionCustomArgs }).args;
	}

	it('keeps `resume <id>` last when custom args add exec-only flags', () => {
		// `codex exec resume` rejects --add-dir and -s; appended after the selector
		// they failed every follow-up with exit 2.
		const args = codexResumeArgs({}, '--add-dir /extra -s workspace-write');

		expect(args.slice(-2)).toEqual(['resume', 'thread-1']);
		expect(args.indexOf('--add-dir', args.indexOf('/shared/src'))).toBeLessThan(
			args.indexOf('resume')
		);
		expect(args.indexOf('-s')).toBeLessThan(args.indexOf('resume'));
	});

	it('keeps `resume <id>` last when config options add model and effort', () => {
		const args = codexResumeArgs({ model: 'gpt-5.3-codex', reasoningEffort: 'high' });

		expect(args.slice(-2)).toEqual(['resume', 'thread-1']);
		expect(args).toContain('gpt-5.3-codex');
		expect(args.indexOf('gpt-5.3-codex')).toBeLessThan(args.indexOf('resume'));
	});

	it('leaves a fresh Codex turn alone', () => {
		const args = ['exec', '--json', '-m', 'o3'];
		expect(placeResumeSelectorLast(codex, args)).toBe(args);
	});

	it('only matches the keyword after the batch-mode subcommand', () => {
		const args = ['-C', 'resume', 'exec', '--json', 'resume', 'thread-1', '-m', 'o3'];
		expect(placeResumeSelectorLast(codex, args)).toEqual([
			'-C',
			'resume',
			'exec',
			'--json',
			'-m',
			'o3',
			'resume',
			'thread-1',
		]);
	});

	it('leaves flag-style resume selectors untouched', () => {
		const agent = makeAgent({ resumeArgs: (id: string) => ['--resume', id] });
		const args = ['--print', '--resume', 'sess-1', '--model', 'opus'];
		expect(placeResumeSelectorLast(agent, args)).toBe(args);
	});
});

// ---------------------------------------------------------------------------
// Antigravity CLI (`agy`) - real definition wiring
// ---------------------------------------------------------------------------
describe('buildAgentArgs with the Antigravity definition', () => {
	const antigravity = () =>
		({
			...getAgentDefinition('antigravity'),
			available: true,
			capabilities: {} as AgentConfig['capabilities'],
		}) as AgentConfig;

	it('composes a headless run that auto-approves tools and streams JSON', () => {
		const result = buildAgentArgs(antigravity(), { baseArgs: [], prompt: 'hi' });

		expect(result).toEqual(['--dangerously-skip-permissions', '--output-format', 'stream-json']);
	});

	it('resumes a specific conversation by id', () => {
		const result = buildAgentArgs(antigravity(), {
			baseArgs: [],
			prompt: 'follow up',
			agentSessionId: '055a398f-db14-4c5f-abbb-1bf03f8120a7',
		});

		expect(result).toContain('--conversation');
		expect(result).toContain('055a398f-db14-4c5f-abbb-1bf03f8120a7');
	});

	it('enforces read-only with a session deny list, not --sandbox', () => {
		const result = buildAgentArgs(antigravity(), {
			baseArgs: [],
			prompt: 'read only please',
			readOnlyMode: true,
		});

		// agy applies a --settings deny list in every permission mode; --sandbox
		// is not a write fence, so it is not used.
		const settings = result.indexOf('--settings');
		expect(settings).toBeGreaterThanOrEqual(0);
		expect(result[settings + 1]).toBe(ANTIGRAVITY_READ_ONLY_SETTINGS);
		expect(result).not.toContain('--sandbox');
	});

	it('raises the headless timeout past the 5m CLI default without any user config', () => {
		const { args } = applyAgentConfigOverrides(antigravity(), [], {});

		expect(args).toEqual(['--print-timeout', '30m']);
	});

	it('returns the model and effort the final arguments select, for the SDK path', () => {
		const result = applyAgentConfigOverrides(antigravity(), [], {
			agentConfigValues: { model: 'gemini-4-neon', effort: 'low' },
			sessionCustomArgs: '--effort=high --model gemini-4-hydrogen-xhigh',
		});

		// The suffixed custom model conflicts with the custom effort, so the effort
		// wins and the suffix goes; modelId/effort match what agy would run.
		expect(result.modelId).toBe('gemini-4-hydrogen');
		expect(result.effort).toBe('high');
		expect(readAntigravityModelEffortArgs(result.args)).toEqual({
			model: 'gemini-4-hydrogen',
			effort: 'high',
		});
	});

	it('keeps the configured model and effort when custom args name neither', () => {
		const result = applyAgentConfigOverrides(antigravity(), [], {
			agentConfigValues: { model: 'gemini-4-neon', effort: 'low' },
			sessionCustomArgs: '--print-timeout 10m',
		});

		expect(result.modelId).toBe('gemini-4-neon');
		expect(result.effort).toBe('low');
	});

	it('keeps an effort the user chose after agy refused it, so the turn fails with its own message', () => {
		noteEffortRejection('antigravity', {
			value: 'high',
			model: 'gemini-4-neon',
			supported: ['low', 'medium'],
		});
		try {
			const result = applyAgentConfigOverrides(antigravity(), [], {
				agentConfigValues: { model: 'gemini-4-neon', effort: 'low' },
				sessionCustomArgs: '--effort=high',
			});
			expect(readAntigravityModelEffortArgs(result.args).effort).toBe('high');
			expect(result.effort).toBe('high');
		} finally {
			resetEffortRejections();
		}
	});

	it('adds model and effort flags only once the user sets them', () => {
		const { args } = applyAgentConfigOverrides(antigravity(), [], {
			agentConfigValues: { model: 'gemini-3.6-flash-high', effort: 'high' },
		});

		expect(args).toEqual([
			'--model',
			'gemini-3.6-flash-high',
			'--effort',
			'high',
			'--print-timeout',
			'30m',
		]);
	});
});

describe('replaceModelArg', () => {
	const claude = getAgentDefinition('claude-code');
	const codex = getAgentDefinition('codex');

	it('replaces the value of the model flag where it stands', () => {
		expect(
			replaceModelArg(claude, ['--print', '--model', 'opus', '--effort', 'high'], 'qwen3:latest')
		).toEqual(['--print', '--model', 'qwen3:latest', '--effort', 'high']);
	});

	it('appends the flag when the arguments name no model, after any subcommand', () => {
		// Codex reads `-m` after `exec`; a root `-m` belongs to its TUI.
		expect(replaceModelArg(codex, ['-C', '/project', 'exec', '--json'], 'gpt-oss-20b')).toEqual([
			'-C',
			'/project',
			'exec',
			'--json',
			'-m',
			'gpt-oss-20b',
		]);
	});

	it('replaces every occurrence, so no stale model is left for the CLI to pick', () => {
		// A tier model from buildAgentArgs and a stored model from the config option.
		expect(
			replaceModelArg(claude, ['--model', 'haiku', '--print', '--model', 'opus'], 'q')
		).toEqual(['--model', 'q', '--print', '--model', 'q']);
	});

	it('replaces the joined form a user may have typed in custom arguments', () => {
		expect(replaceModelArg(claude, ['--print', '--model=opus'], 'q')).toEqual([
			'--print',
			'--model=q',
		]);
	});

	it('completes a flag that was left without a value', () => {
		expect(replaceModelArg(codex, ['exec', '-m'], 'q')).toEqual(['exec', '-m', 'q']);
	});

	it('does not mutate the list it was given', () => {
		const args = ['--model', 'opus'];
		replaceModelArg(claude, args, 'q');

		expect(args).toEqual(['--model', 'opus']);
	});

	it('answers null for a provider with no model flag', () => {
		expect(replaceModelArg({}, ['--print'], 'q')).toBeNull();
		expect(replaceModelArg(null, ['--print'], 'q')).toBeNull();
	});
});

describe('placeSubcommandArgs', () => {
	const openCode = getAgentDefinition('opencode');

	it("puts them right after the provider's batch subcommand", () => {
		expect(
			placeSubcommandArgs(openCode, ['run', '--format', 'json', '--', 'prompt'], ['--standalone'])
		).toEqual(['run', '--standalone', '--format', 'json', '--', 'prompt']);
	});

	it('puts them first for a launch with no subcommand', () => {
		expect(placeSubcommandArgs(openCode, ['--session', 's1'], ['--standalone'])).toEqual([
			'--standalone',
			'--session',
			's1',
		]);
		expect(placeSubcommandArgs({}, ['--print'], ['--flag'])).toEqual(['--flag', '--print']);
		expect(placeSubcommandArgs(null, [], ['--flag'])).toEqual(['--flag']);
	});

	it('does not add an argument the launch already carries', () => {
		const args = ['run', '--standalone', '--format', 'json'];

		expect(placeSubcommandArgs(openCode, args, ['--standalone'])).toEqual(args);
	});

	it('hands back a copy when there is nothing to place', () => {
		const args = ['run'];
		const placed = placeSubcommandArgs(openCode, args, []);

		expect(placed).toEqual(args);
		expect(placed).not.toBe(args);
	});
});

describe('shared Grok launch selector compatibility', () => {
	const cwd = path.resolve('grok-selector-project');
	const nativeId = 'native:opaque-42';

	it('keeps both main compatibility exports on the shared validator', () => {
		expect(grokLaunchArgsProblem).toBe(sharedGrokLaunchArgsProblem);
		expect(processGrokLaunchArgsProblem).toBe(sharedGrokLaunchArgsProblem);
	});

	it.each<[string[], string | undefined, string | undefined]>([
		[[], undefined, undefined],
		[['--cwd', cwd], undefined, cwd],
		[[`--cwd=${cwd}`], undefined, cwd],
		[['--resume', nativeId], nativeId, cwd],
		[[`--resume=${nativeId}`], nativeId, cwd],
		[['--cwd', cwd, '--resume', nativeId], nativeId, cwd],
		[['--resume', nativeId, `--cwd=${cwd}`, '--output-format', 'streaming-json'], nativeId, cwd],
	])('accepts only the requested explicit selection: %j', (args, requestedId, requestedCwd) => {
		const original = [...args];
		expect(sharedGrokLaunchArgsProblem(args, requestedId, requestedCwd)).toBeUndefined();
		expect(args).toEqual(original);
	});

	it.each<[string[], string | undefined, string | undefined]>([
		[[], nativeId, cwd],
		[['--resume', nativeId], undefined, cwd],
		[['--resume', 'other-id'], nativeId, cwd],
		[['--resume'], nativeId, cwd],
		[['--resume='], nativeId, cwd],
		[['--resume', nativeId, `--resume=${nativeId}`], nativeId, cwd],
		[['--resume', ''], '', cwd],
		[['--resume', '  '], '  ', cwd],
		[['--resume', 'native\n42'], 'native\n42', cwd],
		[['--resume', 'native\x0042'], 'native\x0042', cwd],
		[['--resume', 'native\x7f42'], 'native\x7f42', cwd],
		[['--cwd', path.join(cwd, 'other')], undefined, cwd],
		[[`--cwd=${cwd}`, '--cwd', cwd], undefined, cwd],
		[['--cwd'], undefined, cwd],
		[['--cwd='], undefined, cwd],
		[['--cwd', cwd], undefined, undefined],
	])('refuses a mismatched retained request: %j', (args, requestedId, requestedCwd) => {
		expect(sharedGrokLaunchArgsProblem(args, requestedId, requestedCwd)).toBe(
			'Grok resume or working-directory arguments do not match the retained launch request.'
		);
	});

	it.each([
		'--continue',
		'--continue=true',
		'-c',
		'-cother',
		'--fork-session',
		'--fork-session=other',
		'--session-id',
		'--session-id=other',
		'--worktree',
		'--worktree=other',
		'-w',
		'-wother',
		'-r',
		'-rother',
		'--',
	])(
		'refuses implicit or alternate ownership selector %s even with an exact resume',
		(selector) => {
			expect(sharedGrokLaunchArgsProblem(['--resume', nativeId, selector], nativeId, cwd)).toBe(
				'Grok implicit continuation, fork or workspace selectors cannot supply native launch ownership.'
			);
		}
	);
});
