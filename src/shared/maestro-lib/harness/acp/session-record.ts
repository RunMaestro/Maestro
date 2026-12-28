/**
 * What one live ACP session has told Maestro outside its answers: its commands, title,
 * context use, cost, and the capabilities only a session shows.
 *
 * The record lives as long as the session does. It observes every update, including those
 * that arrive while the session opens, during a replay, and between two turns. A turn then
 * takes what nobody told the user yet, so nothing is lost and nothing is told twice.
 */

import type { SessionNotification, SessionUpdate, UsageUpdate } from '@agentclientprotocol/sdk';
import type { AcpObservedSession } from '../../../acp/capabilities';
import { canonicalJson } from '../../../canonicalJson';
import { asRecord, isFiniteNumber, nonEmptyString } from '../../../typeGuards';
import { AcpSessionMode } from './session-mode';
import { AcpSessionSelection } from './session-selection';

/** How many models, levels or modes are kept to show. The list is saved and sent to every client. */
const MAX_CHOICES = 1_000;

/** The usage part of an `acp.usage` event. Tokens and cost are only what is new. */
export interface AcpUsageNews {
	contextUsed?: number;
	contextWindow?: number;
	costUsd?: number;
}

export class AcpSessionRecord {
	/** Replaced, never changed, so a turn can see by identity that there is something new. */
	observed: AcpObservedSession = {};
	title?: string;
	readonly mode = new AcpSessionMode();
	readonly selection = new AcpSessionSelection();
	private sessionId?: string;
	private opened = false;
	private commands?: string[];
	private context?: Pick<AcpUsageNews, 'contextUsed' | 'contextWindow'>;
	private usageNews = false;
	/**
	 * The session's cost so far, as the agent counts it. Unknown for a reopened session,
	 * where the first amount can include turns that Maestro already counted.
	 */
	private costTotal?: number;
	private costNews = 0;

	/** Pass the id of a session that is reopened: its agent can send all of its history again. */
	constructor(private readonly resumeSessionId?: string) {
		this.sessionId = resumeSessionId;
		if (!resumeSessionId) this.costTotal = 0;
	}

	/** The session is open. `response` is the raw answer to the request that opened it. */
	open(sessionId: string, response: unknown): void {
		this.sessionId = sessionId;
		this.opened = true;
		this.mode.open(asRecord(response)?.modes);
		this.selection.open(response);
		const { offered: modes } = this.mode;
		if (modes.length > 0) this.see({ modes: modes.slice(0, MAX_CHOICES) });
		this.seeSelection();
	}

	/**
	 * Note what the session lets the user choose. Call it after a change of the selection,
	 * because the effort levels can depend on the model. An agent can leave its lists out
	 * when it reopens a session, so only a new session can say that there is nothing to choose.
	 */
	seeSelection(): void {
		const models = this.selection.offer('model').values;
		const efforts = this.selection.offer('effort').values;
		if (this.resumeSessionId && models.length === 0 && efforts.length === 0) return;
		this.see({ models: models.slice(0, MAX_CHOICES), efforts: efforts.slice(0, MAX_CHOICES) });
	}

	observe({ sessionId, update }: SessionNotification): void {
		// A new session has no known id until its request is answered.
		if (this.sessionId && sessionId !== this.sessionId) return;
		this.observeUpdate(update);
	}

	private observeUpdate(update: SessionUpdate): void {
		switch (update.sessionUpdate) {
			case 'available_commands_update':
				this.commands = update.availableCommands.map((command) => `/${command.name}`);
				this.see({ commands: true });
				return;
			case 'usage_update':
				this.observeUsage(update);
				return;
			case 'current_mode_update':
				this.mode.report(update.currentModeId);
				return;
			case 'config_option_update':
				this.selection.report(update.configOptions);
				this.seeSelection();
				return;
			case 'session_info_update':
				// Left out means unchanged. Null means the agent removed it.
				if (update.title !== undefined) this.title = nonEmptyString(update.title);
				return;
		}
	}

	private observeUsage({ used, size, cost }: UsageUpdate): void {
		this.context = { contextUsed: used, contextWindow: size };
		this.usageNews = true;
		// Maestro adds up dollars only.
		const counts = cost?.currency.toUpperCase() === 'USD' && isFiniteNumber(cost.amount);
		if (counts) this.countCost(cost.amount);
		this.see({ usage: true, ...(counts ? { cost: true } : {}) });
	}

	/** `amount` is the session's total, so only its growth is new cost. */
	private countCost(amount: number): void {
		const replayed = this.resumeSessionId !== undefined && !this.opened;
		if (!replayed && this.costTotal !== undefined && amount > this.costTotal) {
			this.costNews += amount - this.costTotal;
		}
		// A lower total means the agent began to count again. Count on from there.
		this.costTotal = amount;
	}

	/** The turn's prompt was answered with token usage. */
	sawTokens(): void {
		this.see({ usage: true });
	}

	private see(seen: AcpObservedSession): void {
		// Wrapped, because what was not seen yet is undefined, and that has no JSON of its own.
		const isNews = Object.entries(seen).some(
			([key, value]) =>
				canonicalJson({ value }) !==
				canonicalJson({ value: this.observed[key as keyof typeof seen] })
		);
		if (isNews) this.observed = { ...this.observed, ...seen };
	}

	/** The agent's slash commands, when they changed since the last call. */
	takeCommands(): string[] | undefined {
		const { commands } = this;
		this.commands = undefined;
		return commands;
	}

	/** Context use and new cost, when an update arrived since the last call. */
	takeUsage(): AcpUsageNews | undefined {
		if (!this.usageNews) return undefined;
		const costUsd = this.costNews;
		this.usageNews = false;
		this.costNews = 0;
		return { ...this.context, ...(this.observed.cost ? { costUsd } : {}) };
	}

	/** The last known context use, for an event that carries tokens only. */
	get lastContext(): Pick<AcpUsageNews, 'contextUsed' | 'contextWindow'> {
		return this.context ?? {};
	}
}
