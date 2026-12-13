import { BrowserWindow } from 'electron';
import { broadcastBridgeEvent } from '../web-server/handlers/bridgeHandlers';
import type {
	OmpBackgroundJob,
	OmpLiveSessionState,
	OmpRuntimeBadge,
	OmpSlashCommand,
	OmpSubagentPreview,
	OmpWorkbenchRuntimeEvent,
} from '../../shared/ompWorkbench';
import { logger } from '../utils/logger';

const LOG_CONTEXT = 'OmpWorkbench';
const MAX_JOBS_PER_SESSION = 40;
const MAX_JOB_OUTPUT_TAIL_CHARS = 24_000;
const MAX_SUBAGENTS_PER_SESSION = 32;

export interface OmpWorkbenchSessionSnapshot {
	sessionId: string;
	tabId?: string;
	provider?: string;
	warm: boolean;
	mode: string | null;
	badges: OmpRuntimeBadge[];
	jobs: OmpBackgroundJob[];
	subagents: OmpSubagentPreview[];
	commands: OmpSlashCommand[];
	liveState: OmpLiveSessionState | null;
}

export interface OmpWorkbenchSnapshot {
	sessions: OmpWorkbenchSessionSnapshot[];
	globalCommands: OmpSlashCommand[];
	commandsByProvider: Record<string, OmpSlashCommand[]>;
}

function appendTail(existing: string, chunk: string): string {
	const next = existing ? `${existing}\n${chunk}` : chunk;
	if (next.length <= MAX_JOB_OUTPUT_TAIL_CHARS) return next;
	return next.slice(next.length - MAX_JOB_OUTPUT_TAIL_CHARS);
}

/**
 * Main-process live state registry and broadcaster for the OMP Workbench
 * first-party Encore plugin. Collects warm-RPC status, background jobs,
 * subagent previews, mode changes, extension status badges, and live OMP slash
 * commands, pushing incremental updates to renderer windows.
 */
class OmpWorkbenchRuntime {
	private readonly warmBySession = new Map<
		string,
		{ warm: boolean; tabId?: string; provider?: string }
	>();
	private readonly providerBySession = new Map<string, string>();
	private readonly modeBySession = new Map<string, string>();
	private readonly badgesBySession = new Map<string, Map<string, OmpRuntimeBadge>>();
	private readonly jobsBySession = new Map<string, Map<string, OmpBackgroundJob>>();
	private readonly subagentsBySession = new Map<string, Map<string, OmpSubagentPreview>>();
	private readonly commandsBySession = new Map<string, OmpSlashCommand[]>();
	private readonly liveStateBySession = new Map<string, OmpLiveSessionState>();
	private readonly commandsByProvider = new Map<string, OmpSlashCommand[]>();
	private globalCommands: OmpSlashCommand[] = [];
	private readonly jobCancelHandlers = new Set<
		(sessionId: string, jobId: string) => Promise<boolean>
	>();
	private readonly subagentCancelHandlers = new Set<
		(sessionId: string, subagentId: string) => Promise<boolean>
	>();

	setJobCancelHandler(handler: (sessionId: string, jobId: string) => Promise<boolean>): void {
		this.jobCancelHandlers.add(handler);
	}

	setSubagentCancelHandler(
		handler: (sessionId: string, subagentId: string) => Promise<boolean>
	): void {
		this.subagentCancelHandlers.add(handler);
	}

	emit(event: OmpWorkbenchRuntimeEvent): void {
		const key = event.sessionId;
		if (event.provider && key !== '__global__' && !key.startsWith('__provider__:')) {
			this.providerBySession.set(key, event.provider);
		}
		switch (event.kind) {
			case 'warm_state': {
				this.warmBySession.set(key, {
					warm: event.warm === true,
					tabId: event.tabId,
					provider: event.provider ?? this.providerBySession.get(key),
				});
				break;
			}
			case 'mode': {
				if (event.mode && event.mode !== 'none') {
					this.modeBySession.set(key, event.mode);
				} else {
					this.modeBySession.delete(key);
				}
				break;
			}
			case 'status':
			case 'widget': {
				const badgeKey = event.key || event.kind;
				let map = this.badgesBySession.get(key);
				if (!map) {
					map = new Map();
					this.badgesBySession.set(key, map);
				}
				if (!event.text || !event.text.trim()) {
					map.delete(badgeKey);
				} else {
					map.set(badgeKey, {
						key: badgeKey,
						text: event.text.trim().slice(0, 180),
						updatedAt: event.timestamp,
					});
				}
				break;
			}
			case 'job': {
				if (event.job) {
					this.upsertJob(key, event.job);
				}
				break;
			}
			case 'subagent': {
				if (event.subagent) {
					this.upsertSubagent(key, event.subagent);
				}
				break;
			}
			case 'commands': {
				if (Array.isArray(event.commands)) {
					if (key !== '__global__' && !key.startsWith('__provider__:')) {
						this.commandsBySession.set(key, event.commands);
					}
					if (event.commands.length > 0) {
						const provider = event.provider ?? this.providerBySession.get(key) ?? 'omp';
						this.commandsByProvider.set(provider, event.commands);
						if (provider === 'omp') {
							this.globalCommands = event.commands;
						}
					}
				}
				break;
			}
			case 'state': {
				if (event.liveState) {
					const prev = this.liveStateBySession.get(key) ?? {};
					this.liveStateBySession.set(key, { ...prev, ...event.liveState });
				}
				break;
			}
			default:
				break;
		}
		this.broadcast(event);
	}

	private upsertJob(sessionId: string, job: OmpBackgroundJob): void {
		let map = this.jobsBySession.get(sessionId);
		if (!map) {
			map = new Map();
			this.jobsBySession.set(sessionId, map);
		}
		const prev = map.get(job.id);
		const merged: OmpBackgroundJob = prev
			? {
					...prev,
					...job,
					startedAt: prev.startedAt || job.startedAt,
					outputTail: job.outputTail
						? job.outputTail.startsWith(prev.outputTail)
							? job.outputTail.slice(-MAX_JOB_OUTPUT_TAIL_CHARS)
							: appendTail(prev.outputTail, job.outputTail)
						: prev.outputTail,
				}
			: {
					...job,
					outputTail: job.outputTail.slice(-MAX_JOB_OUTPUT_TAIL_CHARS),
				};
		map.set(job.id, merged);
		if (map.size > MAX_JOBS_PER_SESSION) {
			const settled = [...map.values()]
				.filter((j) => j.status !== 'running')
				.sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt));
			while (map.size > MAX_JOBS_PER_SESSION && settled.length > 0) {
				const oldest = settled.shift()!;
				map.delete(oldest.id);
			}
		}
	}

	private upsertSubagent(sessionId: string, sub: OmpSubagentPreview): void {
		let map = this.subagentsBySession.get(sessionId);
		if (!map) {
			map = new Map();
			this.subagentsBySession.set(sessionId, map);
		}
		const prev = map.get(sub.id);
		map.set(sub.id, prev ? { ...prev, ...sub, startedAt: prev.startedAt || sub.startedAt } : sub);
		if (map.size > MAX_SUBAGENTS_PER_SESSION) {
			const settled = [...map.values()]
				.filter((s) => s.status !== 'running')
				.sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt));
			while (map.size > MAX_SUBAGENTS_PER_SESSION && settled.length > 0) {
				const oldest = settled.shift()!;
				map.delete(oldest.id);
			}
		}
	}

	async cancelJob(sessionId: string, jobId: string): Promise<boolean> {
		let cancelled = false;
		for (const handler of this.jobCancelHandlers) {
			if (await handler(sessionId, jobId)) {
				cancelled = true;
				break;
			}
		}
		if (cancelled) {
			const existing = this.jobsBySession.get(sessionId)?.get(jobId);
			if (existing) {
				this.emit({
					sessionId,
					tabId: existing.tabId,
					kind: 'job',
					timestamp: Date.now(),
					job: {
						...existing,
						status: 'cancelled',
						endedAt: Date.now(),
					},
				});
			}
		}
		return cancelled;
	}

	async cancelSubagent(sessionId: string, subagentId: string): Promise<boolean> {
		let cancelled = false;
		for (const handler of this.subagentCancelHandlers) {
			if (await handler(sessionId, subagentId)) {
				cancelled = true;
				break;
			}
		}
		if (cancelled) {
			const existing = this.subagentsBySession.get(sessionId)?.get(subagentId);
			if (existing) {
				this.emit({
					sessionId,
					tabId: existing.tabId,
					kind: 'subagent',
					timestamp: Date.now(),
					subagent: {
						...existing,
						status: 'cancelled',
						endedAt: Date.now(),
					},
				});
			}
		}
		return cancelled;
	}

	getGlobalCommands(provider = 'omp'): OmpSlashCommand[] {
		return this.commandsByProvider.get(provider) ?? (provider === 'omp' ? this.globalCommands : []);
	}

	setGlobalCommands(commands: OmpSlashCommand[], provider = 'omp'): void {
		if (commands.length === 0) return;
		this.commandsByProvider.set(provider, commands);
		if (provider === 'omp') {
			this.globalCommands = commands;
		}
		this.broadcast({
			sessionId: provider === 'omp' ? '__global__' : `__provider__:${provider}`,
			provider,
			kind: 'commands',
			timestamp: Date.now(),
			commands,
		});
	}

	getRunningJobsForSession(sessionId: string): OmpBackgroundJob[] {
		const map = this.jobsBySession.get(sessionId);
		if (!map) return [];
		return [...map.values()].filter((job) => job.status === 'running');
	}

	markAllRunningCancelled(sessionId: string): void {
		const now = Date.now();
		const jobs = this.jobsBySession.get(sessionId);
		if (jobs) {
			for (const job of jobs.values()) {
				if (job.status !== 'running') continue;
				this.emit({
					sessionId,
					tabId: job.tabId,
					provider: this.providerBySession.get(sessionId),
					kind: 'job',
					timestamp: now,
					job: {
						...job,
						status: 'cancelled',
						endedAt: now,
					},
				});
			}
		}
		const subagents = this.subagentsBySession.get(sessionId);
		if (subagents) {
			for (const sub of subagents.values()) {
				if (sub.status !== 'running') continue;
				this.emit({
					sessionId,
					tabId: sub.tabId,
					provider: this.providerBySession.get(sessionId),
					kind: 'subagent',
					timestamp: now,
					subagent: {
						...sub,
						status: 'cancelled',
						endedAt: now,
					},
				});
			}
		}
	}

	clearSession(sessionId: string, tabId?: string): void {
		const hadData =
			this.warmBySession.has(sessionId) ||
			this.providerBySession.has(sessionId) ||
			this.modeBySession.has(sessionId) ||
			this.badgesBySession.has(sessionId) ||
			this.jobsBySession.has(sessionId) ||
			this.subagentsBySession.has(sessionId) ||
			this.commandsBySession.has(sessionId) ||
			this.liveStateBySession.has(sessionId);
		const resolvedTabId = tabId ?? this.warmBySession.get(sessionId)?.tabId;
		this.warmBySession.delete(sessionId);
		this.providerBySession.delete(sessionId);
		this.modeBySession.delete(sessionId);
		this.badgesBySession.delete(sessionId);
		this.jobsBySession.delete(sessionId);
		this.subagentsBySession.delete(sessionId);
		this.commandsBySession.delete(sessionId);
		this.liveStateBySession.delete(sessionId);
		if (hadData) {
			this.broadcast({
				sessionId,
				tabId: resolvedTabId,
				kind: 'session_cleared',
				timestamp: Date.now(),
			});
		}
	}

	clearTab(agentId: string, tabId: string): void {
		const targetPrefix = `${agentId}-ai-${tabId}`;
		const allKeys = new Set<string>([
			...this.warmBySession.keys(),
			...this.providerBySession.keys(),
			...this.modeBySession.keys(),
			...this.badgesBySession.keys(),
			...this.jobsBySession.keys(),
			...this.subagentsBySession.keys(),
			...this.commandsBySession.keys(),
			...this.liveStateBySession.keys(),
		]);
		for (const key of allKeys) {
			const warmTabId = this.warmBySession.get(key)?.tabId;
			if (key === targetPrefix || key === tabId || warmTabId === tabId) {
				this.clearSession(key, tabId);
			}
		}
	}

	clearAgent(agentId: string): void {
		const aiPrefix = `${agentId}-ai`;
		const allKeys = new Set<string>([
			...this.warmBySession.keys(),
			...this.providerBySession.keys(),
			...this.modeBySession.keys(),
			...this.badgesBySession.keys(),
			...this.jobsBySession.keys(),
			...this.subagentsBySession.keys(),
			...this.commandsBySession.keys(),
			...this.liveStateBySession.keys(),
		]);
		for (const key of allKeys) {
			if (key === agentId || key === aiPrefix || key.startsWith(`${aiPrefix}-`)) {
				this.clearSession(key);
			}
		}
	}

	clearAll(): void {
		this.warmBySession.clear();
		this.providerBySession.clear();
		this.modeBySession.clear();
		this.badgesBySession.clear();
		this.jobsBySession.clear();
		this.subagentsBySession.clear();
		this.commandsBySession.clear();
		this.liveStateBySession.clear();
	}

	getSnapshot(): OmpWorkbenchSnapshot {
		const sessionIds = new Set<string>([
			...this.warmBySession.keys(),
			...this.modeBySession.keys(),
			...this.badgesBySession.keys(),
			...this.jobsBySession.keys(),
			...this.subagentsBySession.keys(),
			...this.commandsBySession.keys(),
			...this.liveStateBySession.keys(),
		]);
		const sessions: OmpWorkbenchSessionSnapshot[] = [];
		for (const sessionId of sessionIds) {
			const warmInfo = this.warmBySession.get(sessionId);
			const jobs = [...(this.jobsBySession.get(sessionId)?.values() ?? [])].sort((a, b) => {
				if (a.status === 'running' && b.status !== 'running') return -1;
				if (a.status !== 'running' && b.status === 'running') return 1;
				return b.startedAt - a.startedAt;
			});
			const subagents = [...(this.subagentsBySession.get(sessionId)?.values() ?? [])].sort(
				(a, b) => b.startedAt - a.startedAt
			);
			sessions.push({
				sessionId,
				tabId: warmInfo?.tabId,
				provider: warmInfo?.provider ?? this.providerBySession.get(sessionId),
				warm: warmInfo?.warm === true,
				mode: this.modeBySession.get(sessionId) ?? null,
				badges: [...(this.badgesBySession.get(sessionId)?.values() ?? [])],
				jobs,
				subagents,
				commands: this.commandsBySession.get(sessionId) ?? [],
				liveState: this.liveStateBySession.get(sessionId) ?? null,
			});
		}
		const commandsByProvider: Record<string, OmpSlashCommand[]> = {};
		for (const [provider, cmds] of this.commandsByProvider.entries()) {
			commandsByProvider[provider] = cmds;
		}
		return { sessions, globalCommands: this.globalCommands, commandsByProvider };
	}

	private broadcast(event: OmpWorkbenchRuntimeEvent): void {
		try {
			for (const win of BrowserWindow.getAllWindows()) {
				if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
					win.webContents.send('omp-workbench:event', event);
				}
			}
			broadcastBridgeEvent('omp-workbench:event', [event]);
		} catch (error) {
			logger.debug('[OmpWorkbenchRuntime] broadcast failed', LOG_CONTEXT, {
				error: String(error),
			});
		}
	}
}

export const ompWorkbenchRuntime = new OmpWorkbenchRuntime();
