import { bindInvoke, subscribeIpc } from './ipc-helpers';
import type { AgentRun, AgentRunEvent } from '../../shared/agent-run';
import type { Campaign } from '../../shared/campaign';
import type { AgentRunListOptions, CampaignListOptions } from '../../shared/ipcContractTypes';

export type { AgentRunListOptions, CampaignListOptions };

export interface AgentRunListResponse {
	success: boolean;
	runs?: AgentRun[];
	error?: string;
}

export interface AgentRunRecordResponse {
	success: boolean;
	run?: AgentRun;
	error?: string;
}
export interface AgentRunShowResponse {
	success: boolean;
	run?: AgentRun;
	error?: string;
}

export interface AgentRunEventsResponse {
	success: boolean;
	events?: AgentRunEvent[];
	error?: string;
}

export interface AgentRunEventRecordResponse {
	success: boolean;
	event?: AgentRunEvent;
	error?: string;
}

export interface CampaignListResponse {
	success: boolean;
	campaigns?: Campaign[];
	error?: string;
}

export interface CampaignShowResponse {
	success: boolean;
	campaign?: Campaign;
	error?: string;
}

export interface CampaignRecordResponse {
	success: boolean;
	campaign?: Campaign;
	error?: string;
}

export interface AgentRunActionResponse {
	success: boolean;
	run?: AgentRun;
	error?: string;
}

const invoke = bindInvoke('agentRun');
const invokeCampaign = bindInvoke('campaign');

export function createAgentRunApi() {
	return {
		list: invoke<[options?: AgentRunListOptions], AgentRunListResponse>('list'),
		record: invoke<[run: AgentRun], AgentRunRecordResponse>('record'),
		show: invoke<[runId: string], AgentRunShowResponse>('show'),
		events: invoke<[runId: string], AgentRunEventsResponse>('events'),
		appendEvent: invoke<[event: AgentRunEvent], AgentRunEventRecordResponse>('event'),
		cancel: invoke<[runId: string], AgentRunActionResponse>('cancel'),
		retry: invoke<[runId: string], AgentRunActionResponse>('retry'),
		resolveFinding: invoke<
			[runId: string, findingIndex: number, status: 'fixed' | 'dismissed'],
			AgentRunActionResponse
		>('resolveFinding'),
		merge: invoke<[runId: string], AgentRunActionResponse>('merge'),
		onUpdated: (listener: (run: AgentRun) => void): (() => void) =>
			subscribeIpc('agentRun:updated', listener),
		onEventAppended: (listener: (event: AgentRunEvent) => void): (() => void) =>
			subscribeIpc('agentRun:eventAppended', listener),
		campaigns: {
			list: invokeCampaign<[options?: CampaignListOptions], CampaignListResponse>('list'),
			record: invokeCampaign<[campaign: Campaign], CampaignRecordResponse>('record'),
			show: invokeCampaign<[campaignId: string], CampaignShowResponse>('show'),
		},
	};
}

export type AgentRunApi = ReturnType<typeof createAgentRunApi>;
