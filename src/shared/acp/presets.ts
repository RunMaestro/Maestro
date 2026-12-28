/**
 * Known ACP agents, as data: the command that starts each one and where its own
 * documentation says so. A preset fills in an `acp` agent's settings and supplies
 * its label and its install and login hints. Nothing here runs, downloads or
 * installs anything.
 *
 * Add a preset only when the vendor's current documentation states the exact
 * command, and set `docsUrl` to the page that states it.
 */

import type { AgentId } from '../agentIds';
import { getAgentDisplayName } from '../agentMetadata';

export interface AcpPreset {
	/** Stored on the agent as `acpPresetId`. Never rename or reuse one. */
	id: string;
	label: string;
	/** The executable, found on PATH unless the agent sets its own path. */
	command: string;
	args: readonly string[];
	installHint: string;
	loginHint: string;
	/** The vendor page that states `command` and `args`. */
	docsUrl: string;
	/**
	 * The session mode the vendor documents as read-only. Read-Only is offered only
	 * when the running agent advertises this mode too: ACP v1 has no enforceable
	 * read-only setting.
	 */
	readOnlyModeId?: string;
	/** The Maestro provider built for the same agent, which does more than ACP can. */
	maestroProvider?: AgentId;
}

/** In picker order: alphabetical by label. Checked against each `docsUrl` on 2026-12-27. */
const PRESETS = [
	{
		id: 'claude-agent-acp',
		label: 'Claude Agent (ACP adapter)',
		command: 'claude-agent-acp',
		args: [],
		installHint:
			'Download the adapter from https://github.com/agentclientprotocol/claude-agent-acp/releases and put it on your PATH.',
		loginHint: 'Run `claude` in a terminal and enter `/login`.',
		docsUrl: 'https://github.com/agentclientprotocol/claude-agent-acp#readme',
		maestroProvider: 'claude-code',
	},
	{
		id: 'codex-acp',
		label: 'Codex (ACP adapter)',
		command: 'codex-acp',
		args: [],
		installHint: 'Run `npm install -g @agentclientprotocol/codex-acp`.',
		loginHint: 'Run `codex login` in a terminal, or set `CODEX_API_KEY` for this agent.',
		docsUrl: 'https://github.com/agentclientprotocol/codex-acp#readme',
		readOnlyModeId: 'read-only',
		maestroProvider: 'codex',
	},
	{
		id: 'gemini-cli',
		label: 'Gemini CLI',
		command: 'gemini',
		args: ['--acp'],
		installHint: 'Run `npm install -g @google/gemini-cli`.',
		loginHint: 'Run `gemini` in a terminal and sign in.',
		docsUrl: 'https://geminicli.com/docs/cli/acp-mode/',
	},
	{
		id: 'github-copilot',
		label: 'GitHub Copilot',
		command: 'copilot',
		args: ['--acp'],
		installHint: 'Run `npm install -g @github/copilot`.',
		loginHint: 'Run `copilot` in a terminal and enter `/login`.',
		docsUrl: 'https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server',
		maestroProvider: 'copilot-cli',
	},
	{
		id: 'goose',
		label: 'Goose',
		command: 'goose',
		args: ['acp'],
		installHint: 'Follow https://goose-docs.ai/docs/getting-started/installation/.',
		loginHint: 'Run `goose configure` in a terminal and choose a model provider.',
		docsUrl: 'https://goose-docs.ai/docs/guides/goose-cli-commands/',
	},
	{
		id: 'kimi-code',
		label: 'Kimi Code',
		command: 'kimi',
		args: ['acp'],
		installHint: 'Run `npm install -g @moonshot-ai/kimi-code`.',
		loginHint: 'Run `kimi` in a terminal and enter `/login`.',
		docsUrl: 'https://moonshotai.github.io/kimi-code/en/reference/kimi-acp.html',
	},
	{
		id: 'kiro',
		label: 'Kiro CLI',
		command: 'kiro-cli',
		args: ['acp'],
		installHint: 'Follow https://kiro.dev/docs/getting-started/installation/.',
		loginHint: 'Run `kiro-cli login` in a terminal.',
		docsUrl: 'https://kiro.dev/docs/cli/acp/',
	},
	{
		id: 'opencode',
		label: 'OpenCode',
		command: 'opencode',
		args: ['acp'],
		// OpenCode 2, which `docsUrl` describes. `agentInstall.ts` still names `opencode-ai`, the 1.x package.
		installHint: 'Run `npm install -g @opencode/cli`.',
		loginHint: 'Run `opencode auth login` in a terminal.',
		docsUrl: 'https://opencode.ai/docs/cli/acp/',
		maestroProvider: 'opencode',
	},
] as const satisfies readonly AcpPreset[];

export type AcpPresetId = (typeof PRESETS)[number]['id'];

export const ACP_PRESETS: readonly (AcpPreset & { id: AcpPresetId })[] = PRESETS;

/** The preset with this id, or undefined for none, an unknown id, or one a newer Maestro stored. */
export function getAcpPreset(id: unknown): AcpPreset | undefined {
	return ACP_PRESETS.find((preset) => preset.id === id);
}

export function isAcpPresetId(value: unknown): value is AcpPresetId {
	return getAcpPreset(value) !== undefined;
}

/**
 * The provider whose login command and credential rules fit this agent. An `acp` agent
 * set up from a preset can run a program Maestro already knows how to sign in to. Any
 * other agent answers with its own provider id.
 */
export function agentLoginProvider(agent: { toolType: string; acpPresetId?: unknown }): string {
	if (agent.toolType !== 'acp') return agent.toolType;
	return getAcpPreset(agent.acpPresetId)?.maestroProvider ?? agent.toolType;
}

/** What a picker says under a preset's name: the command, and the better choice when there is one. */
export function acpPresetDescription(preset: AcpPreset): string {
	const runs = `Runs \`${[preset.command, ...preset.args].join(' ')}\`.`;
	if (!preset.maestroProvider) return runs;
	const provider = getAgentDisplayName(preset.maestroProvider);
	return `${runs} Maestro has its own ${provider} provider, which supports more. Use that one unless you need ACP.`;
}

/**
 * The settings a preset fills in. A preset id carries no command, so choosing one must
 * write these too. Both stay the user's to edit afterwards.
 */
export function acpPresetLaunchFields(preset: AcpPreset): {
	customPath: string;
	customArgs: string;
} {
	return { customPath: preset.command, customArgs: preset.args.join(' ') };
}

/** The preset an agent of this provider may store: a known id on an `acp` agent, else undefined. */
export function acpPresetIdFor(toolType: string, value: unknown): AcpPresetId | undefined {
	return toolType === 'acp' && isAcpPresetId(value) ? value : undefined;
}

/** Why this value may not be written as an agent's `acpPresetId`, or null when it may. Null clears it. */
export function acpPresetProblem(value: unknown, toolType: string): string | null {
	if (value === undefined || value === null) return null;
	if (toolType !== 'acp') return 'An ACP preset only applies to ACP agents';
	if (isAcpPresetId(value)) return null;
	return `Unknown ACP preset '${String(value)}'. Known presets: ${ACP_PRESETS.map((preset) => preset.id).join(', ')}`;
}
