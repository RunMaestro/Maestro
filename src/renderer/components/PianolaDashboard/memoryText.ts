/** Names for memory's projects, accounts and recipients. PURE. */

import type { MemoryConfig, MemorySource } from '../../../shared/pianola/memory';
import { memoryProviderId, memoryProviderPreset } from '../../../shared/pianola/memory-providers';
import { formatRelativeTime } from '../../../shared/formatters';

export const projectName = (path: string): string =>
	path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** What a history folder holds, for one that has been searched: "omp-parser, 3 chats, last used 2h ago". */
export function historyContents(sources: readonly MemorySource[]): string {
	if (sources.length === 0) return 'No chats found here';
	const projects = new Set(sources.map((source) => source.projectPath).filter(Boolean));
	const last = Math.max(...sources.map((source) => source.modifiedAt));
	return [
		projects.size === 1 ? projectName([...projects][0]) : `${projects.size} projects`,
		`${sources.length} ${sources.length === 1 ? 'chat' : 'chats'}`,
		`last used ${formatRelativeTime(last)}`,
	].join(', ');
}

const COMPANY: Record<string, string> = {
	'claude-code': 'Anthropic',
	codex: 'OpenAI',
	antigravity: 'Google',
	'copilot-cli': 'GitHub',
	grok: 'xAI',
	anthropic: 'Anthropic',
	openai: 'OpenAI',
	google: 'Google',
	'x-ai': 'xAI',
};

/** Who receives the excerpts: the company, not only the program that carries them. */
export function excerptRecipient(config: MemoryConfig): string {
	const { label, cliProvider } = memoryProviderPreset(memoryProviderId(config));
	if (!cliProvider) return label.replace(/ Batch$/, '');
	const company = COMPANY[cliProvider] ?? COMPANY[config.model.split('/')[0]];
	return company ? `${company}, through your ${label}` : `the model provider your ${label} uses`;
}
