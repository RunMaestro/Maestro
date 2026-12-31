/**
 * Preload API for Computer History (`window.maestro.computerHistory`).
 *
 * Mirrors the `computerHistory:*` channels in
 * `src/main/ipc/handlers/computerHistory.ts`. Desktop-only by construction:
 * the web-desktop bridge refuses every one of these channels (D15; the store
 * files themselves are guarded by bridgePathGuard.ts) and never
 * forwards the status push.
 */

import { ipcRenderer } from 'electron';
import { bindInvoke, subscribeIpc } from './ipc-helpers';
import type { ComputerHistoryConfigPatch } from '../../shared/computer-history/config';
import type { ComputerHistoryOverview } from '../../shared/computer-history/overview';
import type { DigestKind } from '../../shared/computer-history/paths';
import type { BuiltInExclusionView } from '../../shared/computer-history/exclusions';
import type {
	ActivitySummary,
	AppActivity,
	DigestWithBody,
	QueryResult,
} from '../../shared/computer-history/reader';
import type {
	AccessibilityRequestResult,
	ComputerHistoryStatus,
	RuleAddResult,
} from '../../shared/computer-history/status';
import type {
	CaptureRule,
	CaptureRuleAction,
	CaptureRuleMatch,
	ComputerHistoryConfig,
	StoredEventKind,
} from '../../shared/computer-history/types';

export interface ComputerHistoryQueryRequest {
	sinceMs?: number;
	untilMs?: number;
	apps?: string[];
	kinds?: StoredEventKind[];
	grep?: string;
	limit?: number;
}

export interface ComputerHistoryRangeRequest {
	sinceMs?: number;
	untilMs?: number;
}

const invoke = bindInvoke('computerHistory');

/** Creates the Computer History API object for contextBridge exposure. */
export function createComputerHistoryApi() {
	return {
		status: invoke<[], ComputerHistoryStatus>('status'),
		getConfig: invoke<[], ComputerHistoryConfig>('getConfig'),
		setConfig: invoke<[patch: ComputerHistoryConfigPatch], ComputerHistoryConfig>('setConfig'),
		pause: (forMs?: number | null): Promise<ComputerHistoryStatus> =>
			ipcRenderer.invoke('computerHistory:pause', forMs ?? null),
		resume: invoke<[], ComputerHistoryStatus>('resume'),
		listRules: invoke<
			[],
			{ rules: CaptureRule[]; builtIn: string[]; builtInApps: BuiltInExclusionView[] }
		>('listRules'),
		addRule: (
			match: CaptureRuleMatch,
			value: string,
			action: CaptureRuleAction = 'ignore'
		): Promise<RuleAddResult> =>
			ipcRenderer.invoke('computerHistory:addRule', match, value, action),
		removeRule: invoke<[idOrValue: string, action?: CaptureRuleAction], CaptureRule | null>(
			'removeRule'
		),
		clear: invoke<
			[options: { sinceMs?: number; all?: boolean }],
			{ deletedSegments: number; freedBytes: number }
		>('clear'),
		requestAccessibility: invoke<[], AccessibilityRequestResult>('requestAccessibility'),
		query: invoke<[request: ComputerHistoryQueryRequest], QueryResult>('query'),
		/** Per-15-minute-window and per-app activity (index-backed). */
		activity: invoke<[range: ComputerHistoryRangeRequest], ActivitySummary>('activity'),
		/** The whole local days a range touches, put together from their digests (untrusted text). */
		overview: invoke<[range: ComputerHistoryRangeRequest], ComputerHistoryOverview>('overview'),
		/** Apps recorded in the last 30 days plus apps seen this session. */
		knownApps: invoke<[], AppActivity[]>('knownApps'),
		/**
		 * Newest digests (agent-written, untrusted) with their markdown bodies.
		 * `grep` narrows to digests whose summary matches (case-insensitive regex,
		 * literal when invalid) across the whole range.
		 */
		digests: invoke<
			[request: ComputerHistoryRangeRequest & { kind?: DigestKind; limit?: number; grep?: string }],
			DigestWithBody[]
		>('digests'),
		/** Fires on every recorder state change (start, stop, pause, helper status). */
		onStatusChanged: (handler: (status: ComputerHistoryStatus) => void): (() => void) =>
			subscribeIpc('computerHistory:statusChanged', handler),
	};
}

export type ComputerHistoryApi = ReturnType<typeof createComputerHistoryApi>;
