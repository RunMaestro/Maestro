import type { AgentRun, AgentRunEvent } from '../../shared/agent-run';
import type { Campaign } from '../../shared/campaign';
import type { AgentRunListOptions, CampaignListOptions } from '../../shared/ipcContractTypes';
import { createIpcMethod } from './ipcWrapper';

export type { AgentRunListOptions, CampaignListOptions };

type RpcEnvelope = { success: boolean; error?: string };

async function callEnvelope<T extends RpcEnvelope>(
	errorContext: string,
	fallbackMessage: string,
	call: () => Promise<T>
): Promise<T> {
	const response = await createIpcMethod({
		call,
		errorContext,
		defaultValue: { success: false, error: fallbackMessage } as T,
	});
	if (!response.success) {
		throw new Error(response.error || fallbackMessage);
	}
	return response;
}

async function callRequired<T extends RpcEnvelope, V>(
	errorContext: string,
	fallbackMessage: string,
	call: () => Promise<T>,
	pick: (res: T) => V | undefined
): Promise<V> {
	const value = pick(await callEnvelope(errorContext, fallbackMessage, call));
	if (!value) throw new Error(fallbackMessage);
	return value;
}

export const agentRunService = {
	async list(options?: AgentRunListOptions): Promise<AgentRun[]> {
		const res = await callEnvelope('AgentRun list', 'Failed to list agent runs', () =>
			window.maestro.agentRun.list(options)
		);
		return res.runs ?? [];
	},
	record: (run: AgentRun): Promise<AgentRun> =>
		callRequired(
			'AgentRun record',
			`Failed to record agent run ${run.id}`,
			() => window.maestro.agentRun.record(run),
			(r) => r.run
		),
	async show(runId: string): Promise<AgentRun | null> {
		const res = await callEnvelope('AgentRun show', `Failed to show agent run ${runId}`, () =>
			window.maestro.agentRun.show(runId)
		);
		return res.run ?? null;
	},
	async events(runId: string): Promise<AgentRunEvent[]> {
		const res = await callEnvelope('AgentRun events', `Failed to read events for ${runId}`, () =>
			window.maestro.agentRun.events(runId)
		);
		return res.events ?? [];
	},
	appendEvent: (event: AgentRunEvent): Promise<AgentRunEvent> =>
		callRequired(
			'AgentRun append event',
			`Failed to append event ${event.id}`,
			() => window.maestro.agentRun.appendEvent(event),
			(r) => r.event
		),
	cancel: (runId: string): Promise<AgentRun> =>
		callRequired(
			'AgentRun cancel',
			`Failed to cancel run ${runId}`,
			() => window.maestro.agentRun.cancel(runId),
			(r) => r.run
		),
	retry: (runId: string): Promise<AgentRun> =>
		callRequired(
			'AgentRun retry',
			`Failed to retry run ${runId}`,
			() => window.maestro.agentRun.retry(runId),
			(r) => r.run
		),
	resolveFinding: (
		runId: string,
		findingIndex: number,
		status: 'fixed' | 'dismissed'
	): Promise<AgentRun> =>
		callRequired(
			'AgentRun resolve finding',
			`Failed to resolve finding on run ${runId}`,
			() => window.maestro.agentRun.resolveFinding(runId, findingIndex, status),
			(r) => r.run
		),
	merge: (runId: string): Promise<AgentRun> =>
		callRequired(
			'AgentRun merge',
			`Failed to merge run ${runId}`,
			() => window.maestro.agentRun.merge(runId),
			(r) => r.run
		),

	campaigns: {
		async list(options?: CampaignListOptions): Promise<Campaign[]> {
			const res = await callEnvelope('Campaign list', 'Failed to list campaigns', () =>
				window.maestro.agentRun.campaigns.list(options)
			);
			return res.campaigns ?? [];
		},
		record: (campaign: Campaign): Promise<Campaign> =>
			callRequired(
				'Campaign record',
				`Failed to record campaign ${campaign.id}`,
				() => window.maestro.agentRun.campaigns.record(campaign),
				(r) => r.campaign
			),
		async show(campaignId: string): Promise<Campaign | null> {
			const res = await callEnvelope('Campaign show', `Failed to show campaign ${campaignId}`, () =>
				window.maestro.agentRun.campaigns.show(campaignId)
			);
			return res.campaign ?? null;
		},
	},
};
