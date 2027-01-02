/**
 * The model and the effort level of one live ACP session.
 *
 * A tab can hold a model that its agent stopped offering, and an agent can refuse any
 * change. The turn then still runs, on what the session has, and says so once. It never
 * switches silently.
 *
 * Maestro undoes only its own changes. A model the user chose inside the agent, for example
 * with one of its slash commands, stays until the tab names another.
 */

import type { ClientConnection } from '@agentclientprotocol/sdk';
import { getAcpPreset } from '../../../acp/presets';
import { antigravitySdkSelection } from '../../../antigravityModels';
import type { OmpLiveConfigOption } from '../../../ompWorkbench';
import { asRecord } from '../../../typeGuards';
import {
	ACP_LATE_MODELS_MS,
	isAcpRefusal,
	setAcpConfigOption,
	setAcpModel,
	type AcpSdk,
} from './client';
import { plainText, rpcErrorText } from './failure';
import type { AcpSessionRecord } from './session-record';
import {
	findAcpEffortOption,
	findAcpModelOption,
	parseAcpConfigOptions,
	parseAcpSessionBootstrap,
} from './session-config';

type Setting = 'model' | 'effort';

/** One setting as the session offers it. */
interface Offer {
	/** The config option that holds it. Without one, the agent uses the older model request. */
	configId?: string;
	values: readonly string[];
	current?: string;
}

const NOTHING: Offer = { values: [] };

export class AcpSessionSelection {
	private options: OmpLiveConfigOption[] = [];
	/** The model list of agents that do not use config options for it. */
	private modelList: Offer = NOTHING;
	/** What Maestro set, and what it replaced. */
	private changed: Partial<Record<Setting, { value: string; before: string }>> = {};
	private readonly told = new Set<string>();
	private openedAt = 0;
	private onReport?: () => void;

	/** Read the answer that opened the session. */
	open(response: unknown): void {
		this.openedAt = performance.now();
		const { availableModels, modelId, configOptions } = parseAcpSessionBootstrap(
			response,
			'acp',
			false
		);
		if (availableModels) {
			this.modelList = { values: availableModels.map(({ id }) => id), current: modelId };
		}
		if (configOptions) this.options = configOptions;
	}

	/** The agent sent its config options again. It always sends all of them. */
	report(configOptions: unknown): void {
		if (!Array.isArray(configOptions)) return;
		this.options = parseAcpConfigOptions(configOptions);
		this.onReport?.();
	}

	/**
	 * Whether the session offers this model. A session that just opened gets the time to
	 * complete its list, so a saved model is not called lost because it came a moment later.
	 */
	async offersModel(modelId: string): Promise<boolean> {
		const offers = () => this.offer('model').values.includes(modelId);
		const left = this.openedAt + ACP_LATE_MODELS_MS - performance.now();
		// Only a list in the config options can still grow.
		if (offers() || left <= 0 || !this.offer('model').configId) return offers();
		const settled = Promise.withResolvers<void>();
		const timer = setTimeout(settled.resolve, left);
		this.onReport = () => {
			if (offers()) settled.resolve();
		};
		await settled.promise;
		clearTimeout(timer);
		this.onReport = undefined;
		return offers();
	}

	offer(setting: Setting): Offer {
		const option =
			setting === 'model' ? findAcpModelOption(this.options) : findAcpEffortOption(this.options);
		if (option) {
			return {
				configId: option.id,
				values: option.options.map(({ value }) => value),
				current: option.currentValue,
			};
		}
		return setting === 'model' ? this.modelList : NOTHING;
	}

	/** What the session had before Maestro changed it, while that change still stands. */
	replaced(setting: Setting): string | undefined {
		const change = this.changed[setting];
		return change && change.value === this.offer(setting).current ? change.before : undefined;
	}

	/** Change a setting. False when the agent accepted the request and then said otherwise. */
	async change(
		setting: Setting,
		value: string,
		request: (configId: string | undefined) => Promise<unknown>
	): Promise<boolean> {
		const { configId, current } = this.offer(setting);
		const original = this.replaced(setting) ?? current;
		const answer = asRecord(await request(configId));
		if (!configId) this.modelList = { ...this.modelList, current: value };
		else if (Array.isArray(answer?.configOptions)) this.report(answer.configOptions);
		else this.assume(configId, value);
		if (this.offer(setting).current !== value) return false;
		this.changed[setting] =
			original && original !== value ? { value, before: original } : undefined;
		return true;
	}

	/** An answer without the options still means that the agent did it. */
	private assume(configId: string, value: string): void {
		this.options = this.options.map((option) =>
			option.id === configId ? { ...option, currentValue: value } : option
		);
	}

	/** True the first time it is asked about this text. */
	tell(text: string): boolean {
		if (this.told.has(text)) return false;
		this.told.add(text);
		return true;
	}
}

/**
 * Give the session the model and effort a turn asks for, after it opened and before the
 * prompt. Returns what the user must know: each setting that the turn does not run with.
 */
export async function applyAcpTurnSelection(
	sdk: AcpSdk,
	connection: ClientConnection,
	turn: {
		sessionId: string;
		record: Pick<AcpSessionRecord, 'selection' | 'seeSelection' | 'changeOption'>;
		/** What the tab or agent is set to. Empty means the agent's own choice. */
		modelId?: string;
		effort?: string;
		presetId?: unknown;
		/** How a notice names the agent, when it has no preset. */
		agentName?: string;
		limitMs?: number;
		/** Where the user changes these settings. */
		settingsOf?: 'tab' | 'agent';
	}
): Promise<string[]> {
	const { record, sessionId, limitMs } = turn;
	const { selection } = record;
	const notices: string[] = [];
	// The model goes first: which effort levels there are can depend on it.
	for (const setting of ['model', 'effort'] as const) {
		const picked = setting === 'model' ? turn.modelId : turn.effort;
		const wanted = picked || selection.replaced(setting);
		if (!wanted || wanted === selection.offer(setting).current) continue;

		let problem: string | undefined;
		const offered =
			setting === 'model'
				? await selection.offersModel(wanted)
				: selection.offer(setting).values.includes(wanted);
		if (!offered) {
			problem = 'does not offer';
		} else {
			try {
				const done = await selection.change(setting, wanted, (configId) =>
					configId
						? record.changeOption(() =>
								setAcpConfigOption(sdk, connection, sessionId, configId, wanted, limitMs)
							)
						: setAcpModel(connection, sessionId, wanted, limitMs)
				);
				if (!done) problem = 'did not change to';
			} catch (error) {
				if (!isAcpRefusal(error)) throw error;
				const said = plainText(rpcErrorText(error));
				problem = said ? `refused ("${said}")` : 'refused';
			}
		}
		if (!problem) continue;
		const notice = selectionNotice(setting, wanted, problem, selection, turn);
		if (selection.tell(notice)) notices.push(notice);
	}
	record.seeSelection();
	return notices;
}

/**
 * The model and effort to ask a session for. Antigravity lists a model and its effort
 * apart, and Maestro can hold both in one name (`gemini-4-neon-high`).
 */
export function acpModelSelection(
	toolType: string,
	modelId: string | undefined,
	effort: string | undefined
): { modelId?: string; effort?: string } {
	if (toolType !== 'antigravity') return { modelId, effort };
	const selection = antigravitySdkSelection(modelId, effort);
	return { modelId: selection.model, effort: selection.effort };
}

function selectionNotice(
	setting: Setting,
	wanted: string,
	problem: string,
	selection: AcpSessionSelection,
	{
		presetId,
		agentName = 'This ACP agent',
		settingsOf = 'tab',
	}: { presetId?: unknown; agentName?: string; settingsOf?: 'tab' | 'agent' }
): string {
	const name = getAcpPreset(presetId)?.label ?? agentName;
	const { current } = selection.offer(setting);
	const label = setting === 'model' ? 'model' : 'effort level';
	const used = current ? `the ${label} "${plainText(current)}"` : `its own ${label}`;
	return `${name} ${problem} the ${label} "${plainText(wanted)}", so this message runs with ${used}. To change it, choose another ${label} for this ${settingsOf}.`;
}
