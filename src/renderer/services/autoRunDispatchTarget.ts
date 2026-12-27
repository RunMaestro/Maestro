/**
 * Which agent an Auto Run executes in.
 *
 * A run launched "in a worktree" does not run in the agent that launched it:
 * it runs in a worktree agent that is either already open, already on disk but
 * closed, or not created yet. Working that out is the same job wherever the
 * launch comes from - the Auto Run window's Go button, `maestro-cli auto-run
 * --worktree`, or a Cue subscription firing a scheduled run - so it lives here
 * once. Before this module the Go button handled all three modes while the
 * remote launch path handled `create-new` only, which is why a scheduled run
 * could not target a worktree at all.
 *
 * A module function rather than a hook: the remote launch path is an event
 * listener and the scheduled one has no component behind it.
 */

import type { BatchRunConfig, Session } from '../types';
import { notifyToast } from '../stores/notificationStore';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';
import { captureException } from '../utils/sentry';
import { getBasename } from '../../shared/formatters';
import {
	isPairedStationSession,
	PAIRED_STATION_LOCAL_OP_UNAVAILABLE,
} from '../utils/sessionHelpers';
import { spawnWorktreeAgentAndDispatch } from '../utils/worktreeSpawn';
import { moveAgentToHost, notifyMovedToHost } from './agentLift';
import { hostedTargetOf } from './hostedTurns';
import { actOnMirroredAgentQuietly } from './peerMirror';

export type AutoRunDispatchTarget =
	| { ok: true; sessionId: string }
	| {
			ok: false;
			/**
			 * `target-missing` and `target-busy` are about an `existing-open`
			 * target and are NOT announced here: the Go button falls back or asks
			 * the user to retry, while a scheduled run fails and is kept, so the
			 * wording is the caller's. `spawn-failed` and `host-failed` (the worktree
			 * agent is there, but its host would not take it) have already raised
			 * their toast.
			 */
			reason: 'target-missing' | 'target-busy' | 'spawn-failed' | 'host-failed';
			message: string;
	  };

function isInFlight(session: Session): boolean {
	return session.state === 'busy' || session.state === 'connecting';
}

const currentSession = (id: string): Session | undefined =>
	selectSessionById(id)(useSessionStore.getState());

/**
 * Make sure a worktree agent of a hosted agent runs on that host too, with the documents of the
 * agent that launched the run. Returns why it cannot (already shown as a toast), or undefined.
 *
 * The worktree agent is built over the SSH remote, like any worktree agent, and moved to the host
 * the way Move to Host moves one. Its documents are in the launching agent's folder, outside the
 * worktree, and a move leaves such a folder behind, so the host is told it here.
 */
async function hostWorktreeAgent(
	sessionId: string,
	launchingSession: Session,
	config: BatchRunConfig
): Promise<string | undefined> {
	const failed = (message: string): string => {
		notifyToast({
			color: 'red',
			title: 'Auto Run not started',
			message,
			project: launchingSession.name,
			sessionId,
			flashWhenToastsOff: true,
		});
		return message;
	};
	const name = currentSession(sessionId)?.name ?? 'The worktree agent';
	if (!hostedTargetOf(currentSession(sessionId))) {
		const moved = await moveAgentToHost(sessionId, false);
		if (!moved.ok) {
			return failed(
				`"${name}" could not move to the host of "${launchingSession.name}": ${moved.error} Move it to the host (right-click it), then run again.`
			);
		}
		notifyMovedToHost(moved.result, { popup: false });
		const { withheld } = moved.result.plan.env;
		if (withheld.length > 0) {
			notifyToast({
				color: 'yellow',
				title: `"${name}" runs without some variables`,
				message: `Secret variables stay on this computer: ${withheld.join(', ')}. Set them on the agent if the run needs them.`,
				sessionId,
			});
		}
	}
	const agent = currentSession(sessionId);
	const target = hostedTargetOf(agent);
	if (!agent || !target) return failed(`"${name}" did not reach its host. Try again.`);
	const folder = launchingSession.autoRunFolderPath;
	// A worktree agent that has a folder of its own keeps it: the host refuses the run and says so.
	const inheritsFolder = !!folder && agent.autoRunFolderPath === folder;
	if (config.goalConfig || !inheritsFolder || target.agent?.autoRunFolderPath === folder) {
		return undefined;
	}
	const answer = await actOnMirroredAgentQuietly(target.address ?? target.peerId, target.agentId, {
		kind: 'update-agent',
		patch: { autoRunFolderPath: folder },
	});
	return 'error' in answer
		? failed(`The host of "${name}" could not open the Auto Run folder ${folder}. ${answer.error}`)
		: undefined;
}

/**
 * Resolve `config.worktreeTarget` to the agent the run should execute in,
 * creating the worktree and its agent when the target asks for that. The run of
 * a hosted agent stays on its host: a worktree agent opened for it moves there first.
 *
 * `launchingSession` is the agent the run was launched FROM - the one whose
 * Auto Run folder holds the documents. With no worktree target it is also
 * where the run executes.
 *
 * Mutates `config.worktree` when the target asks for a pull request, because
 * the path and branch a PR needs are only known once the worktree is resolved
 * (a sanitized branch name, or the path `git worktree add` reported for a
 * branch that was already attached somewhere else).
 */
export async function resolveAutoRunDispatchTarget(
	launchingSession: Session,
	config: BatchRunConfig
): Promise<AutoRunDispatchTarget> {
	const target = config.worktreeTarget;
	if (!target) return { ok: true, sessionId: launchingSession.id };

	if (isPairedStationSession(launchingSession)) {
		notifyToast({
			color: 'orange',
			title: 'Unavailable for paired station',
			message: PAIRED_STATION_LOCAL_OP_UNAVAILABLE,
			project: launchingSession.name,
			sessionId: launchingSession.id,
		});
		return {
			ok: false,
			reason: 'spawn-failed',
			message: PAIRED_STATION_LOCAL_OP_UNAVAILABLE,
		};
	}

	if (target.mode === 'existing-open') {
		const targetSession = target.sessionId
			? selectSessionById(target.sessionId)(useSessionStore.getState())
			: undefined;
		if (!targetSession) {
			return {
				ok: false,
				reason: 'target-missing',
				message: `worktree agent ${target.sessionId ?? '(none)'} no longer exists`,
			};
		}
		if (isInFlight(targetSession)) {
			return {
				ok: false,
				reason: 'target-busy',
				message: `worktree agent "${targetSession.name}" is busy`,
			};
		}
		// `spawnWorktreeAgentAndDispatch` fills this in for the other two modes;
		// an open worktree never goes through it.
		if (target.createPROnCompletion) {
			config.worktree = {
				enabled: true,
				path: targetSession.cwd,
				branchName: targetSession.worktreeBranch || getBasename(targetSession.cwd) || 'worktree',
				createPROnCompletion: true,
				prTargetBranch: target.baseBranch || 'main',
			};
		}
		if (hostedTargetOf(targetSession)) {
			const problem = await hostWorktreeAgent(targetSession.id, launchingSession, config);
			if (problem) return { ok: false, reason: 'host-failed', message: problem };
		}
		return { ok: true, sessionId: targetSession.id };
	}

	// create-new / existing-closed. When the launching agent is itself a
	// worktree child, the worktree is created from its PARENT, so the base path
	// and cwd come from the main repository rather than from the child.
	let parentForSpawn = launchingSession;
	if (launchingSession.parentSessionId) {
		const parent = selectSessionById(launchingSession.parentSessionId)(useSessionStore.getState());
		if (parent) parentForSpawn = parent;
	}

	try {
		const sessionId = await spawnWorktreeAgentAndDispatch(parentForSpawn, config);
		// A null return has already explained itself in a toast.
		if (!sessionId) {
			return { ok: false, reason: 'spawn-failed', message: 'Failed to spawn worktree agent' };
		}
		if (hostedTargetOf(launchingSession) || hostedTargetOf(parentForSpawn)) {
			const problem = await hostWorktreeAgent(sessionId, launchingSession, config);
			if (problem) return { ok: false, reason: 'host-failed', message: problem };
		}
		return { ok: true, sessionId };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		captureException(err, {
			extra: {
				operation: 'resolveAutoRunDispatchTarget',
				launchingSessionId: launchingSession.id,
				parentSessionId: parentForSpawn.id,
				worktreeTarget: target,
			},
		});
		notifyToast({ type: 'error', title: 'Worktree Error', message });
		return { ok: false, reason: 'spawn-failed', message };
	}
}
