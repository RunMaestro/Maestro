/**
 * What the Pianola page does with a click, from a shell and from Pianola's chat.
 *
 * Every verb goes through the running app. It derives the briefing, names what a
 * change is about, and asks the owner in a dialog when a change would let Pianola
 * see or do more.
 */

import {
	formatPianolaBriefing,
	type PianolaBriefingReport,
} from '../../shared/pianola/pianola-briefing';
import type { PianolaSupervisorSnapshot } from '../../main/ipc/handlers/pianola';
import { MEMORY_CLI_PROVIDER_IDS } from '../../shared/pianola/memory';
import {
	hasInvalidLocalEndpoint,
	isMemoryCliProvider,
	type PianolaReaderSetting,
	type PianolaReaderState,
} from '../../shared/pianola/reader-setting';
import { everythingSelection } from '../../shared/pianola/pianola-everything';
import {
	STARTER_INSTRUCTIONS,
	type PianolaInstructions,
} from '../../shared/pianola/turn/instructions';
import { withMaestroClient } from '../services/maestro-client';
import { exitIfMaestroNotRunning, failBare as fail } from '../services/session-command';
import { readGroups, readLiveSessions } from '../services/storage';
import type { CliJsonOption } from '../types';
import { ensurePianolaEnabled } from './pianola';

/** Longer than the minute the owner has to answer the dialog. */
const OWNER_WAIT_MS = 70_000;

async function invoke<T>(options: CliJsonOption, channel: string, ...args: unknown[]): Promise<T> {
	try {
		const response = await withMaestroClient((client) =>
			client.sendCommand<{ ok: boolean; error?: string; result: T }>(
				{ type: 'bridge.invoke', channel, args },
				'bridge.response',
				OWNER_WAIT_MS
			)
		);
		if (response.ok) return response.result;
		return fail(response.error ?? 'Maestro refused this', options.json);
	} catch (error) {
		exitIfMaestroNotRunning(error, options);
		throw error;
	}
}

const report = (options: CliJsonOption, text: string, fields: Record<string, unknown>): void =>
	console.log(options.json ? JSON.stringify({ success: true, ...fields }) : text);

export async function pianolaBriefing(options: CliJsonOption): Promise<void> {
	ensurePianolaEnabled(options.json);
	const briefing = await invoke<PianolaBriefingReport>(options, 'pianola:get-briefing');
	console.log(options.json ? JSON.stringify(briefing) : formatPianolaBriefing(briefing));
}

interface SubjectOptions extends CliJsonOption {
	agent?: string;
	group?: string;
}

/** The agent or group an option names, by id or by its exact name. */
function subjectOf(
	options: SubjectOptions
): { subject: { agentId: string } | { groupId: string }; name: string } | null {
	if (options.agent && options.group) fail('Name an agent or a group, not both', options.json);
	const wanted = options.agent ?? options.group;
	if (!wanted) return null;
	const all: { id: string; name: string }[] = options.agent ? readLiveSessions() : readGroups();
	const lower = wanted.trim().toLowerCase();
	const found = all.filter((entry) => entry.id === wanted || entry.name.toLowerCase() === lower);
	const kind = options.agent ? 'agent' : 'group';
	if (found.length === 0) return fail(`No ${kind} is called "${wanted}"`, options.json);
	if (found.length > 1)
		return fail(`More than one ${kind} is called "${wanted}". Use its id`, options.json);
	const [{ id, name }] = found;
	return { subject: options.agent ? { agentId: id } : { groupId: id }, name };
}

/** Let Pianola keep the watched agents going, or only watch. The owner approves the first in the app. */
export async function pianolaDrive(mode: string, options: CliJsonOption): Promise<void> {
	ensurePianolaEnabled(options.json);
	if (mode !== 'on' && mode !== 'off') fail('Say on or off', options.json);
	await invoke<PianolaSupervisorSnapshot>(options, 'pianola:set-drive', mode === 'on');
	report(options, mode === 'on' ? 'Pianola keeps them going.' : 'Pianola only watches now.', {
		drive: mode === 'on',
	});
}

/** Show the instructions, or replace them with a text the owner approves in the app. */
export async function pianolaInstructions(
	text: string | undefined,
	options: SubjectOptions
): Promise<void> {
	ensurePianolaEnabled(options.json);
	const named = subjectOf(options);
	const saved =
		text === undefined
			? await invoke<PianolaInstructions>(options, 'pianola:get-instructions')
			: await invoke<PianolaInstructions>(
					options,
					'pianola:set-instructions',
					named?.subject ?? 'everything',
					text
				);
	const { subject } = named ?? { subject: null };
	const shown = !subject
		? (saved.everywhere ?? STARTER_INSTRUCTIONS)
		: 'agentId' in subject
			? (saved.agents[subject.agentId] ?? '')
			: (saved.groups[subject.groupId] ?? '');
	report(options, shown || 'None of its own. The general instructions apply.', {
		instructions: shown,
	});
}

export async function pianolaLeaveOut(options: SubjectOptions, out: boolean): Promise<void> {
	ensurePianolaEnabled(options.json);
	const named = subjectOf(options);
	if (!named) return fail('Name it with --agent or --group', options.json);
	await invoke<PianolaSupervisorSnapshot>(options, 'pianola:leave-out', named.subject, out);
	report(options, out ? `${named.name} is left out.` : `${named.name} is watched again.`, {
		...named,
		leftOut: out,
	});
}

/** The page's one button: all of Maestro, now and later. The owner approves it in the app. */
export async function pianolaWatchAll(
	options: SubjectOptions & { onlyWatch?: boolean }
): Promise<void> {
	ensurePianolaEnabled(options.json);
	const manager = readLiveSessions().find((session) => session.isPianola);
	if (!manager) return fail('Open Pianola in Maestro once, then try again', options.json);
	const one = subjectOf(options);
	if (one) {
		// The switch in an agent's settings, by the same call.
		if (options.onlyWatch) return fail('--only-watch is about all of Maestro', options.json);
		await invoke<PianolaSupervisorSnapshot>(options, 'pianola:keep-agent', one.subject);
		return report(options, `Pianola keeps ${one.name} moving.`, { ...one });
	}
	const { migration } = await invoke<PianolaSupervisorSnapshot>(
		options,
		'pianola:supervisor-add',
		{
			kind: 'watch-scope',
			enabled: true,
			managerAgentId: manager.id,
			...(options.onlyWatch ? { onlyWatch: true } : { drive: true }),
			selection: everythingSelection(),
		},
		{ requestOwnerApproval: true }
	);
	if (!migration || ['NeedsConfiguration', 'Denied', 'Unknown'].includes(migration.status))
		return fail(migration?.reason ?? 'Not changed', options.json);
	report(
		options,
		options.onlyWatch ? 'Pianola watches all of Maestro.' : 'Pianola keeps all of Maestro moving.',
		{ scopeId: migration.scopeId }
	);
}

/** Show which model currently reads finished turns for Pianola. */
export async function pianolaReader(options: CliJsonOption): Promise<void> {
	ensurePianolaEnabled(options.json);
	const reader = await invoke<PianolaReaderState>(options, 'pianola:get-reader');
	const lines = [
		`Reader: ${reader.name ?? 'none'}`,
		`Mode: ${reader.setting.mode}`,
		...(reader.setting.mode === 'custom'
			? [
					`Provider: ${reader.setting.provider}`,
					...(reader.setting.model ? [`Model: ${reader.setting.model}`] : []),
				]
			: []),
		...(reader.setting.mode === 'local'
			? [
					`Model: ${reader.setting.model}`,
					...(reader.setting.endpoint ? [`Endpoint: ${reader.setting.endpoint}`] : []),
				]
			: []),
		...(reader.problem ? [`Problem: ${reader.problem}`] : []),
	];
	report(options, lines.join('\n'), { reader });
}

interface SetReaderOptions extends CliJsonOption {
	provider?: string;
	model?: string;
	endpoint?: string;
}

/** Choose which model reads finished turns for Pianola. The owner approves it in the app. */
export async function pianolaSetReader(mode: string, options: SetReaderOptions): Promise<void> {
	ensurePianolaEnabled(options.json);
	let setting: PianolaReaderSetting;
	if (mode === 'strong' || mode === 'small') {
		setting = { mode };
	} else if (mode === 'custom') {
		if (!options.provider || !isMemoryCliProvider(options.provider)) {
			return fail(
				`Pass --provider with one of: ${MEMORY_CLI_PROVIDER_IDS.join(', ')}`,
				options.json
			);
		}
		setting = {
			mode: 'custom',
			provider: options.provider,
			model: options.model?.trim() ?? '',
		};
	} else if (mode === 'local') {
		if (!options.model?.trim()) {
			return fail('Pass --model with the local model name', options.json);
		}
		if (hasInvalidLocalEndpoint(options.endpoint)) {
			return fail(
				'Pass a loopback http:// or https:// URL for --endpoint (127.0.0.1, localhost, or [::1])',
				options.json
			);
		}
		setting = {
			mode: 'local',
			model: options.model.trim(),
			...(options.endpoint?.trim() ? { endpoint: options.endpoint.trim() } : {}),
		};
	} else {
		return fail('Say strong, small, custom, or local', options.json);
	}
	const snap = await invoke<PianolaSupervisorSnapshot>(options, 'pianola:set-reader', setting);
	report(options, `Pianola turn reader set to ${snap.reader.name ?? mode}.`, {
		reader: snap.reader,
	});
}
