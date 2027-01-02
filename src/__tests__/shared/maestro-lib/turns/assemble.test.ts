/**
 * `assembleTurn`: the rules of `Plans/maestro-tui-prompt-assembly.md` section 8.2, one test
 * each. The byte-for-byte match with the desktop is the parity test; this file pins the
 * decisions (PA1 to PA17) and the refusals.
 */
import { describe, it, expect } from 'vitest';
import {
	assembleAutoRunTurn,
	assembleSideQuestionTurn,
	assembleTurn,
	type AssembledTurn,
	type TurnAgent,
	type TurnContext,
	type TurnMessage,
	type TurnTab,
} from '../../../../shared/maestro-lib/turns/assemble';
import { READ_ONLY_PLAN_INSTRUCTION } from '../../../../shared/maestro-lib/turns/prompt';
import { embedSystemPromptInPrompt } from '../../../../shared/embeddedSystemPrompt';
import { FIXED_NOW, makeAgent, makeContext, makeTab } from './fixtures';
import {
	applyAgentConfigOverrides,
	buildAgentArgs,
	filterYoloArgs,
} from '../../../../shared/maestro-lib/launch/agent-args';
import { buildSideQuestionPrompt } from '../../../../shared/sideQuestion';
import { AGENT_MODES, agentModeFields } from '../../../helpers/mockSession';

const SEP = '\n\n---\n\n';

function assemble(
	options: {
		agent?: Partial<TurnAgent>;
		tab?: Partial<TurnTab>;
		message?: Partial<TurnMessage>;
		context?: Partial<TurnContext>;
		toolType?: string;
	} = {}
): AssembledTurn {
	const toolType = options.toolType ?? options.agent?.toolType ?? 'claude-code';
	const result = assembleTurn(
		makeAgent({ toolType, ...options.agent }),
		makeTab(options.tab),
		{ text: 'hello', ...options.message },
		makeContext(toolType, options.context)
	);
	if (!result.ok) throw new Error(`expected a turn: ${result.message}`);
	return result.turn;
}

describe('refusals', () => {
	it('refuses a provider that cannot run a single turn without a terminal', () => {
		const result = assembleTurn(
			makeAgent({ toolType: 'terminal' }),
			makeTab(),
			{ text: 'hi' },
			makeContext('terminal')
		);
		expect(result).toMatchObject({ ok: false, reason: 'no-batch-mode' });
	});

	it('refuses a message with no text, no image and no command', () => {
		const result = assembleTurn(makeAgent(), makeTab(), { text: '  ' }, makeContext());
		expect(result).toMatchObject({ ok: false, reason: 'empty' });
	});

	it('accepts an image with no text', () => {
		const turn = assemble({ message: { text: '', images: ['a.png'] } });
		expect(turn.entry.images).toEqual(['a.png']);
		expect(turn.launch.hasImages).toBe(true);
	});
});

describe('the user prompt (PA1: composer rules for every message)', () => {
	it('appends the nudge and keeps it out of the transcript entry', () => {
		const turn = assemble({ agent: { nudgeMessage: 'be brief' } });
		expect(turn.prompt).toContain(`hello${SEP}be brief`);
		expect(turn.entry.text).toBe('hello');
	});

	it('prefixes the new-session message on the first turn only', () => {
		const first = assemble({ agent: { newSessionMessage: 'rules' } });
		expect(first.prompt).toContain(`rules${SEP}hello`);
		const later = assemble({
			agent: { newSessionMessage: 'rules' },
			tab: { agentSessionId: 'sess-1' },
		});
		expect(later.prompt).not.toContain('rules');
	});

	it('appends the plan instruction when the tab is read-only', () => {
		const turn = assemble({ tab: { readOnlyMode: true } });
		expect(turn.prompt).toContain(`hello${READ_ONLY_PLAN_INSTRUCTION}`);
		expect(turn.entry.readOnly).toBe(true);
	});

	it('uses the image-only default for an image with no text', () => {
		const turn = assemble({ message: { text: '', images: ['a.png'] } });
		expect(turn.prompt).toContain('DESCRIBE THE IMAGE');
	});

	it('folds in the pending merged context and says it was consumed (PA17)', () => {
		const turn = assemble({ tab: { pendingMergedContext: 'EARLIER WORK' } });
		expect(turn.prompt).toContain(`EARLIER WORK${SEP}hello`);
		expect(turn.consumedMergedContext).toBe(true);
		expect(assemble().consumedMergedContext).toBe(false);
	});

	it('carries a provider handoff to its own provider only, on a message or a command', () => {
		const own = makeAgent().toolType;
		const pendingProviderHandoff = { toProvider: own, context: 'EARLIER TURNS' };
		const turn = assemble({ tab: { pendingProviderHandoff } });
		expect(turn.prompt).toContain('EARLIER TURNS');
		expect(turn.entry.text).toBe('hello');
		expect(turn.consumedProviderHandoff).toBe(true);
		const command = assemble({
			message: { text: '', command: { command: '/go', prompt: 'do it', args: '' } },
			tab: { pendingProviderHandoff },
		});
		expect(command.prompt).toContain('EARLIER TURNS');
		expect(command.consumedProviderHandoff).toBe(true);
		const foreign = assemble({
			tab: { pendingProviderHandoff: { ...pendingProviderHandoff, toProvider: 'pi' } },
		});
		expect(foreign.prompt).not.toContain('EARLIER TURNS');
		expect(foreign.consumedProviderHandoff).toBe(false);
	});

	it('puts the merged context ahead of every other layer', () => {
		const turn = assemble({
			agent: { newSessionMessage: 'rules', nudgeMessage: 'nudge' },
			tab: { pendingMergedContext: 'CTX' },
			toolType: 'codex',
			context: { prompts: { imageOnlyDefault: '', maestroSystem: undefined } },
		});
		expect(turn.prompt.startsWith(`CTX${SEP}rules${SEP}hello${SEP}nudge`)).toBe(true);
	});

	// Parity M7: a hosted agent's `@mention` hands its host the same agent-only text a local turn
	// gets from the queue drain: a released consult's replies ahead of the message, the mention's
	// notes after everything, and neither in the transcript entry.
	it("carries an @mention's agent-only context and notes where the drain puts them (M7)", () => {
		const turn = assemble({
			agent: { newSessionMessage: 'rules' },
			tab: { pendingMergedContext: 'CTX' },
			message: { text: 'hello', agentContext: 'REPLIES', agentNotes: 'CONSULTING' },
			toolType: 'codex',
			context: { prompts: { imageOnlyDefault: '', maestroSystem: undefined } },
		});
		expect(turn.prompt).toBe(`CTX${SEP}rules${SEP}REPLIES${SEP}hello${SEP}CONSULTING`);
		expect(turn.entry.text).toBe('hello');
		expect(assemble().prompt).not.toContain('CONSULTING');
	});

	it('carries the agent-only text on a Maestro command too, and keeps the entry the command (M7)', () => {
		const turn = assemble({
			message: {
				text: '/review a.ts',
				command: { command: '/review', prompt: 'Review $ARGUMENTS', args: 'a.ts' },
				agentContext: 'REPLIES',
				agentNotes: 'CONSULTING',
			},
			toolType: 'codex',
			context: { prompts: { imageOnlyDefault: '', maestroSystem: undefined } },
		});
		expect(turn.prompt).toBe(`REPLIES${SEP}Review a.ts${SEP}CONSULTING`);
		expect(turn.entry.text).toBe('Review a.ts');
	});
});

describe('a Maestro command', () => {
	const command = {
		command: '/review',
		description: 'Review',
		prompt: 'Review $ARGUMENTS',
		args: 'a.ts',
	};

	it('expands its arguments and template variables', () => {
		const turn = assemble({
			message: { text: '/review a.ts', command: { ...command, prompt: 'In {{CWD}}: $ARGUMENTS' } },
		});
		expect(turn.prompt).toContain('In /work/project: a.ts');
	});

	it('records the expanded prompt with the command, not the typed line', () => {
		const turn = assemble({ message: { text: '/review a.ts', command } });
		expect(turn.entry).toEqual({
			text: 'Review a.ts',
			aiCommand: { command: '/review', description: 'Review' },
		});
	});

	it('applies no nudge, no merged context, no read-only instruction', () => {
		const turn = assemble({
			agent: { nudgeMessage: 'nudge', newSessionMessage: 'rules' },
			tab: { agentSessionId: 'sess-1', pendingMergedContext: 'CTX', readOnlyMode: true },
			message: { text: '/review a.ts', command },
			toolType: 'codex',
			context: { prompts: { imageOnlyDefault: '', maestroSystem: undefined } },
		});
		expect(turn.prompt).toBe('Review a.ts');
		expect(turn.consumedMergedContext).toBe(false);
	});

	it("carries the new-session message on the tab's first turn, and keeps the entry bare", () => {
		const first = assemble({
			agent: { newSessionMessage: 'rules' },
			message: { text: '/review a.ts', command },
			toolType: 'codex',
			context: { prompts: { imageOnlyDefault: '', maestroSystem: undefined } },
		});
		expect(first.userPrompt).toBe(`rules${SEP}Review a.ts`);
		expect(first.prompt).toBe(`rules${SEP}Review a.ts`);
		expect(first.entry.text).toBe('Review a.ts');

		const resumed = assemble({
			agent: { newSessionMessage: 'rules' },
			tab: { agentSessionId: 'sess-1' },
			message: { text: '/review a.ts', command },
			toolType: 'codex',
			context: { prompts: { imageOnlyDefault: '', maestroSystem: undefined } },
		});
		expect(resumed.userPrompt).toBe('Review a.ts');
	});

	it('leaves the history path empty inside a command (F13)', () => {
		const turn = assemble({
			message: {
				text: '/h',
				command: { command: '/h', prompt: '[{{AGENT_HISTORY_PATH}}]', args: '' },
			},
			context: { historyFilePath: '/h/agent-1.jsonl' },
		});
		expect(turn.prompt).toContain('[]');
	});

	it('uses the injected clock for date variables', () => {
		const turn = assemble({
			message: {
				text: '/d',
				command: { command: '/d', prompt: '{{YEAR}}-{{MONTH}}-{{DAY}}', args: '' },
			},
		});
		expect(turn.prompt).toContain(
			`${FIXED_NOW.getFullYear()}-${String(FIXED_NOW.getMonth() + 1).padStart(2, '0')}-${String(FIXED_NOW.getDate()).padStart(2, '0')}`
		);
	});
});

describe('read-only and permission mode', () => {
	it('is read-only for the message, the tab, a readonly permission mode, or an Auto Run on the tree', () => {
		expect(assemble({ message: { readOnly: true } }).readOnly).toBe(true);
		expect(assemble({ tab: { readOnlyMode: true } }).readOnly).toBe(true);
		expect(assemble({ tab: { permissionMode: 'readonly' } }).readOnly).toBe(true);
		expect(assemble({ context: { autoRunHoldsTree: true } }).readOnly).toBe(true);
	});

	it('lets Force Send past an Auto Run, but not past the tab own setting', () => {
		expect(assemble({ context: { autoRunHoldsTree: true, forceParallel: true } }).readOnly).toBe(
			false
		);
		expect(
			assemble({
				tab: { readOnlyMode: true },
				context: { autoRunHoldsTree: true, forceParallel: true },
			}).readOnly
		).toBe(true);
	});

	it("reads the sender's own read-only chip in place of the tab's, never past a readonly permission", () => {
		expect(assemble({ message: { tabReadOnly: true } }).readOnly).toBe(true);
		expect(assemble({ message: { tabReadOnly: true } }).permissionMode).toBe('readonly');
		const lifted = assemble({ tab: { readOnlyMode: true }, message: { tabReadOnly: false } });
		expect(lifted.readOnly).toBe(false);
		expect(lifted.permissionMode).toBe('full');
		expect(lifted.launch.readOnlyMode).toBe(false);
		expect(
			assemble({ tab: { permissionMode: 'readonly' }, message: { tabReadOnly: false } }).readOnly
		).toBe(true);
		expect(assemble({ message: { readOnly: true, tabReadOnly: false } }).readOnly).toBe(true);
		expect(
			assemble({ message: { tabReadOnly: false }, context: { autoRunHoldsTree: true } }).readOnly
		).toBe(true);
	});

	it('forces the readonly permission mode when read-only, else the tab mode, else full', () => {
		expect(
			assemble({ tab: { readOnlyMode: true, permissionMode: 'standard' } }).permissionMode
		).toBe('readonly');
		expect(assemble({ tab: { permissionMode: 'standard' } }).permissionMode).toBe('standard');
		expect(assemble().permissionMode).toBe('full');
	});

	it('drops bypass flags from the base arguments and adds the provider read-only arguments', () => {
		const turn = assemble({ tab: { readOnlyMode: true } });
		expect(turn.launch.args).not.toContain('--dangerously-skip-permissions');
		expect(turn.launch.args).toEqual(expect.arrayContaining(['--permission-mode', 'plan']));
		expect(turn.launch.readOnlyMode).toBe(true);
	});

	it('keeps the full-access flag when not read-only', () => {
		expect(assemble().launch.args).toContain('--dangerously-skip-permissions');
	});
});

describe('model and effort', () => {
	it('reads the live tab, then the agent', () => {
		expect(
			assemble({ agent: { customModel: 'sonnet' }, tab: { customModel: 'opus' } }).settings.model
		).toBe('opus');
		expect(assemble({ agent: { customModel: 'sonnet' } }).settings.model).toBe('sonnet');
		expect(
			assemble({ agent: { customEffort: 'low' }, tab: { customEffort: 'max' } }).settings.effort
		).toBe('max');
	});

	it('uses what a queued message froze, even where a field in it is undefined', () => {
		const turn = assemble({
			agent: { customModel: 'sonnet', customEffort: 'low' },
			tab: { customModel: 'opus' },
			message: { turnSettings: { effort: 'high' } },
		});
		expect(turn.settings).toEqual({ provider: 'claude-code', model: undefined, effort: 'high' });
		expect(turn.launch.args).not.toContain('--model');
		expect(turn.launch.args).toEqual(expect.arrayContaining(['--effort', 'high']));
	});

	it('runs a Codex turn under the tab Cyber Access Program, then the agent one', () => {
		const agent = { toolType: 'codex', cyberAccessProgram: 'daybreak_blue' } as const;
		const program = (args: string[]) => args[args.indexOf('--cyber-access-program') + 1];
		expect(program(assemble({ agent }).launch.args)).toBe('daybreak_blue');
		expect(program(assemble({ agent, tab: { cyberAccessProgram: 'standard' } }).launch.args)).toBe(
			'standard'
		);
		// Captured as "none was set": Codex follows config.toml, whatever the agent asks for now.
		expect(
			assemble({ agent, message: { turnSettings: { cyberAccessProgram: null } } }).launch.args
		).not.toContain('--cyber-access-program');
	});

	it('runs a queued message on the live provider', () => {
		expect(assemble({ message: { turnSettings: {} } }).settings.provider).toBe('claude-code');
	});

	it('puts the model and effort into the arguments', () => {
		const turn = assemble({ agent: { customModel: 'sonnet', customEffort: 'low' } });
		expect(turn.launch.args).toEqual(
			expect.arrayContaining(['--model', 'sonnet', '--effort', 'low'])
		);
	});
});

describe('resume', () => {
	it('resumes the tab provider session', () => {
		const turn = assemble({ tab: { agentSessionId: 'sess-7' } });
		expect(turn.resumeSessionId).toBe('sess-7');
		expect(turn.launch.args).toEqual(expect.arrayContaining(['--resume', 'sess-7']));
		expect(turn.launch.isResuming).toBe(true);
	});

	it('starts a new session for a tab with none', () => {
		const turn = assemble({ tab: { agentSessionId: '' } });
		expect(turn.resumeSessionId).toBeUndefined();
		expect(turn.launch.args).not.toContain('--resume');
		expect(turn.launch.isResuming).toBe(false);
	});
});

describe('the system prompt', () => {
	it('substitutes template variables, with the tab id', () => {
		const turn = assemble({ tab: { id: 'tab-9' } });
		expect(turn.systemPrompt).toBe('SYSTEM for Test Agent (agent-1) tab tab-9');
	});

	it('goes out inline for Claude over SSH, as a flag, on every turn', () => {
		const turn = assemble({
			tab: { agentSessionId: 'sess-1' },
			agent: { sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' } },
		});
		expect(turn.systemPromptDelivery).toEqual({ via: 'flag' });
		const args = turn.launch.args;
		expect(args[args.indexOf('--append-system-prompt') + 1]).toBe(turn.systemPrompt);
	});

	it('is embedded in the first turn of a provider with no flag', () => {
		const turn = assemble({ toolType: 'codex' });
		expect(turn.systemPromptDelivery).toEqual({ via: 'embed' });
		expect(turn.prompt).toBe(embedSystemPromptInPrompt(turn.systemPrompt!, 'hello'));
	});

	it('is skipped on a resume of a provider with no flag', () => {
		const turn = assemble({ toolType: 'codex', tab: { agentSessionId: 'th-1' } });
		expect(turn.systemPromptDelivery).toEqual({ via: 'skip-on-resume' });
		expect(turn.prompt).toBe('hello');
	});

	it('is left to the caller as a file for a local Claude turn, a resume included', () => {
		const turn = assemble({ tab: { agentSessionId: 'sess-1' } });
		expect(turn.systemPromptDelivery).toEqual({ via: 'file' });
		expect(turn.launch.args).not.toContain('--append-system-prompt');
		expect(turn.launch.args).not.toContain('--append-system-prompt-file');
	});

	it('goes without when the template did not load', () => {
		const turn = assemble({ context: { prompts: { imageOnlyDefault: '' } } });
		expect(turn.systemPrompt).toBeUndefined();
		expect(turn.systemPromptDelivery).toEqual({ via: 'none' });
		expect(turn.launch.args).not.toContain('--append-system-prompt');
	});

	it('fills git branch, history path, conductor profile and the CLI path', () => {
		const turn = assemble({
			context: {
				gitBranch: 'feature/x',
				historyFilePath: '/h/agent-1.jsonl',
				conductorProfile: 'Pedram',
				maestroCliPath: '/opt/maestro-cli.js',
				prompts: {
					imageOnlyDefault: '',
					maestroSystem:
						'{{GIT_BRANCH}}|{{AGENT_HISTORY_PATH}}|{{CONDUCTOR_PROFILE}}|{{MAESTRO_CLI_PATH}}',
				},
			},
		});
		expect(turn.systemPrompt).toBe('feature/x|/h/agent-1.jsonl|Pedram|node "/opt/maestro-cli.js"');
	});

	it('appends each enabled plugin section after the Pianola instructions, substituted', () => {
		const prompts = {
			imageOnlyDefault: '',
			maestroSystem: 'BASE {{AGENT_NAME}}',
			pianolaSystem: 'MANAGER',
			pluginSections: ['HISTORY at {{COMPUTER_HISTORY_DIR}}', 'RUN {{MAESTRO_RUN_PATH}}'],
		};
		const context = {
			prompts,
			computerHistoryDir: '/data/computer-history',
			maestroRunPath: '/Apps/maestro-run',
		};
		expect(assemble({ agent: { isPianola: true }, context }).systemPrompt).toBe(
			`BASE Test Agent${SEP}MANAGER${SEP}HISTORY at /data/computer-history${SEP}RUN /Apps/maestro-run`
		);
		// Over SSH the local paths render empty: the sections were chosen by the loader.
		expect(
			assemble({ agent: { sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' } }, context })
				.systemPrompt
		).toBe(`BASE Test Agent${SEP}HISTORY at ${SEP}RUN `);
	});

	it('appends the Pianola instructions for the manager agent only', () => {
		const prompts = {
			imageOnlyDefault: '',
			maestroSystem: 'BASE',
			pianolaSystem: 'MANAGER',
		};
		expect(assemble({ agent: { isPianola: true }, context: { prompts } }).systemPrompt).toBe(
			`BASE${SEP}MANAGER`
		);
		expect(assemble({ context: { prompts } }).systemPrompt).toBe('BASE');
	});

	it('drops the git branch and history path for an SSH agent (PA5)', () => {
		const turn = assemble({
			agent: { sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' } },
			context: {
				gitBranch: 'main',
				historyFilePath: '/h/agent-1.jsonl',
				prompts: {
					imageOnlyDefault: '',
					maestroSystem: '[{{GIT_BRANCH}}][{{AGENT_HISTORY_PATH}}]',
				},
			},
		});
		expect(turn.systemPrompt).toBe('[][]');
	});

	it("names the tab's provider session, never the deprecated agent-level one (F6)", () => {
		// The desktop's prepareMaestroSystemPrompt reads the active tab's identity.
		const turn = assemble({
			agent: { agentSessionId: 'legacy' },
			tab: { agentSessionId: 'tab-sess' },
			context: { prompts: { imageOnlyDefault: '', maestroSystem: '[{{AGENT_SESSION_ID}}]' } },
		});
		expect(turn.systemPrompt).toBe('[tab-sess]');
		// A new tab with no provider session does not inherit the agent-level id.
		const fresh = assemble({
			agent: { agentSessionId: 'legacy' },
			tab: {},
			context: { prompts: { imageOnlyDefault: '', maestroSystem: '[{{AGENT_SESSION_ID}}]' } },
		});
		expect(fresh.systemPrompt).toBe('[]');
	});
});

describe('the Copilot preamble', () => {
	it('is prepended to a Copilot prompt on every turn, after the system prompt is embedded', () => {
		const turn = assemble({
			toolType: 'copilot-cli',
			context: { prompts: { imageOnlyDefault: '', maestroSystem: 'SYS', copilotPreamble: 'PRE' } },
		});
		expect(turn.prompt).toBe(`PRE\n\n${embedSystemPromptInPrompt('SYS', 'hello')}`);
	});
});

describe('arguments', () => {
	it('appends custom args after the provider options', () => {
		const turn = assemble({ agent: { customArgs: '--foo "a b"' } });
		expect(turn.launch.args).toEqual(expect.arrayContaining(['--foo', 'a b']));
		expect(turn.launch.args.indexOf('--foo')).toBeGreaterThan(turn.launch.args.indexOf('--print'));
	});

	it.each(['claude-code', 'codex'])(
		'retains %s directory flags alongside typed grants',
		(toolType) => {
			const grants = [{ path: '/extra', read: true, write: true }];
			const turn = assemble({ toolType, agent: { additionalDirectories: grants } });
			expect(turn.launch.args).toEqual(expect.arrayContaining(['--add-dir', '/extra']));
			expect(turn.launch.additionalDirectories).toEqual(grants);
			expect(turn.launch.additionalDirectories?.[0]).not.toBe(grants[0]);
		}
	);

	it('prepends a Codex working directory before the exec subcommand', () => {
		const turn = assemble({ toolType: 'codex' });
		expect(turn.launch.args.slice(0, 3)).toEqual(['-C', '/work/project', 'exec']);
	});

	it('takes the provider config options', () => {
		const turn = assemble({ context: { providerConfig: { model: 'haiku' } } });
		expect(turn.launch.args).toContain('haiku');
	});
});

describe('Grok additional-directory launch snapshots', () => {
	for (const remote of [false, true]) {
		for (const resumed of [false, true]) {
			it.each([false, true])(
				`preserves selected grants on ${remote ? 'SSH' : 'local'} ${resumed ? 'resumed' : 'fresh'} turns (readonly=%s)`,
				(readOnly) => {
					const grants = [
						{ path: '/private/read only/資料', read: true, write: false },
						{ path: '/private/write only', read: false, write: true },
						{ path: '/private/duplicate', read: true, write: true },
						{ path: '/private/duplicate', read: false, write: false },
						{ path: '/private/off', read: false, write: false },
					];
					const expectedGrants = grants.map((row) => ({ ...row }));
					const ssh = remote
						? { enabled: true, remoteId: 'selected-host', workingDirOverride: '/remote/project' }
						: undefined;
					const accountEnv = { GROK_HOME: remote ? '/remote/account-a' : '/local/account-a' };
					const agent = makeAgent({
						id: 'chosen-agent',
						toolType: 'grok',
						cwd: '/chosen/project',
						customPath: '/chosen/bin/grok',
						customEnvVars: accountEnv,
						additionalDirectories: grants,
						sessionSshRemoteConfig: ssh,
					});
					const tab = {
						id: 'chosen-tab',
						agentSessionId: resumed ? 'chosen-native-session' : undefined,
						customModel: 'selected-model',
						readOnlyMode: readOnly,
					};
					const { launch } = assemble({
						agent,
						tab,
						context: { command: '/chosen/bin/grok' },
					});
					expect(launch).toMatchObject({
						cwd: agent.cwd,
						command: agent.customPath,
						remoteCommand: agent.customPath,
						sessionCustomEnvVars: accountEnv,
						sshRemoteConfig: ssh,
						readOnlyMode: readOnly,
						isResuming: resumed,
						maestroEnvVars: {
							MAESTRO_CALLER_AGENT_ID: 'chosen-agent',
							MAESTRO_CALLER_TAB_ID: 'chosen-tab',
						},
					});
					expect(launch.args).toEqual(expect.arrayContaining(['-m', 'selected-model']));
					if (resumed) {
						expect(launch.args).toEqual(
							expect.arrayContaining(['--resume', 'chosen-native-session'])
						);
					} else expect(launch.args).not.toContain('--resume');
					expect(launch.additionalDirectories).toEqual(expectedGrants);
					expect(launch.additionalDirectories).not.toBe(grants);
					expect(launch.args).not.toContain('--add-dir');
					// The planner, not assembly, normalizes duplicates and enforces provider support.
					grants[0].path = '/changed/read';
					grants[1].write = false;
					grants.splice(2, 3);
					grants.push({ path: '/added/later', read: true, write: true });
					expect(launch.additionalDirectories).toEqual(expectedGrants);
					expect(assemble({ agent, tab }).launch.additionalDirectories).toEqual(grants);
				}
			);
		}
	}

	it.each([{ grants: undefined }, { grants: [] }])(
		'keeps absent or empty Grok grants inert ($grants)',
		({ grants }) => {
			const { launch } = assemble({ toolType: 'grok', agent: { additionalDirectories: grants } });
			expect(launch.additionalDirectories).toEqual(grants);
			expect(launch.args).not.toContain('--add-dir');
		}
	);

	it('passes an independent grant snapshot through Auto Run assembly', () => {
		const grants = [{ path: '/private/automation', read: true, write: false }];
		const result = assembleAutoRunTurn(
			makeAgent({ toolType: 'grok', additionalDirectories: grants }),
			{ prompt: 'DO THE TASK', resumeSessionId: 'grok-automation' },
			makeContext('grok')
		);
		if (!result.ok) throw new Error(result.message);
		grants[0].read = false;
		expect(result.turn.launch.additionalDirectories).toEqual([
			{ path: '/private/automation', read: true, write: false },
		]);
		expect(result.turn.launch).toMatchObject({ querySource: 'auto', isResuming: true });
		expect(result.turn.launch.args).not.toContain('--add-dir');
	});
});

describe('the launch request (PA2, PA8, PA9)', () => {
	it('launches on the desktop surface for a user turn', () => {
		const { launch } = assemble();
		expect(launch.surface).toBe('desktop');
		expect(launch.querySource).toBe('user');
		expect(launch.cwd).toBe('/work/project');
		expect(launch.command).toBe('/usr/local/bin/claude');
		expect(launch.remoteCommand).toBe('claude');
		expect(launch.prompt).toBe(assemble().prompt);
	});

	it('stamps the caller identity with the tab, and the data dir it serves', () => {
		const { launch } = assemble({ context: { userDataDir: '/data/maestro' } });
		expect(launch.maestroEnvVars).toEqual({
			MAESTRO_CALLER_AGENT_ID: 'agent-1',
			MAESTRO_CALLER_TAB_ID: 'tab-1',
			// A hosted agent's `maestro-cli ask` / `dispatch` refuses a target its host cannot reach.
			MAESTRO_HOSTED_TURN: '1',
			MAESTRO_USER_DATA: '/data/maestro',
		});
	});

	it('puts a turn another agent delegated in the consult chain it arrived with', () => {
		const chainId = '11111111-1111-4111-8111-111111111111';
		const { launch } = assemble({ message: { consultChain: { chainId, depth: 2 } } });
		expect(launch.maestroEnvVars).toMatchObject({
			MAESTRO_CONSULT_CHAIN: chainId,
			MAESTRO_CONSULT_DEPTH: '2',
		});
	});

	it('gives the Pianola manager the CLI script and its own id', () => {
		const { launch } = assemble({
			agent: { isPianola: true },
			context: { maestroCliPath: '/opt/maestro-cli.js', pianolaEnabled: true },
		});
		expect(launch.maestroEnvVars).toMatchObject({
			MAESTRO_CLI_JS: '/opt/maestro-cli.js',
			MAESTRO_AGENT_ID: 'agent-1',
		});
	});

	it('gives a dormant Pianola (flag off) none of the manager env', () => {
		const { launch } = assemble({
			agent: { isPianola: true },
			context: { maestroCliPath: '/opt/maestro-cli.js', pianolaEnabled: false },
		});
		expect(launch.maestroEnvVars).not.toHaveProperty('MAESTRO_CLI_JS');
		expect(launch.maestroEnvVars).not.toHaveProperty('MAESTRO_AGENT_ID');
	});

	it('layers environment: global settings, provider config, the agent own vars', () => {
		const { launch } = assemble({
			agent: { customEnvVars: { A: 'agent' } },
			context: {
				globalEnvVars: { G: 'global' },
				providerConfig: { customEnvVars: { P: 'provider', A: 'provider' } },
			},
		});
		expect(launch.globalShellEnvVars).toEqual({ G: 'global' });
		expect(launch.agentCustomEnvVars).toEqual({ P: 'provider', A: 'provider' });
		expect(launch.sessionCustomEnvVars).toEqual({ A: 'agent' });
	});

	it('puts the directory of the binary in front of PATH for a local turn only', () => {
		expect(assemble().launch.extraPathDirs).toEqual(['/usr/local/bin']);
		expect(
			assemble({ agent: { sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' } } }).launch
				.extraPathDirs
		).toBeUndefined();
	});

	it('carries the SSH config and the remote command: the agent custom path, else the binary name', () => {
		const ssh = { enabled: true, remoteId: 'r1' };
		expect(assemble({ agent: { sessionSshRemoteConfig: ssh } }).launch).toMatchObject({
			sshRemoteConfig: ssh,
			remoteCommand: 'claude',
		});
		expect(
			assemble({ agent: { sessionSshRemoteConfig: ssh, customPath: '/remote/bin/claude' } }).launch
				.remoteCommand
		).toBe('/remote/bin/claude');
	});

	it('reports the context window for usage: the agent override, then the provider config', () => {
		expect(assemble({ agent: { customContextWindow: 123456 } }).contextWindow).toBe(123456);
		expect(assemble({ context: { providerConfig: { contextWindow: 5000 } } }).contextWindow).toBe(
			5000
		);
		expect(
			assemble({
				agent: { customContextWindow: 123456 },
				context: { providerConfig: { contextWindow: 5000 } },
			}).contextWindow
		).toBe(123456);
	});
});

describe('assembleAutoRunTurn', () => {
	const run = (
		input: Partial<Parameters<typeof assembleAutoRunTurn>[1]> = {},
		agent: Partial<TurnAgent> = {},
		context: Partial<TurnContext> = {}
	): AssembledTurn => {
		const result = assembleAutoRunTurn(
			makeAgent(agent),
			{ prompt: 'DO THE TASK', ...input },
			makeContext('claude-code', context)
		);
		if (!result.ok) throw new Error(`expected a turn: ${result.message}`);
		return result.turn;
	};

	it('sends the engine prompt as it is: no nudge, no second new-session message', () => {
		const turn = run(
			{ prompt: 'NEW-SESSION-MSG\n\nDO THE TASK' },
			{ nudgeMessage: 'NUDGE', newSessionMessage: 'NEW-SESSION-MSG' }
		);
		expect(turn.userPrompt).toBe('NEW-SESSION-MSG\n\nDO THE TASK');
		expect(turn.prompt).toContain('DO THE TASK');
		expect(turn.prompt).not.toContain('NUDGE');
		expect(turn.prompt.match(/NEW-SESSION-MSG/g)).toHaveLength(1);
	});

	it('always writes, whatever holds the tree, and is marked as automation', () => {
		const turn = run({}, {}, { autoRunHoldsTree: true });
		expect(turn.readOnly).toBe(false);
		expect(turn.permissionMode).toBe('full');
		expect(turn.launch.readOnlyMode).toBe(false);
		expect(turn.launch.querySource).toBe('auto');
		expect(turn.entry.readOnly).toBeUndefined();
	});

	it('runs under the model and effort the engine resolved, even when that is the agent default', () => {
		const turn = run({ model: 'opus', effort: 'high' }, { customModel: 'sonnet' });
		expect(turn.settings).toMatchObject({ provider: 'claude-code', model: 'opus', effort: 'high' });
		const defaulted = run({}, { customModel: 'sonnet', customEffort: 'low' });
		// The engine already folded the agent's value in: undefined here means "the agent default".
		expect(defaulted.settings.model).toBeUndefined();
		expect(defaulted.settings.effort).toBeUndefined();
	});

	it('resumes a provider session for a synopsis or handoff turn, and starts fresh otherwise', () => {
		expect(run({ resumeSessionId: 'prov-1' }).resumeSessionId).toBe('prov-1');
		expect(run({ resumeSessionId: 'prov-1' }).launch.isResuming).toBe(true);
		expect(run().resumeSessionId).toBeUndefined();
		expect(run().launch.isResuming).toBe(false);
	});

	it('gives the agent the same system prompt and caller identity a chat turn gets, without a tab', () => {
		const turn = run();
		expect(turn.systemPrompt).toBe('SYSTEM for Test Agent (agent-1) tab ');
		expect(turn.launch.maestroEnvVars).toMatchObject({ MAESTRO_CALLER_AGENT_ID: 'agent-1' });
		expect(turn.launch.maestroEnvVars).not.toHaveProperty('MAESTRO_CALLER_TAB_ID');
	});

	it('refuses a provider that cannot run a single turn without a terminal', () => {
		const result = assembleAutoRunTurn(
			makeAgent({ toolType: 'terminal' }),
			{ prompt: 'x' },
			makeContext('terminal')
		);
		expect(result).toMatchObject({ ok: false, reason: 'no-batch-mode' });
	});
});

describe('a /btw side question (assembleSideQuestionTurn, M6)', () => {
	/**
	 * The arguments the desktop's `sideQuestion:ask` builds through `groomContext`: the provider's
	 * own, read-only, the fork, the config overrides, then every tool off.
	 */
	function desktopSideQuestionArgs(
		agent: TurnAgent,
		resumeSessionId?: string,
		model?: string
	): string[] {
		const provider = makeContext().provider;
		const built = buildAgentArgs(provider, {
			baseArgs: filterYoloArgs(provider.args ?? [], provider),
			prompt: 'q',
			cwd: agent.cwd,
			readOnlyMode: true,
			permissionMode: 'readonly',
			agentSessionId: resumeSessionId,
			ephemeralFork: true,
		});
		const resolved = applyAgentConfigOverrides(provider, built, {
			agentConfigValues: {},
			sessionCustomModel: model,
		});
		return [...resolved.args, ...(provider.noToolsArgs ?? [])];
	}

	it.each(AGENT_MODES)(
		"gives a %s agent's tab the desktop's read-only, tool-less throwaway fork",
		(mode) => {
			const agent = makeAgent({
				...(agentModeFields(mode) as Partial<TurnAgent>),
				nudgeMessage: 'be brief',
				newSessionMessage: 'rules',
			});
			const result = assembleSideQuestionTurn(
				agent,
				{ question: 'which file?', resumeSessionId: 'sess-1', model: 'opus' },
				makeContext()
			);
			if (!result.ok) throw new Error(result.message);
			const turn = result.turn;
			expect(turn.launch.args).toEqual(desktopSideQuestionArgs(agent, 'sess-1', 'opus'));
			expect(turn.prompt).toBe(buildSideQuestionPrompt('which file?'));
			expect(turn.systemPrompt).toBeUndefined();
			expect(turn.readOnly).toBe(true);
			expect(turn.resumeSessionId).toBe('sess-1');
		}
	);

	it('saves no session for a tab with none, and refuses a provider that cannot fork', () => {
		const fresh = assembleSideQuestionTurn(makeAgent(), { question: 'q' }, makeContext());
		if (!fresh.ok) throw new Error(fresh.message);
		expect(fresh.turn.launch.args).toEqual(desktopSideQuestionArgs(makeAgent()));
		expect(fresh.turn.launch.args).toContain('--no-session-persistence');
		expect(fresh.turn.launch.args).not.toContain('--fork-session');

		const codex = assembleSideQuestionTurn(
			makeAgent({ toolType: 'codex' }),
			{ question: 'q', resumeSessionId: 's' },
			makeContext('codex')
		);
		expect(codex).toMatchObject({
			ok: false,
			reason: 'no-fork',
			message: expect.stringContaining('cannot fork a session'),
		});
	});
});
