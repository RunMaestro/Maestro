/** Ordinary global slash commands; memory provenance never becomes persisted command state. */
export interface CustomAICommand {
	id: string;
	command: string;
	description: string;
	prompt: string;
	isBuiltIn?: boolean;
}

/** A command editor action applies to one ID in the host's current list. */
export type CustomAICommandMutation =
	| { action: 'create' | 'edit'; command: Omit<CustomAICommand, 'isBuiltIn'> }
	| { action: 'delete'; id: string };

const RETIRED_SYNOPSIS_COMMAND = '/synopsis';

function normalizeCommandName(name: string): string {
	return name.startsWith('/') ? name : `/${name}`;
}

/** The first token the desktop composer resolves as a prompt command. */
export function composerPromptCommandName(text: string): string {
	return text.trim().split(/\s/, 1)[0];
}

/** Drafts must survive the invocation and settings-load rules on all agents. */
export function draftCommandNameDiagnostic(name: string) {
	const command = normalizeCommandName(name);
	if (command === '/' || composerPromptCommandName(command) !== command)
		return 'MemoryCommandInvalidName' as const;
	if (
		command === RETIRED_SYNOPSIS_COMMAND ||
		AGENT_IDS.some((agent) => parseMaestroBuiltinCommand(command, agent))
	)
		return 'MemoryCommandReservedName' as const;
	return undefined;
}

/** The global create form and host draft save share spelling and name collision rules. */
export function createCustomAICommand(
	fields: Pick<CustomAICommand, 'command' | 'description' | 'prompt'>,
	commands: readonly CustomAICommand[],
	preferredId?: string
): CustomAICommand | undefined {
	const command = normalizeCommandName(fields.command);
	if (commands.some((entry) => entry.command === command)) return undefined;
	const slug = command
		.slice(1)
		.toLowerCase()
		.replace(/[^a-z0-9]/g, '-');
	let id = preferredId ?? `custom-${slug}-${Date.now()}`;
	if (preferredId) {
		for (let suffix = 2; commands.some((entry) => entry.id === id); suffix++)
			id = `${preferredId}-${suffix}`;
	}
	return {
		id,
		command,
		description: fields.description,
		prompt: fields.prompt,
		isBuiltIn: false,
	};
}

/** Apply the same defaults and legacy cleanup at desktop and host save boundaries. */
export function mergeCustomAICommands(
	saved: unknown,
	commitPrompt: string,
	onMalformed?: () => void
): CustomAICommand[] {
	const commands = new Map<string, CustomAICommand>([
		[
			'commit',
			{
				id: 'commit',
				command: '/commit',
				description: 'Commit outstanding changes and push up',
				prompt: commitPrompt,
				isBuiltIn: true,
			},
		],
	]);
	if (Array.isArray(saved))
		for (const value of saved) {
			if (
				!value ||
				typeof value !== 'object' ||
				typeof value.id !== 'string' ||
				!value.id ||
				typeof value.command !== 'string' ||
				typeof value.prompt !== 'string'
			) {
				onMalformed?.();
				continue;
			}
			if (value.command === RETIRED_SYNOPSIS_COMMAND || value.id === 'synopsis') continue;
			const command = {
				...value,
				description: typeof value.description === 'string' ? value.description : '',
			};
			const existing = commands.get(command.id);
			commands.set(command.id, existing ? { ...command, isBuiltIn: existing.isBuiltIn } : command);
		}
	return Array.from(commands.values());
}
import { AGENT_IDS } from './agentIds';
import { parseMaestroBuiltinCommand } from './maestroBuiltinCommands';
