/**
 * Preload API for Pianola (autonomous manager agent).
 *
 * Provides the window.maestro.pianola namespace for managing auto-answer rules
 * and reading the decision audit log. All channels are gated in the main
 * process on the `pianola` Encore flag; when it is off they reject with
 * 'PianolaDisabled', which callers treat as "feature off".
 */

import type { MemoryRequest } from '../../shared/pianola/memory';
import { ipcRenderer } from 'electron';
import { subscribeIpc } from './ipc-helpers';
import type { PianolaRule } from '../../shared/pianola/types';
import type {
	PianolaDecisionRecord,
	RulesLoadResult,
	PianolaSupervisedTarget,
	PianolaSuggestionsFile,
	PianolaSuggestionReview,
	PianolaPlan,
	PianolaProfiles,
} from '../../shared/pianola/storage';
import type { PianolaDamagedFile, PianolaFileId } from '../pianola/pianola-files';
import type { PianolaSupervisorSnapshot } from '../ipc/handlers/pianola';
import type { PianolaDecisionResolution } from '../../shared/pianola/pianola-decision-lifecycle';
import type {
	PianolaAttention,
	PianolaAttentionChange,
} from '../../shared/pianola/pianola-attention';
import type { PianolaReaderSetting, PianolaReaderTestResult } from '../pianola/pianola-turn-reader';
import type { PianolaSweepResult } from '../pianola/pianola-driver-host';
import type { PianolaPrWatchResult } from '../pianola/pianola-pr-watch';
import type { MergeReviewedResult } from '../../shared/pianola/pianola-merge-reviewed';
import type { PianolaBriefingReport } from '../../shared/pianola/pianola-briefing';
import type { PianolaInstructions } from '../../shared/pianola/turn/instructions';
import type { PianolaScopeDeliveryResult } from '../../shared/pianola/pianola-scope-cycle';
import type {
	PianolaProgram,
	PianolaAsk,
	PianolaAskStatus,
	PianolaBrief,
} from '../../shared/pianola/pianola-programs';

/**
 * Creates the Pianola API object for contextBridge exposure.
 */
export function createPianolaApi() {
	return {
		memory: (request: MemoryRequest): Promise<unknown> =>
			ipcRenderer.invoke('pianola:memory', request),
		/**
		 * Read auto-answer rules. Returns { rules, malformed }: `malformed` is true
		 * when the rules file exists but is unparseable, so the UI can warn instead
		 * of silently showing "no rules" (and risking an overwrite).
		 */
		getRules: (): Promise<RulesLoadResult> => ipcRenderer.invoke('pianola:get-rules'),

		/** Persist the full rules list. Returns the validated, saved rules. */
		saveRules: (rules: PianolaRule[]): Promise<PianolaRule[]> =>
			ipcRenderer.invoke('pianola:save-rules', rules),

		/**
		 * Read recent decision audit records (most recent last). Pass a limit to
		 * tail the log; omit it for the full history.
		 */
		getDecisions: (limit?: number): Promise<PianolaDecisionRecord[]> =>
			ipcRenderer.invoke('pianola:get-decisions', limit),
		getPrograms: (): Promise<PianolaProgram[]> => ipcRenderer.invoke('pianola:get-programs'),
		superviseProgram: (programId: string): Promise<void> =>
			ipcRenderer.invoke('pianola:supervise-program', programId),
		setProgramStatus: (programId: string, status: 'active' | 'paused'): Promise<void> =>
			ipcRenderer.invoke('pianola:set-program-status', programId, status),
		getAsks: (status?: PianolaAskStatus): Promise<PianolaAsk[]> =>
			ipcRenderer.invoke('pianola:get-asks', status),
		/** `seenUpdatedAt` is the version the user read: a question that changed since is refused. */
		resolveAsk: (
			id: string,
			option: string,
			note?: string,
			seenUpdatedAt?: string
		): Promise<PianolaAsk> =>
			ipcRenderer.invoke('pianola:resolve-ask', id, option, note, seenUpdatedAt),
		dismissAsk: (id: string): Promise<PianolaAsk> => ipcRenderer.invoke('pianola:dismiss-ask', id),
		getBrief: (): Promise<PianolaBrief> => ipcRenderer.invoke('pianola:get-brief'),
		revisePlanTask: (planId: string, taskId: string, prompt?: string): Promise<PianolaPlan> =>
			ipcRenderer.invoke('pianola:revise-plan-task', planId, taskId, prompt),
		/** Accept a task that waits for review, as it is. */
		approvePlanTask: (planId: string, taskId: string): Promise<PianolaPlan> =>
			ipcRenderer.invoke('pianola:approve-plan-task', planId, taskId),
		skipPlanTask: (planId: string, taskId: string): Promise<PianolaPlan> =>
			ipcRenderer.invoke('pianola:skip-plan-task', planId, taskId),

		/** An explicit human answer, guarded against stale asks and duplicate delivery. */
		resolveDecision: (resolution: PianolaDecisionResolution): Promise<PianolaScopeDeliveryResult> =>
			ipcRenderer.invoke('pianola:resolve-decision', resolution),

		/** Read revalidated proposals, accepted provenance and durable rule conflicts. */
		getSuggestions: (): Promise<PianolaSuggestionsFile> =>
			ipcRenderer.invoke('pianola:get-suggestions'),

		/** Whether the judge may answer questions no rule fits. Returns the fresh watch state. */
		setJudgeAnswers: (allowed: boolean): Promise<PianolaSupervisorSnapshot> =>
			ipcRenderer.invoke('pianola:set-judge-answers', allowed),
		/** Let Pianola keep the watched agents going, or only watch them. */
		setDrive: (drive: boolean): Promise<PianolaSupervisorSnapshot> =>
			ipcRenderer.invoke('pianola:set-drive', drive),
		/** The person's plain-word instructions, for everything or one agent or group. */
		getInstructions: (): Promise<PianolaInstructions> =>
			ipcRenderer.invoke('pianola:get-instructions'),
		/** Read what the saved texts say about pushing. Resolves once every text was asked about. */
		checkInstructions: (): Promise<PianolaInstructions> =>
			ipcRenderer.invoke('pianola:check-instructions'),
		setInstructions: (
			subject: 'everything' | { agentId: string } | { groupId: string },
			text: string
		): Promise<PianolaInstructions> =>
			ipcRenderer.invoke('pianola:set-instructions', subject, text),
		/** Leave one agent or group out of the watch, or take it back in. */
		leaveOut: (
			subject: { agentId: string } | { groupId: string },
			out: boolean
		): Promise<PianolaSupervisorSnapshot> => ipcRenderer.invoke('pianola:leave-out', subject, out),
		/** Keep one agent moving, beside the ones Pianola already keeps moving. */
		keepAgent: (agentId: string): Promise<PianolaSupervisorSnapshot> =>
			ipcRenderer.invoke('pianola:keep-agent', { agentId }),
		/** The saved instructions, also while Pianola is off. */
		savedInstructions: (): Promise<PianolaInstructions> =>
			ipcRenderer.invoke('pianola:saved-instructions'),
		/** Before Pianola is switched on for one agent: nothing saved for others may start again. */
		holdSavedWork: (): Promise<void> => ipcRenderer.invoke('pianola:hold-saved-work'),
		/** Say what the person wants instead of an answer Pianola gave. It learns from it. */
		changeDecided: (decisionId: string, answer: string): Promise<void> =>
			ipcRenderer.invoke('pianola:change-decided', decisionId, answer),
		/** Choose the model that reads finished turns. */
		setReader: (setting: PianolaReaderSetting): Promise<PianolaSupervisorSnapshot> =>
			ipcRenderer.invoke('pianola:set-reader', setting),
		/** Probe the currently configured turn reader and report latency or error. */
		testReader: (): Promise<PianolaReaderTestResult> => ipcRenderer.invoke('pianola:test-reader'),
		/** Immediately sweep pre-existing idle waiting chats across active driving scopes. */
		sweepWaiting: (): Promise<PianolaSweepResult> => ipcRenderer.invoke('pianola:sweep-waiting'),
		/** Inspect open pull requests and CI checks for driven agents, optionally dispatching fixes. */
		getPrStatus: (options?: { fix?: boolean }): Promise<PianolaPrWatchResult> =>
			ipcRenderer.invoke('pianola:pr-status', options),
		/** Locally merge the exact reviewed commit SHA of an eligible AgentRun (never pushes). */
		mergeReviewed: (runId: string): Promise<MergeReviewedResult> =>
			ipcRenderer.invoke('pianola:merge-reviewed', runId),
		/** What the person dismissed, and when they were last here. */
		getAttention: (): Promise<PianolaAttention> => ipcRenderer.invoke('pianola:get-attention'),
		noteAttention: (change: PianolaAttentionChange): Promise<PianolaAttention> =>
			ipcRenderer.invoke('pianola:note-attention', change),
		/** The command line asks for the page's briefing; answer on the given channel. */
		onBriefingRequest: (callback: (responseChannel: string) => void): (() => void) =>
			subscribeIpc('remote:pianolaBriefing', callback),
		sendBriefing: (responseChannel: string, report: PianolaBriefingReport | null): void =>
			ipcRenderer.send(responseChannel, report),
		/** The approved decision profiles the judge reads. */
		getProfiles: (): Promise<PianolaProfiles> => ipcRenderer.invoke('pianola:get-profiles'),
		/** Pianola's own files that cannot be read right now. */
		getDamagedFiles: (): Promise<PianolaDamagedFile[]> =>
			ipcRenderer.invoke('pianola:get-damaged-files'),
		/** Rename a damaged file, keeping it as a backup next to where it was. */
		setAsideFile: (id: PianolaFileId): Promise<{ backup: string }> =>
			ipcRenderer.invoke('pianola:set-aside-file', id),

		confirmDesktopOwner: (): Promise<void> => ipcRenderer.invoke('pianola:confirm-desktop-owner'),
		/** The Web Login account that may choose watched agents from a browser. Set on the desktop only. */
		getWebOwner: (): Promise<string | null> => ipcRenderer.invoke('pianola:get-web-owner'),
		setWebOwner: (userId: string | null): Promise<void> =>
			ipcRenderer.invoke('pianola:set-web-owner', userId),

		/** Explicit owner accept/edit/reject with optimistic source-evidence validation. */
		reviewSuggestion: (
			review: PianolaSuggestionReview
		): Promise<{
			rules: PianolaRule[];
			suggestions: PianolaSuggestionsFile;
		}> => ipcRenderer.invoke('pianola:review-suggestion', review),

		/** Approve a suggestion: persist a rule and/or a profile draft. Returns updated rules. */
		applySuggestion: (payload: {
			rule?: PianolaRule;
			profile?: { text: string; projectPath?: string };
		}): Promise<{ rules: PianolaRule[] }> =>
			ipcRenderer.invoke('pianola:apply-suggestion', payload),

		/**
		 * Control the desktop supervised daemon (the watchers and orchestrations the
		 * app keeps alive across crashes and restarts). Every channel returns a fresh
		 * snapshot of persisted targets plus their live health.
		 */
		supervisor: {
			/** List persisted supervised targets and their current health. */
			list: (): Promise<PianolaSupervisorSnapshot> => ipcRenderer.invoke('pianola:supervisor-list'),
			/** Register a supervised target (id/createdAt filled in when omitted). */
			add: (target: Partial<PianolaSupervisedTarget>): Promise<PianolaSupervisorSnapshot> =>
				ipcRenderer.invoke('pianola:supervisor-add', target),
			/** Enable or disable a target by id; the daemon reconciles immediately. */
			setEnabled: (id: string, enabled: boolean): Promise<PianolaSupervisorSnapshot> =>
				ipcRenderer.invoke('pianola:supervisor-set-enabled', id, enabled),
			/** Remove a target by id; the daemon stops its child if running. */
			remove: (id: string): Promise<PianolaSupervisorSnapshot> =>
				ipcRenderer.invoke('pianola:supervisor-remove', id),
		},
	};
}

export type PianolaApi = ReturnType<typeof createPianolaApi>;
