import { queryCodexAppServer, type CodexQueryRemote } from './codex-app-server-query';

export type CodexSkillsRemote = CodexQueryRemote;

/** Skills reported by Codex itself, including enabled plugins and system skills.
 * This only reads metadata: no thread or model turn is started.
 *
 * Codex runs where the agent runs: on this machine, or, with `remote`, on the
 * SSH remote in the agent's folder there (`command` is then the binary on the
 * remote, and `env` is this machine's env for the ssh client).
 */
export async function discoverCodexSkills(
	command: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	remote?: CodexSkillsRemote
): Promise<Array<{ name: string; description?: string; prompt: string }>> {
	const options = { command, cwd, env, remote, label: 'codex-skill-discovery' };
	return queryCodexAppServer(options, async (rpc) => {
		const result = await rpc.request<{
			data: Array<{
				cwd: string;
				skills: Array<{
					name: string;
					description?: string;
					path: string;
					enabled: boolean;
					interface?: { shortDescription?: string } | null;
				}>;
			}>;
		}>('skills/list', { cwds: [cwd], forceReload: true }, { timeoutMs: 5000 });
		const commands = new Map<string, { name: string; description?: string; prompt: string }>();
		for (const entry of result.data) {
			if (entry.cwd !== cwd) continue;
			for (const skill of entry.skills) {
				if (!skill.enabled || !skill.name || !skill.path || commands.has(skill.name)) continue;
				commands.set(skill.name, {
					name: skill.name,
					description: skill.interface?.shortDescription || skill.description,
					// Preserve native skill loading and the location of relative resources.
					prompt: `$${skill.name}\n\nUse the skill at ${JSON.stringify(skill.path)}.`,
				});
			}
		}
		return [...commands.values()];
	});
}
