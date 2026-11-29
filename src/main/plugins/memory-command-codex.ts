import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import type { SessionInfo } from '../../shared/types';
import type { AgentResult } from '../../cli/services/agent-spawner';
import { execFileNoThrow } from '../utils/execFile';
import { effectiveAgentCustomEnvVars } from '../../shared/providerProfiles';
import { CODEX_MEMORY_EXEC_ARGS, parseMemoryCliOutput } from '../pianola/memory-cli';

const CODEX_VERSION = 'codex-cli 0.172.0';
const DISABLED_FEATURES = [
	'hooks',
	'plugins',
	'remote_plugin',
	'apps',
	'shell_tool',
	'unified_exec',
	'shell_snapshot',
	'multi_agent',
	'multi_agent_v2',
	'view_image',
	'image_generation',
	'memories',
	'skill_mcp_dependency_install',
	'tool_suggest',
];

type DraftGenerator = { apiKey: string; model: string; effort: string };

/** Draft launch admits only the local key-authenticated OpenAI CLI environment. */
export function memoryDraftGenerator(
	agent: SessionInfo | undefined,
	config?: Record<string, unknown>
): DraftGenerator | undefined {
	if (
		process.platform !== 'linux' ||
		agent?.toolType !== 'codex' ||
		agent.sessionSshRemoteConfig?.enabled ||
		('sshRemoteId' in agent && agent.sshRemoteId) ||
		agent.liftedTo ||
		agent.leftOnHost ||
		('runOn' in agent && agent.runOn) ||
		config?.runOn ||
		agent.customPath ||
		config?.customPath
	)
		return undefined;
	const providerEnv = config?.customEnvVars as Record<string, string> | undefined;
	const env = effectiveAgentCustomEnvVars(agent.customEnvVars, providerEnv);
	const apiKey = env.CODEX_API_KEY ?? env.OPENAI_API_KEY;
	if (typeof apiKey !== 'string' || !/^\S{1,4096}$/.test(apiKey)) return undefined;
	const model = agent.customModel ?? config?.model ?? '';
	const effort = agent.customEffort ?? config?.reasoningEffort ?? '';
	if (
		typeof model !== 'string' ||
		!/^(?:[a-zA-Z0-9][a-zA-Z0-9.:_-]{0,127})?$/.test(model) ||
		typeof effort !== 'string' ||
		!/^(?:none|minimal|low|medium|high|xhigh|max|ultra)?$/.test(effort)
	)
		return undefined;
	return { apiKey, model, effort };
}

/** Run the versioned CLI adapter directly. Selected text is delivered only over stdin. */
export async function runMemoryDraftCodex(
	executable: string,
	config: DraftGenerator,
	prompt: string,
	deadlineAt: number,
	signal: AbortSignal | undefined,
	authorize: () => Promise<boolean>
): Promise<AgentResult> {
	const failed = { success: false, sessionId: null, error: 'MemoryCommandRuntimeUnavailable' };
	if (process.platform !== 'linux' || !path.isAbsolute(executable)) return failed;
	let workspace: string | undefined;
	try {
		// The pinned CLI's Linux system config/requirements live beneath this root.
		// Unknown deployment policy fails closed, even if the directory looks empty.
		try {
			await lstat('/etc/codex');
			return failed;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return failed;
		}
		const command = await realpath(executable);
		workspace = await mkdtemp(path.join(await realpath('/tmp'), 'maestro-command-draft-'));
		const home = path.join(workspace, 'home');
		const cwd = path.join(workspace, 'work');
		const temporary = path.join(workspace, 'temp');
		await Promise.all([mkdir(home), mkdir(cwd), mkdir(temporary)]);
		const baseEnv = {
			PATH: '/usr/bin:/bin',
			HOME: home,
			CODEX_HOME: home,
			TMPDIR: temporary,
			XDG_CONFIG_HOME: home,
		};
		const version = await execFileNoThrow(command, ['--version'], cwd, {
			env: baseEnv,
			signal,
			timeout: Math.min(5000, Math.max(1, deadlineAt - Date.now())),
		});
		if (
			version.exitCode !== 0 ||
			version.stdout.trim() !== CODEX_VERSION ||
			signal?.aborted ||
			deadlineAt <= Date.now() ||
			!(await authorize()) ||
			signal?.aborted ||
			deadlineAt <= Date.now()
		)
			return failed;
		const args = [
			...CODEX_MEMORY_EXEC_ARGS,
			'--ignore-user-config',
			...DISABLED_FEATURES.flatMap((name) => ['--disable', name]),
			'--enable',
			'skip_host_skill_discovery',
			'-c',
			'model_provider="openai"',
			'-c',
			'approval_policy="never"',
			'-c',
			'cli_auth_credentials_store="file"',
			'-c',
			'forced_login_method="api"',
			'-c',
			'web_search="disabled"',
			'-c',
			'history.persistence="none"',
			'-c',
			'analytics.enabled=false',
			'-c',
			'otel.log_user_prompt=false',
			'-c',
			'project_doc_max_bytes=0',
			'-c',
			'project_root_markers=[]',
			...(config.model ? ['-m', config.model] : []),
			...(config.effort ? ['-c', `model_reasoning_effort=${JSON.stringify(config.effort)}`] : []),
			'--',
			'-',
		];
		const result = await execFileNoThrow(command, args, cwd, {
			input: prompt,
			env: { ...baseEnv, CODEX_API_KEY: config.apiKey },
			signal,
			timeout: Math.max(1, deadlineAt - Date.now()),
		});
		if (result.exitCode !== 0 || signal?.aborted || result.stdout.length > 512 * 1024)
			return failed;
		// Only passive text, reasoning and plan updates are expected from this invocation.
		for (const line of result.stdout.split(/\r?\n/)) {
			if (!line.trim()) continue;
			const event = JSON.parse(line);
			if (
				typeof event.type === 'string' &&
				event.type.startsWith('item.') &&
				!['agent_message', 'reasoning', 'todo_list'].includes(event.item?.type)
			)
				return failed;
		}
		const parsed = parseMemoryCliOutput('codex', result.stdout, {
			system: '',
			user: '',
			tokens: 0,
			output: 0,
			schema: {},
		});
		return { success: true, response: parsed.content };
	} catch {
		return failed;
	} finally {
		if (workspace) await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
	}
}
