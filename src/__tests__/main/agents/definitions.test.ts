/**
 * Tests for agent-definitions.ts
 *
 * Tests the agent definition data structures and helper functions.
 */

import { describe, it, expect } from 'vitest';
import {
	AGENT_CAPABILITIES,
	AGENT_DEFINITIONS,
	getAgentDefinition,
	getAgentIds,
	getVisibleAgentDefinitions,
	type AgentDefinition,
	type AgentConfigOption,
} from '../../../main/agents';
import { hasOwnBinary } from '../../../main/agents/definitions';
import { getAgentCapabilities } from '../../../main/agents/capabilities';
import { getAgentLoginCommand } from '../../../shared/agentMetadata';

describe('agent-definitions', () => {
	describe('AGENT_DEFINITIONS', () => {
		it('should contain all expected agents', () => {
			const agentIds = AGENT_DEFINITIONS.map((def) => def.id);

			expect(agentIds).toContain('terminal');
			expect(agentIds).toContain('claude-code');
			expect(agentIds).toContain('codex');
			expect(agentIds).toContain('opencode');
			expect(agentIds).toContain('gemini-cli');
			expect(agentIds).toContain('qwen3-coder');
			expect(agentIds).toContain('copilot-cli');
			expect(agentIds).toContain('hermes');
			expect(agentIds).toContain('pi');
			expect(agentIds).toContain('omp');
			expect(agentIds).toContain('acp');
		});

		it('gives only the ACP agent no program of its own', () => {
			// Every other provider ships a CLI, so an empty name there is a mistake.
			expect(AGENT_DEFINITIONS.filter((def) => !hasOwnBinary(def)).map((def) => def.id)).toEqual([
				'acp',
			]);
		});

		it('should have omp with batch mode and json output configuration', () => {
			const omp = AGENT_DEFINITIONS.find((def) => def.id === 'omp');
			expect(omp).toBeDefined();
			expect(omp?.name).toBe('Oh My Pi');
			expect(omp?.command).toBe('omp');
			expect(omp?.binaryName).toBe('omp');
			expect(omp?.batchModePrefix).toEqual(['-p']);
			expect(omp?.jsonOutputArgs).toEqual(['--mode', 'json']);
			expect(omp?.resumeArgs?.('abc')).toEqual(['--resume', 'abc']);
			expect(omp?.modelArgs?.('opus')).toEqual(['--model', 'opus']);
			expect(omp?.hidden).toBeFalsy();
		});

		it('should have required properties on all definitions', () => {
			for (const def of AGENT_DEFINITIONS) {
				expect(def.id).toBeDefined();
				expect(def.name).toBeDefined();
				expect(def.binaryName).toBeDefined();
				expect(def.command).toBeDefined();
				expect(def.args).toBeDefined();
				expect(Array.isArray(def.args)).toBe(true);
			}
		});

		it('should have terminal as a hidden agent', () => {
			const terminal = AGENT_DEFINITIONS.find((def) => def.id === 'terminal');
			expect(terminal?.hidden).toBe(true);
		});

		it('should have claude-code with correct base args', () => {
			const claudeCode = AGENT_DEFINITIONS.find((def) => def.id === 'claude-code');
			expect(claudeCode).toBeDefined();
			expect(claudeCode?.args).toContain('--print');
			expect(claudeCode?.args).toContain('--verbose');
			expect(claudeCode?.args).toContain('--output-format');
			expect(claudeCode?.args).toContain('stream-json');
			// Base args are the standard-permission default; --dangerously-skip-permissions
			// only applies in full permission mode via fullAccessArgs.
			expect(claudeCode?.args).not.toContain('--dangerously-skip-permissions');
			expect(claudeCode?.fullAccessArgs).toContain('--dangerously-skip-permissions');
		});

		it('should have codex with batch mode configuration', () => {
			const codex = AGENT_DEFINITIONS.find((def) => def.id === 'codex');
			expect(codex).toBeDefined();
			expect(codex?.batchModePrefix).toEqual(['exec']);
			expect(codex?.batchModeArgs).toContain('--dangerously-bypass-approvals-and-sandbox');
			expect(codex?.jsonOutputArgs).toEqual(['--json']);
		});

		it('codex read-only must not carry the sandbox bypass flag', () => {
			const codex = AGENT_DEFINITIONS.find((def) => def.id === 'codex');
			// --dangerously-bypass-approvals-and-sandbox NULLIFIES --sandbox
			// read-only, so carrying it in readOnlyArgs let read-only consults
			// write files. `exec` is non-interactive on its own; the sandbox
			// denial feeds back to the model and the run continues.
			expect(codex?.readOnlyArgs).toEqual(['--sandbox', 'read-only', '--skip-git-repo-check']);
		});

		it('should have opencode with batch mode configuration', () => {
			const opencode = AGENT_DEFINITIONS.find((def) => def.id === 'opencode');
			expect(opencode).toBeDefined();
			expect(opencode?.batchModePrefix).toEqual(['run']);
			expect(opencode?.jsonOutputArgs).toEqual(['--format', 'json', '--thinking']);
			// noPromptSeparator removed: '--' separator prevents yargs from misinterpreting prompt content (#527)
			expect(opencode?.noPromptSeparator).toBeUndefined();
		});

		it('should have copilot configured to use a PTY for interactive sessions', () => {
			const copilot = AGENT_DEFINITIONS.find((def) => def.id === 'copilot-cli');
			expect(copilot).toBeDefined();
			expect(copilot?.requiresPty).toBe(true);
			expect(copilot?.jsonOutputArgs).toEqual(['--output-format', 'json']);
			expect(copilot?.readOnlyArgs).toEqual([
				'--allow-tool=read,url',
				'--deny-tool=write,shell,memory,github',
				'--no-ask-user',
			]);
			expect(copilot?.readOnlyCliEnforced).toBe(true);
		});

		it('should configure Pi for documented JSONL batch output', () => {
			const pi = AGENT_DEFINITIONS.find((def) => def.id === 'pi');
			expect(pi?.batchModePrefix).toEqual(['-p']);
			expect(pi?.jsonOutputArgs).toEqual(['--mode', 'json']);
			expect(pi?.noPromptSeparator).toBe(true);
			expect(pi?.resumeArgs?.('pi-session-1')).toEqual(['--session', 'pi-session-1']);
			expect(pi?.readOnlyArgs).toEqual(['--tools', 'read,grep,find,ls']);
			expect(pi?.readOnlyCliEnforced).toBe(true);
			expect(pi?.noToolsArgs).toEqual(['--no-tools']);
			expect(pi?.modelArgs?.('anthropic/claude-sonnet-4')).toEqual([
				'--model',
				'anthropic/claude-sonnet-4',
			]);
			expect(pi?.imageArgs?.('/tmp/image.png')).toEqual(['@/tmp/image.png']);
		});

		it('should keep Hermes on the documented plain-text batch path', () => {
			const hermes = AGENT_DEFINITIONS.find((def) => def.id === 'hermes');
			expect(hermes?.batchModePrefix).toEqual(['chat']);
			expect(hermes?.batchModeArgs).toEqual(['-Q', '--yolo']);
			expect(hermes?.jsonOutputArgs).toBeUndefined();
			expect(hermes?.resumeArgs).toBeUndefined();
			expect(hermes?.promptArgs?.('hello')).toEqual(['-q', 'hello']);
		});

		it('should have opencode with default env vars for YOLO mode and disabled question tool', () => {
			const opencode = AGENT_DEFINITIONS.find((def) => def.id === 'opencode');
			expect(opencode?.defaultEnvVars).toBeDefined();
			const configContent = opencode?.defaultEnvVars?.OPENCODE_CONFIG_CONTENT;
			expect(configContent).toBeDefined();

			// Verify it's valid JSON
			const config = JSON.parse(configContent!);

			// Should have permission settings for YOLO mode
			expect(config.permission).toBeDefined();
			expect(config.permission['*']).toBe('allow');
			expect(config.permission.external_directory).toBe('allow');

			// Should disable the question tool to prevent batch mode hangs
			// The question tool waits for stdin input which causes hangs in batch mode
			expect(config.tools).toBeDefined();
			expect(config.tools.question).toBe(false);
		});

		it('denies the shell, edits and subagents to the OpenCode agent read-only turns use', () => {
			const opencode = getAgentDefinition('opencode')!;
			const agentName = opencode.readOnlyArgs![opencode.readOnlyArgs!.indexOf('--agent') + 1];
			const readOnly = JSON.parse(opencode.readOnlyEnvOverrides!.OPENCODE_CONFIG_CONTENT);
			expect(readOnly.agent[agentName].permission).toEqual({
				edit: 'deny',
				bash: 'deny',
				task: 'deny',
			});
			// An ordinary turn may be pinned to the same agent and keeps every tool.
			const ordinary = JSON.parse(opencode.defaultEnvVars!.OPENCODE_CONFIG_CONTENT);
			expect(ordinary.agent).toBeUndefined();
		});

		it('disables the shell tool in Factory Droid read-only turns only', () => {
			const droid = getAgentDefinition('factory-droid');
			expect(droid?.readOnlyArgs).toEqual(['--disabled-tools=Execute']);
			expect(droid?.batchModeArgs).toEqual(['--skip-permissions-unsafe']);
			expect(droid?.yoloModeArgs).toEqual(['--skip-permissions-unsafe']);
		});

		it('should have claude-code with defaultEnvVars disabling background tasks', () => {
			// Background tasks are disabled across every spawn path (desktop UI, CLI batch, --live, SSH).
			// Two motivations: short-lived batch sessions exit before background tasks finish (#861), and
			// the run_in_background + Monitor poll wrapper deadlocks on a self-matching `pgrep -f` when
			// the watched regex appears in the wrapper's own argv - observed in long-running desktop tabs.
			const claudeCode = AGENT_DEFINITIONS.find((def) => def.id === 'claude-code');
			expect(claudeCode?.defaultEnvVars).toBeDefined();
			expect(claudeCode?.defaultEnvVars?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe('1');
		});

		it('should deny Monitor to claude-code under the same variable', () => {
			// The variable alone no longer covers Monitor (claude 2.1.358 still offers it). The `=`
			// form matters: the space form is variadic and swallows a positional prompt.
			const claudeCode = AGENT_DEFINITIONS.find((def) => def.id === 'claude-code');
			expect(claudeCode?.envGatedArgs).toEqual({
				envVar: 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS',
				args: ['--disallowedTools=Monitor'],
			});
		});
	});

	describe('getAgentDefinition', () => {
		it('should return definition for valid agent ID', () => {
			const claudeCode = getAgentDefinition('claude-code');
			expect(claudeCode).toBeDefined();
			expect(claudeCode?.id).toBe('claude-code');
			expect(claudeCode?.name).toBe('Claude Code');
		});

		it('should return undefined for invalid agent ID', () => {
			const invalid = getAgentDefinition('non-existent-agent');
			expect(invalid).toBeUndefined();
		});

		it('should return definition for all known agents', () => {
			const knownAgents = [
				'terminal',
				'claude-code',
				'codex',
				'opencode',
				'gemini-cli',
				'copilot-cli',
				'omp',
				'qwen3-coder',
			];
			for (const agentId of knownAgents) {
				const def = getAgentDefinition(agentId);
				expect(def).toBeDefined();
				expect(def?.id).toBe(agentId);
			}
		});
	});

	describe('getAgentIds', () => {
		it('should return array of all agent IDs', () => {
			const ids = getAgentIds();
			expect(Array.isArray(ids)).toBe(true);
			expect(ids.length).toBeGreaterThan(0);
			expect(ids).toContain('claude-code');
			expect(ids).toContain('terminal');
		});

		it('should match AGENT_DEFINITIONS length', () => {
			const ids = getAgentIds();
			expect(ids.length).toBe(AGENT_DEFINITIONS.length);
		});
	});

	describe('getVisibleAgentDefinitions', () => {
		it('should not include hidden agents', () => {
			const visible = getVisibleAgentDefinitions();
			const visibleIds = visible.map((def) => def.id);

			// Terminal should be hidden
			expect(visibleIds).not.toContain('terminal');
		});

		it('should include visible agents', () => {
			const visible = getVisibleAgentDefinitions();
			const visibleIds = visible.map((def) => def.id);

			expect(visibleIds).toContain('claude-code');
			expect(visibleIds).toContain('codex');
			expect(visibleIds).toContain('opencode');
		});

		it('should return fewer items than AGENT_DEFINITIONS', () => {
			const visible = getVisibleAgentDefinitions();
			expect(visible.length).toBeLessThan(AGENT_DEFINITIONS.length);
		});
	});

	describe('Agent argument builders', () => {
		it('should have resumeArgs function for claude-code', () => {
			const claudeCode = getAgentDefinition('claude-code');
			expect(claudeCode?.resumeArgs).toBeDefined();
			expect(typeof claudeCode?.resumeArgs).toBe('function');

			const args = claudeCode?.resumeArgs?.('test-session-123');
			expect(args).toEqual(['--resume', 'test-session-123']);
		});

		it('should have resumeArgs function for codex', () => {
			const codex = getAgentDefinition('codex');
			expect(codex?.resumeArgs).toBeDefined();

			const args = codex?.resumeArgs?.('thread-456');
			expect(args).toEqual(['resume', 'thread-456']);
		});

		it('should have resumeArgs function for opencode', () => {
			const opencode = getAgentDefinition('opencode');
			expect(opencode?.resumeArgs).toBeDefined();

			const args = opencode?.resumeArgs?.('session-789');
			expect(args).toEqual(['--session', 'session-789']);
		});

		it('should have modelArgs function for opencode', () => {
			const opencode = getAgentDefinition('opencode');
			expect(opencode?.modelArgs).toBeDefined();

			const args = opencode?.modelArgs?.('ollama/qwen3:8b');
			expect(args).toEqual(['--model', 'ollama/qwen3:8b']);
		});

		it('should have workingDirArgs function for codex', () => {
			const codex = getAgentDefinition('codex');
			expect(codex?.workingDirArgs).toBeDefined();

			const args = codex?.workingDirArgs?.('/path/to/project');
			expect(args).toEqual(['-C', '/path/to/project']);
		});

		it('should use = syntax for Copilot resume args', () => {
			const copilot = getAgentDefinition('copilot-cli');
			expect(copilot?.resumeArgs).toBeDefined();

			const args = copilot?.resumeArgs?.('session-789');
			expect(args).toEqual(['--resume=session-789']);
		});

		it('should have imageArgs function for codex', () => {
			const codex = getAgentDefinition('codex');
			expect(codex?.imageArgs).toBeDefined();

			const args = codex?.imageArgs?.('/path/to/image.png');
			expect(args).toEqual(['-i', '/path/to/image.png']);
		});

		it('should have imageArgs function for opencode', () => {
			const opencode = getAgentDefinition('opencode');
			expect(opencode?.imageArgs).toBeDefined();

			const args = opencode?.imageArgs?.('/path/to/image.png');
			expect(args).toEqual(['-f', '/path/to/image.png']);
		});

		it('should embed Copilot images into prompts using @mentions', () => {
			const copilot = getAgentDefinition('copilot-cli');
			expect(copilot?.imagePromptBuilder).toBeDefined();

			const promptPrefix = copilot?.imagePromptBuilder?.([
				'/tmp/screenshot-1.png',
				'/tmp/screenshot-2.jpg',
			]);
			expect(promptPrefix).toContain('@/tmp/screenshot-1.png');
			expect(promptPrefix).toContain('@/tmp/screenshot-2.jpg');
		});

		// Neither CLI has an attachment flag, but both open an image path named in
		// the prompt with their file tool (verified live, fresh and resumed). A
		// leading `@` is literal text to both, so the paths go in bare.
		it.each(['grok', 'antigravity'])(
			'should embed %s images as plain paths and accept images on resume',
			(agentId) => {
				const agent = getAgentDefinition(agentId);
				expect(agent?.imageArgs).toBeUndefined();
				expect(agent?.imagePromptBuilder?.(['/tmp/a.png', '/tmp/b.jpg'])).toBe(
					'Use these attached images as context:\n/tmp/a.png\n/tmp/b.jpg\n\n'
				);
				expect(agent?.imagePromptBuilder?.([])).toBe('');
				// Grok keeps the legacy builder but withholds the flags: its
				// prompt-file plan refuses image turns until a host image-bounds producer exists.
				const advertised = agentId !== 'grok';
				expect(getAgentCapabilities(agentId)).toMatchObject({
					supportsImageInput: advertised,
					supportsImageInputOnResume: advertised,
				});
			}
		);
	});

	describe('Codex cyber access program', () => {
		it('builds the --cyber-access-program flag for codex only', () => {
			expect(getAgentDefinition('codex')?.cyberAccessProgramArgs?.('daybreak_blue')).toEqual([
				'--cyber-access-program',
				'daybreak_blue',
			]);
			expect(getAgentDefinition('claude-code')?.cyberAccessProgramArgs).toBeUndefined();
		});
	});

	describe('Agent config options', () => {
		it('should have configOptions for codex', () => {
			const codex = getAgentDefinition('codex');
			expect(codex?.configOptions).toBeDefined();
			expect(Array.isArray(codex?.configOptions)).toBe(true);

			const modelOption = codex?.configOptions?.find((opt) => opt.key === 'model');
			expect(modelOption).toBeDefined();
			expect(modelOption?.type).toBe('text');

			const reasoningOption = codex?.configOptions?.find((opt) => opt.key === 'reasoningEffort');
			expect(reasoningOption).toBeDefined();
			expect(reasoningOption?.type).toBe('select');
			expect((reasoningOption as any)?.dynamic).toBe(true);
			// The static fallback shown before models_cache.json exists. `minimal`
			// is refused by every current Codex model with a 400, so offering it
			// would hand the user a setting that fails every turn.
			expect((reasoningOption as any)?.options).not.toContain('minimal');
			expect((reasoningOption as any)?.options).toEqual(
				expect.arrayContaining(['', 'low', 'medium', 'high', 'xhigh'])
			);
			expect(reasoningOption?.argBuilder?.('xhigh')).toEqual([
				'-c',
				'model_reasoning_effort="xhigh"',
			]);
			expect(reasoningOption?.argBuilder?.('')).toEqual([]);

			const summaryOption = codex?.configOptions?.find((opt) => opt.key === 'reasoningSummary');
			expect(summaryOption?.type).toBe('select');
			expect(codex?.configOptions?.filter((opt) => opt.key === 'reasoningSummary')).toHaveLength(1);
			expect(summaryOption?.default).toBe('auto');
			expect((summaryOption as any)?.options).toEqual([
				'auto',
				'concise',
				'detailed',
				'none',
				'inherit',
			]);
			expect((summaryOption as any)?.optionLabels).toEqual({
				auto: 'Auto (recommended)',
				concise: 'Concise',
				detailed: 'Detailed',
				none: 'None',
				inherit: 'Codex config (exec turns only)',
			});
		});

		describe('codex reasoningSummary argBuilder', () => {
			const build = (value: unknown) => {
				const option = getAgentDefinition('codex')?.configOptions?.find(
					(opt) => opt.key === 'reasoningSummary'
				);
				return option?.argBuilder?.(value as string);
			};

			// '' is the old default and is stored on many agents; it means auto now.
			it.each([
				['', 'auto'],
				[undefined, 'auto'],
				['auto', 'auto'],
				['concise', 'concise'],
				['detailed', 'detailed'],
				['none', 'none'],
			])('builds the flag for %j as %s', (value, sent) => {
				expect(build(value)).toEqual(['-c', `model_reasoning_summary="${sent}"`]);
			});

			// inherit leaves Codex's config in charge; anything off the allowlist is
			// never interpolated, so a hostile stored value cannot inject a flag.
			it.each(['inherit', 'auto" --foo', 'AUTO', ' auto ', 'garbage'])(
				'sends nothing for %j',
				(value) => {
					expect(build(value)).toEqual([]);
				}
			);
		});

		it('should have configOptions for opencode', () => {
			const opencode = getAgentDefinition('opencode');
			expect(opencode?.configOptions).toBeDefined();

			const modelOption = opencode?.configOptions?.find((opt) => opt.key === 'model');
			expect(modelOption).toBeDefined();
			expect(modelOption?.type).toBe('text');
			expect(modelOption?.default).toBe('');

			// Test argBuilder
			expect(modelOption?.argBuilder).toBeDefined();
			expect(modelOption?.argBuilder?.('ollama/qwen3:8b')).toEqual(['--model', 'ollama/qwen3:8b']);
			expect(modelOption?.argBuilder?.('')).toEqual([]);
			expect(modelOption?.argBuilder?.('  ')).toEqual([]);
		});

		it('should expose only the batch-meaningful Copilot config knobs', () => {
			const copilot = getAgentDefinition('copilot-cli');
			expect(copilot?.configOptions).toBeDefined();

			// The only user-facing knobs we expose are model, contextWindow, and
			// reasoningEffort. The autopilot / allow-all-paths / allow-all-urls /
			// experimental / screen-reader flags are intentionally omitted: batch
			// mode already runs with --allow-all, and the rest are either
			// interactive-only or general user preferences (see definitions.ts).
			const keys = (copilot?.configOptions || []).map((opt) => opt.key).sort();
			expect(keys).toEqual(['contextWindow', 'model', 'reasoningEffort']);

			const reasoningEffort = copilot?.configOptions?.find((opt) => opt.key === 'reasoningEffort');
			expect(reasoningEffort?.type).toBe('select');
			expect(reasoningEffort?.argBuilder?.('high')).toEqual(['--reasoning-effort', 'high']);
			expect(reasoningEffort?.argBuilder?.('')).toEqual([]);
		});

		it('should run Grok batch with --always-approve matching yoloModeArgs', () => {
			const grok = getAgentDefinition('grok');
			// batchModeArgs must equal yoloModeArgs (same pattern as Copilot's
			// --allow-all) so the CLI spawner's read-only filter strips the approve
			// flag: grok's clap hard-errors on a repeated --permission-mode
			// ("cannot be used multiple times"), so batchModeArgs must never carry
			// ['--permission-mode', 'bypassPermissions'] alongside readOnlyArgs'
			// ['--permission-mode', 'plan'].
			expect(grok?.batchModeArgs).toEqual(['--always-approve']);
			expect(grok?.yoloModeArgs).toEqual(['--always-approve']);
			// --deny Bash(*) keeps headless read-only turns alive: without it a
			// shell command classified non-read-only PROMPTS, headless grok answers
			// every prompt with "cancelled", and a cancelled prompt kills the whole
			// turn. A policy deny feeds back to the model and the turn continues.
			expect(grok?.readOnlyArgs).toEqual(['--permission-mode', 'plan', '--deny', 'Bash(*)']);
		});

		it('preserves explicit Grok models without inventing a fallback catalog', () => {
			const grok = getAgentDefinition('grok');
			const modelOption = grok?.configOptions?.find((opt) => opt.key === 'model');
			if (modelOption?.type !== 'text') throw new Error('Expected Grok model text option');
			expect(modelOption).toMatchObject({ type: 'text', default: '' });
			expect(modelOption).not.toHaveProperty('options');
			expect(modelOption).not.toHaveProperty('dynamic');
			expect(modelOption?.argBuilder?.(modelOption.default)).toEqual([]);
			const selectedModel = ' gateway/custom-model-v2 ';
			expect(modelOption?.argBuilder?.(selectedModel)).toEqual(['-m', 'gateway/custom-model-v2']);
			expect(grok?.modelArgs?.(selectedModel)).toEqual(['-m', 'gateway/custom-model-v2']);
		});

		it('keeps Grok effort inherited until a value is selected without advertising a universal menu', () => {
			const grok = getAgentDefinition('grok');
			const reasoningEffort = grok?.configOptions?.find((opt) => opt.key === 'reasoningEffort');
			if (reasoningEffort?.type !== 'text') throw new Error('Expected Grok effort text option');
			expect(reasoningEffort).toMatchObject({ type: 'text', default: '' });
			expect(reasoningEffort).not.toHaveProperty('options');
			expect(reasoningEffort).not.toHaveProperty('dynamic');
			expect(grok?.configOptions?.filter((opt) => opt.key === 'reasoningEffort')).toHaveLength(1);
			expect(reasoningEffort?.argBuilder?.(reasoningEffort.default)).toEqual([]);
		});

		it.each(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])(
			'emits exactly one Grok reasoning pair for explicit %s without changing its value',
			(effort) => {
				const grok = getAgentDefinition('grok');
				const reasoningEffort = grok?.configOptions?.find((opt) => opt.key === 'reasoningEffort');
				if (reasoningEffort?.type !== 'text') throw new Error('Expected Grok effort text option');
				// The scalar builder preserves input. Final composition owns selected-model
				// validation, including none and refusal memory (agent-args.test.ts).
				expect(reasoningEffort?.argBuilder?.(effort)).toEqual(['--reasoning-effort', effort]);
				expect(reasoningEffort?.argBuilder?.(` \t${effort.toUpperCase()}\n `)).toEqual([
					'--reasoning-effort',
					effort.toUpperCase(),
				]);
			}
		);

		it.each(['budget:balanced', 'custom-menu/high', 'medium (preferred)'])(
			'preserves Grok menu ID %s for final validation without translating it to a rung',
			(menuId) => {
				const grok = getAgentDefinition('grok');
				const reasoningEffort = grok?.configOptions?.find((opt) => opt.key === 'reasoningEffort');
				if (reasoningEffort?.type !== 'text') throw new Error('Expected Grok effort text option');
				expect(reasoningEffort?.argBuilder?.(` ${menuId} `)).toEqual([
					'--reasoning-effort',
					menuId,
				]);
			}
		);

		it.each(['', '   ', '\t\n'])(
			'keeps blank Grok model and effort %j inherited without emitting empty flags',
			(value) => {
				const grok = getAgentDefinition('grok');
				for (const key of ['model', 'reasoningEffort']) {
					const option = grok?.configOptions?.find((opt) => opt.key === key);
					if (option?.type !== 'text') throw new Error(`Expected Grok ${key} text option`);
					expect(option?.argBuilder?.(value)).toEqual([]);
				}
				expect(grok?.modelArgs?.(value)).toEqual([]);
			}
		);

		it('should run Copilot batch with --allow-all (no --silent, no per-flag toggles)', () => {
			const copilot = getAgentDefinition('copilot-cli');
			expect(copilot?.batchModeArgs).toEqual(['--allow-all']);
			expect(copilot?.batchModeArgs).not.toContain('--silent');
			expect(copilot?.yoloModeArgs).toEqual(['--allow-all']);
		});
	});

	describe('Qwen3 Coder agent', () => {
		it('should be a visible, real agent (not hidden)', () => {
			const qwen = getAgentDefinition('qwen3-coder');
			expect(qwen).toBeDefined();
			expect(qwen?.hidden).toBeFalsy();
			expect(qwen?.binaryName).toBe('qwen');
			expect(qwen?.command).toBe('qwen');
		});

		it('should build modelArgs and stream-json output args', () => {
			const qwen = getAgentDefinition('qwen3-coder');
			expect(qwen?.modelArgs?.('qwen3-coder-plus')).toEqual(['-m', 'qwen3-coder-plus']);
			expect(qwen?.jsonOutputArgs).toEqual(['--output-format', 'stream-json']);
			expect(qwen?.promptArgs?.('hello')).toEqual(['-p', 'hello']);
		});

		it('should expose a free-text model config option with trimming argBuilder', () => {
			const qwen = getAgentDefinition('qwen3-coder');
			const modelOption = qwen?.configOptions?.find((opt) => opt.key === 'model');
			expect(modelOption).toBeDefined();
			expect(modelOption?.type).toBe('text');
			expect(modelOption?.default).toBe('');
			expect(modelOption?.argBuilder?.('qwen3-coder-plus')).toEqual(['-m', 'qwen3-coder-plus']);
			expect(modelOption?.argBuilder?.('')).toEqual([]);
			expect(modelOption?.argBuilder?.('  ')).toEqual([]);
		});

		it('should use --approval-mode plan for CLI-enforced read-only (never -y)', () => {
			const qwen = getAgentDefinition('qwen3-coder');
			// The plan flag stays last: --exclude-tools takes a list and would
			// otherwise read the next plain argument as a tool name.
			expect(qwen?.readOnlyArgs).toEqual([
				'--exclude-tools=write_file',
				'--exclude-tools=edit',
				'--exclude-tools=notebook_edit',
				'--approval-mode',
				'plan',
			]);
			expect(qwen?.readOnlyCliEnforced).toBe(true);
			expect(qwen?.readOnlyArgs).not.toContain('-y');
		});
	});

	describe('Oh My Pi agent', () => {
		it('should restrict to read-only tools for CLI-enforced read-only', () => {
			const omp = getAgentDefinition('omp');
			expect(omp?.readOnlyArgs).toEqual(['--tools', 'read,grep,glob']);
			expect(omp?.readOnlyCliEnforced).toBe(true);
		});
	});

	describe('Type definitions', () => {
		it('should export AgentDefinition type', () => {
			const def: AgentDefinition = {
				id: 'test',
				name: 'Test Agent',
				binaryName: 'test',
				command: 'test',
				args: [],
			};
			expect(def.id).toBe('test');
		});

		it('should export AgentConfigOption type', () => {
			const option: AgentConfigOption = {
				key: 'testKey',
				type: 'text',
				label: 'Test Label',
				description: 'Test description',
				default: 'default value',
			};
			expect(option.key).toBe('testKey');
		});
	});
});

// ---------------------------------------------------------------------------
// Additional Directories: per-provider grant mapping
// ---------------------------------------------------------------------------
describe('Antigravity read-only and no-tools settings', () => {
	const agy = () => getAgentDefinition('antigravity')!;
	const denies = (args: string[] | undefined) => {
		expect(args?.[0]).toBe('--settings');
		return JSON.parse(args![1]).permissions.deny as string[];
	};

	// agy applies deny rules in every permission mode, including the
	// --dangerously-skip-permissions batch runs use (verified agy 1.5.16).
	it('read-only denies every mutating action but keeps reads', () => {
		const rules = denies(agy().readOnlyArgs);
		expect(rules).toEqual(
			expect.arrayContaining(['command(*)', 'write_file(*)', 'execute_url(*)', 'mcp(*)'])
		);
		expect(rules).not.toContain('read_file(*)');
		expect(agy().readOnlyCliEnforced).toBe(true);
		expect(getAgentCapabilities('antigravity').supportsReadOnlyMode).toBe(true);
		// --sandbox only restricts terminal commands; it is not the fence.
		expect(agy().readOnlyArgs).not.toContain('--sandbox');
	});

	it('no-tools denies reads too, and only uses rules agy parses', () => {
		const rules = denies(agy().noToolsArgs);
		expect(rules).toEqual(expect.arrayContaining(['read_file(*)', 'read_url(*)']));
		expect(rules).toEqual(expect.arrayContaining(denies(agy().readOnlyArgs)));
		// The settings schema pattern; agy ignores rules it cannot parse.
		for (const rule of rules) {
			expect(rule).toMatch(
				/^(command|read_file|write_file|read_url|execute_url|mcp|unsandboxed)\(.*\)$/
			);
		}
	});
});

describe('additionalDirArgs', () => {
	const GRANTS = [
		{ path: '/ref/docs', read: true, write: false }, // read-only
		{ path: '/out/drop', read: false, write: true }, // write-only
		{ path: '/shared/src', read: true, write: true }, // read + write
		{ path: '/ignored', read: false, write: false }, // inert
	];

	const argsFor = (id: string) => {
		const def = AGENT_DEFINITIONS.find((d) => d.id === id);
		return def?.additionalDirArgs?.(GRANTS);
	};

	it('claude-code: --add-dir allows tool access, so every granted dir maps', () => {
		// `--add-dir` is access (read AND write). It cannot express write-only, so
		// the write-only dir is still passed and the prompt enforces "never read it".
		expect(argsFor('claude-code')).toEqual([
			'--add-dir',
			'/ref/docs',
			'--add-dir',
			'/out/drop',
			'--add-dir',
			'/shared/src',
		]);
	});

	it('copilot-cli: same access semantics as Claude Code', () => {
		expect(argsFor('copilot-cli')).toEqual([
			'--add-dir',
			'/ref/docs',
			'--add-dir',
			'/out/drop',
			'--add-dir',
			'/shared/src',
		]);
	});

	it('antigravity: --add-dir adds a workspace folder, so every granted dir maps', () => {
		expect(argsFor('antigravity')).toEqual([
			'--add-dir',
			'/ref/docs',
			'--add-dir',
			'/out/drop',
			'--add-dir',
			'/shared/src',
		]);
	});

	it('codex: --add-dir adds a WRITABLE sandbox root, so read-only grants do not map', () => {
		// Codex's flag is narrower than Claude's. Passing a read-only dir here would
		// hand the sandbox write access the user never granted.
		expect(argsFor('codex')).toEqual(['--add-dir', '/out/drop', '--add-dir', '/shared/src']);
	});

	it('drops inert grants for every provider that has a builder', () => {
		for (const def of AGENT_DEFINITIONS) {
			const args = def.additionalDirArgs?.(GRANTS);
			if (!args) continue;
			expect(args, `${def.id} leaked a grant with neither read nor write`).not.toContain(
				'/ignored'
			);
		}
	});

	it('opencode has no native mechanism and falls back to the prompt', () => {
		expect(argsFor('opencode')).toBeUndefined();
	});
});

/**
 * The definition, the capability record, and the login table describe one
 * binary from three files. They drifted for Qwen: the definition wired
 * `--approval-mode plan` with `readOnlyCliEnforced: true` while the capability
 * record said read-only was unsupported (so the composer never offered the
 * toggle), and the login table named a binary `qwen3-coder` that does not
 * exist (`binaryName` is `qwen`).
 */
describe('definition / capability / login parity', () => {
	it('advertises read-only mode for every agent whose CLI enforces it', () => {
		for (const def of AGENT_DEFINITIONS) {
			if (!def.readOnlyCliEnforced || !def.readOnlyArgs?.length) continue;
			expect(
				AGENT_CAPABILITIES[def.id]?.supportsReadOnlyMode,
				`${def.id} enforces read-only on the CLI but hides the toggle`
			).toBe(true);
		}
	});

	it('runs the login flow through the same binary the agent spawns with', () => {
		for (const def of AGENT_DEFINITIONS) {
			const login = getAgentLoginCommand(def.id);
			if (!login) continue;
			expect(login.binary, `${def.id} login binary`).toBe(def.binaryName);
		}
	});
});
