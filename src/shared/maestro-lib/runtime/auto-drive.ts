/**
 * Auto Drive on a headless host: a turn that ends here is answered here, with no desktop connected.
 *
 * Off by default (`hostAutoDriveEnabled` in the host's own settings, `maestro-cli host auto-drive`),
 * because each answer starts another turn that nobody may be watching. An agent still needs Auto
 * Drive of its own: this only says who acts on it. While it is on, the host marks the agents it
 * answers for (`AgentRecord.hostAutoDrives`), and a desktop connected to it leaves their turns alone.
 *
 * The loop, its limits, and the held question are the library's (`auto-drive/drive.ts`). A turn that
 * could not be answered is written to the host's log: there is no screen to say it on.
 */

import * as path from 'path';

import { activeAutoDrive, boundAutoDriveTurn, countConsecutiveAutoDrives } from '../../autoDrive';
import { getClaudeTokenSourceFields, type ClaudeTokenSourceFields } from '../../claudeTokenMode';
import type { HelperTurnLaunch } from '../../helperTurnLaunch';
import type { AgentRepository } from '../agents/repository';
import { createAutoDriver, type DrivableTurn } from '../auto-drive/drive';
import { evaluateAutoDrive } from '../auto-drive/evaluate';
import { AUTO_DRIVE_FILTERS_FILE, createAutoDriveFilters } from '../auto-drive/filters';
import type { EventBus } from '../client/event-bus';
import type { MaestroEvent, TurnsApi } from '../client/types';
import type { HelperModels } from '../helpers/models';
import { logger } from '../host';
import type { MaestroPaths } from '../paths/resolve';
import { readSettingsStore } from '../store/read-stores';
import type { AgentRecord } from '../store/records';
import { transcriptOf } from '../store/transcript';
import { isAnswerEntry, readFinishedTurn } from '../turns/finished-turn';
import { toTurnAgent } from '../turns/records';
import { projectTurnRecords } from './turns';

const LOG_CONTEXT = '[HostAutoDrive]';

/** The host's own switch. A desktop does not read it: its agents answer by their own setting. */
export const HOST_AUTO_DRIVE_SETTING_KEY = 'hostAutoDriveEnabled';

/** Whether the settings in `settingsFile` turn it on. Anything but a stored `true` is off. */
export function readHostAutoDrive(settingsFile: string): boolean {
	const read = readSettingsStore(settingsFile);
	return read.status === 'ok' && read.data[HOST_AUTO_DRIVE_SETTING_KEY] === true;
}

interface HostTurn extends DrivableTurn {
	launch: HelperTurnLaunch;
	readOnly: boolean;
}

export interface RuntimeAutoDriveOptions {
	paths: MaestroPaths;
	repository: Pick<AgentRepository, 'getAgent' | 'getTab' | 'listAgents'>;
	bus: EventBus;
	models: HelperModels;
	turns: Pick<TurnsApi, 'send'>;
	/** Something runs or waits on the tab, so its last turn is not where it rests. */
	isTabBusy(agentId: string, tabId: string): boolean;
}

export interface RuntimeAutoDrive {
	/** Whether this host answers the turns of agents that have Auto Drive on. */
	enabled(): boolean;
	dispose(): void;
}

export function createRuntimeAutoDrive(options: RuntimeAutoDriveOptions): RuntimeAutoDrive {
	const { paths, repository, bus, models } = options;
	const filters = createAutoDriveFilters(() =>
		path.join(paths.userDataDir, AUTO_DRIVE_FILTERS_FILE)
	);
	let on = readHostAutoDrive(paths.settingsFile);
	let disposed = false;

	function launchOf(record: AgentRecord, model: string | undefined): HelperTurnLaunch | undefined {
		const agent = toTurnAgent(record);
		if (!agent) return undefined;
		return {
			agentType: agent.toolType,
			cwd: agent.cwd,
			sessionSshRemoteConfig:
				agent.sessionSshRemoteConfig as HelperTurnLaunch['sessionSshRemoteConfig'],
			customPath: agent.customPath,
			customArgs: agent.customArgs,
			customEnvVars: agent.customEnvVars,
			customModel: model ?? agent.customModel,
			claudeTokenSource: getClaudeTokenSourceFields(record as ClaudeTokenSourceFields),
		};
	}

	const driver = createAutoDriver<HostTurn>({
		read(agentId, tabId) {
			if (!on || disposed) return null;
			const record = repository.getAgent(agentId);
			const tab = repository.getTab(agentId, tabId);
			const settings = activeAutoDrive(record?.autoDrive);
			if (!record || !tab || !settings || options.isTabBusy(agentId, tabId)) return null;

			const logs = transcriptOf(tab);
			const finished = readFinishedTurn({ ...tab, logs });
			const projected = projectTurnRecords(record, tab);
			const launch = launchOf(projected.agent, projected.tab?.customModel);
			if (!finished || !launch) return null;
			const { request, reply } = finished;
			return {
				agentId,
				tabId,
				settings,
				requestId: request.id,
				turn: { request: request.text, reply: reply.text.trim() },
				said: logs
					.slice(logs.indexOf(request) + 1)
					.filter(isAnswerEntry)
					.map((entry) => entry.text),
				sentInARow: countConsecutiveAutoDrives(logs),
				launch,
				// The turn was read-only, so its answer is: it must not grant more.
				readOnly: request.readOnly === true,
			};
		},

		decide: ({ agentId, settings, turn, launch }) =>
			evaluateAutoDrive(
				{ agentId, settings, turn: boundAutoDriveTurn(turn), launch },
				{ filters, models }
			),

		async send({ agentId, tabId, readOnly }, { message }) {
			const sent = await options.turns.send(agentId, tabId, {
				text: message,
				overrides: { autoDrive: true, ...(readOnly ? { readOnly: true } : {}) },
			});
			if (!sent.ok) {
				logger.warn(`The answer was not sent: ${sent.error.message}`, LOG_CONTEXT, {
					agentId,
					tabId,
				});
			}
			return sent.ok;
		},

		// A headless host arms no dispatch callbacks, so nobody waits on the tab.
		release: () => undefined,
		notify: ({ agentId, tabId }, title, message) =>
			logger.warn(`${title}: ${message}`, LOG_CONTEXT, { agentId, tabId }),
		count: ({ agentId, tabId }, outcome) =>
			logger.info(`Turn ${outcome}`, LOG_CONTEXT, { agentId, tabId }),
		log: logger,
	});

	/** Clients read `hostAutoDrives` off the record, so each agent it is about goes out again. */
	function follow(): void {
		const next = readHostAutoDrive(paths.settingsFile);
		if (next === on) return;
		on = next;
		logger.info(`Auto Drive on this host is ${on ? 'on' : 'off'}`, LOG_CONTEXT);
		for (const agent of repository.listAgents()) {
			if (activeAutoDrive(agent.autoDrive)) bus.emit({ type: 'agent.updated', agent });
		}
	}

	function onEvent(event: MaestroEvent): void {
		if (event.type === 'settings.changed') {
			if (event.keys.includes(HOST_AUTO_DRIVE_SETTING_KEY)) follow();
			return;
		}
		if (event.type !== 'turn' || event.event.kind !== 'outcome' || !on) return;
		const { outcome } = event.event;
		if (outcome !== 'completed' && outcome !== 'completed-with-warning') return;
		const { agentId, tabId } = event;
		// The queue lets go of the tab a few microtasks after a turn's last event.
		setImmediate(() => void driver.turnFinished(agentId, tabId));
	}
	const unsubscribe = bus.subscribe(onEvent, { types: ['settings.changed', 'turn'] });

	return {
		enabled: () => on && !disposed,
		dispose() {
			disposed = true;
			unsubscribe();
		},
	};
}
