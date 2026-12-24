/**
 * Move to Host (Federation lift, FED-SSH-06): what a window does to lift a local SSH agent onto the
 * `maestro-cli host` on its remote, and to follow a lifted agent's pointer.
 *
 * The lift itself runs in main (`window.maestro.federation.lift` -> `src/main/federation/lift.ts`),
 * through `runLift()`, the function `maestro-cli lift` runs. Main reads the agent from the stored
 * list, so this window flushes its pending writes first: the plan then lists the tabs and queue the
 * person sees. The pointer comes back through this window's own `remote:updateSessionConfig`
 * handler, the one the CLI's lift reaches too.
 *
 * Move Back from Host is the reverse (`window.maestro.federation.unlift`, `runReturnFromHost()`,
 * the function `maestro-cli unlift` runs): the agent becomes an SSH agent again, with the host's
 * tabs merged in, and automatic moves leave it here.
 */

import type { DesktopLiftAnswer, DesktopReturnAnswer } from '../../main/federation/lift';
import type {
	DesktopStopHostAnswer,
	DesktopStopHostOptions,
} from '../../main/federation/stop-host';
import type { DesktopHostStatusAnswer } from '../../main/federation/host-status';
import type {
	DesktopSetupHostAnswer,
	DesktopSetupHostOptions,
} from '../../main/federation/setup-host';
import type { LiftResult } from '../../shared/maestro-lib/agents/lift-run';
import { FEDERATION_NOT_RUNNING_MESSAGE } from '../../shared/federationCommands';
import { federationFieldFor, isFederationRemote } from '../../shared/federationRemote';
import { openConfirmModal, useModalStore } from '../stores/modalStore';
import { notifyToast } from '../stores/notificationStore';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import { ipcCache } from './ipcWrapper';
import { ipcErrorMessage } from '../utils/ipcErrorMessage';
import { movedToHostToastText } from '../utils/movedToHost';
import { flushSessionPersistenceNow } from './sessionPersistenceFlush';

/**
 * Open the Move to Host modal for one agent (Left Bar right-click, command palette). The same
 * modal sets a host up first when the agent's remote runs none yet.
 */
export function requestMoveToHost(sessionId: string): void {
	useModalStore.getState().openModal('moveToHost', { sessionId });
}

async function callLift(
	sessionId: string,
	options: { dryRun: boolean; withEnv: boolean }
): Promise<DesktopLiftAnswer> {
	const api = window.maestro?.federation;
	if (!api)
		return { ok: false, code: 'FEDERATION_NOT_RUNNING', error: FEDERATION_NOT_RUNNING_MESSAGE };
	try {
		await flushSessionPersistenceNow();
		return await api.lift(sessionId, options);
	} catch (error) {
		return { ok: false, code: 'LIFT_FAILED', error: ipcErrorMessage(error) };
	}
}

/**
 * Install this app's maestro-cli on an SSH remote (or upgrade it), start the host there, and
 * reload the peer: Move to Host's setup step, and the peer menu's Start Host. Main runs the
 * same `setupRemoteHost()` as `maestro-cli remote-host install --start`. A failure is a red toast
 * as well as the answer, so a caller that only fires it still tells the person.
 */
export async function setupRemoteHostFromWindow(
	remoteId: string,
	options: DesktopSetupHostOptions = {},
	{ toastOnError = true }: { toastOnError?: boolean } = {}
): Promise<DesktopSetupHostAnswer> {
	const api = window.maestro?.federation;
	let answer: DesktopSetupHostAnswer;
	if (!api) {
		answer = { ok: false, code: 'FEDERATION_NOT_RUNNING', error: FEDERATION_NOT_RUNNING_MESSAGE };
	} else {
		try {
			answer = await api.setupHost(remoteId, options);
		} catch (error) {
			answer = { ok: false, code: 'SETUP_FAILED', error: ipcErrorMessage(error) };
		}
	}
	if (!answer.ok && toastOnError) {
		notifyToast({ color: 'red', title: 'Could not set up the host', message: answer.error });
	}
	return answer;
}

/**
 * Move to Host's Set Up Host on a remote whose hosting is off. Asking to set a host up is the
 * opt-in, so this turns on exactly what the setup needs: hosted agents app-wide (Settings > SSH
 * Hosts > Run hosted agents on their host, `maestro-cli settings set federationHostedAgents true`)
 * and the remote itself (`maestro-cli update-ssh-remote <id> --enabled true --federation on`).
 * Both writes are awaited, so main runs the peer mirror and reads the remote as on before the setup
 * that follows reaches it. Automatic moves stay as they are.
 */
export async function turnOnHostingForRemote(
	remoteId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
	try {
		const settings = useSettingsStore.getState();
		if (!settings.federationHostedAgents) await settings.setFederationHostedAgents(true);
		const listed = await window.maestro.sshRemote.getConfigs();
		const remote = listed.success ? listed.configs?.find((r) => r.id === remoteId) : undefined;
		if (!remote) return { ok: false, error: listed.error ?? 'SSH remote not found' };
		if (remote.enabled && isFederationRemote(remote)) return { ok: true };
		const saved = await window.maestro.sshRemote.saveConfig({
			...remote,
			enabled: true,
			federation: federationFieldFor(true),
		});
		if (!saved.success) return { ok: false, error: saved.error ?? 'Could not save the SSH remote' };
		ipcCache.invalidate('ssh-configs');
		return { ok: true };
	} catch (error) {
		return { ok: false, error: ipcErrorMessage(error) };
	}
}

/**
 * Edit Agent > SSH > Hosted agent: whether the SSH remote's Maestro is installed, running, and new
 * enough for hosted agents. Main runs the same check as `maestro-cli remote-host status`; it reads
 * only, needs no peer mirror, and never dials a disabled or opted-out remote.
 */
export async function checkRemoteHost(remoteId: string): Promise<DesktopHostStatusAnswer> {
	const api = window.maestro?.federation;
	if (!api) {
		return { ok: false, code: 'FEDERATION_NOT_RUNNING', error: FEDERATION_NOT_RUNNING_MESSAGE };
	}
	try {
		return await api.hostStatus(remoteId);
	} catch (error) {
		return { ok: false, code: 'HOST_STATUS_FAILED', error: ipcErrorMessage(error) };
	}
}

/**
 * Settings > SSH Hosts Stop Host and Remove Host (`uninstall`): main runs the same
 * `stopRemoteHost()` as `maestro-cli remote-host stop` / `uninstall`. Works with hosting off: it
 * needs no peer mirror. The answer carries the message the row shows.
 */
export async function stopRemoteHostFromWindow(
	remoteId: string,
	options: DesktopStopHostOptions = {}
): Promise<DesktopStopHostAnswer> {
	const api = window.maestro?.federation;
	if (!api) {
		return { ok: false, code: 'FEDERATION_NOT_RUNNING', error: FEDERATION_NOT_RUNNING_MESSAGE };
	}
	try {
		return await api.stopHost(remoteId, options);
	} catch (error) {
		return { ok: false, code: 'STOP_FAILED', error: ipcErrorMessage(error) };
	}
}

/** The peer menu's Start Host: set up the host on a peer that is down, with a toast either way. */
export async function startPeerHost(remoteId: string, peerName: string): Promise<boolean> {
	notifyToast({
		color: 'yellow',
		title: `Starting the host on ${peerName}`,
		message: 'Maestro installs or upgrades maestro-cli there first when it needs to.',
	});
	const answer = await setupRemoteHostFromWindow(remoteId);
	if (answer.ok) {
		notifyToast({
			color: answer.reconnectError ? 'yellow' : 'green',
			title: `Host running on ${peerName}`,
			message: answer.reconnectError ?? 'Its agents show in the Left Bar.',
		});
	}
	return answer.ok;
}

/** The plan `maestro-cli lift --dry-run` prints. Nothing moves. */
export function planMoveToHost(sessionId: string, withEnv: boolean): Promise<DesktopLiftAnswer> {
	return callLift(sessionId, { dryRun: true, withEnv });
}

/** Lift the agent. The caller shows the outcome, and records a success with {@link notifyMovedToHost}. */
export function moveAgentToHost(sessionId: string, withEnv: boolean): Promise<DesktopLiftAnswer> {
	return callLift(sessionId, { dryRun: false, withEnv });
}

/**
 * Record a finished move in the notification history. With `popup`, also show it as toasts: the
 * Move to Host window was closed while the agent moved, so its success page never showed.
 */
export function notifyMovedToHost(result: LiftResult, { popup }: { popup: boolean }): void {
	for (const notice of result.notices ?? []) {
		notifyToast({
			color: 'yellow',
			title: 'Moved to host',
			message: notice,
			historyOnly: !popup,
		});
	}
	notifyToast({
		color: 'green',
		title: `Moved "${result.plan.agent.name}" to its host`,
		message: movedToHostToastText(result.plan.remote.name),
		historyOnly: !popup,
		flashWhenToastsOff: true,
	});
}

async function callUnlift(
	sessionId: string,
	options: { offline: boolean }
): Promise<DesktopReturnAnswer> {
	const api = window.maestro?.federation;
	if (!api?.unlift)
		return { ok: false, code: 'FEDERATION_NOT_RUNNING', error: FEDERATION_NOT_RUNNING_MESSAGE };
	try {
		await flushSessionPersistenceNow();
		return await api.unlift(sessionId, options);
	} catch (error) {
		return { ok: false, code: 'RETURN_FAILED', error: ipcErrorMessage(error) };
	}
}

/** Toast the outcome of a Move Back. */
function reportUnlift(answer: DesktopReturnAnswer): void {
	if (!answer.ok) {
		notifyToast({ color: 'red', title: 'Not moved back', message: answer.error });
		return;
	}
	for (const notice of answer.result.notices ?? []) {
		notifyToast({ color: 'yellow', title: 'Moved back from host', message: notice });
	}
	const { result } = answer;
	notifyToast({
		color: 'green',
		title: `"${result.agent.name}" is an SSH agent again`,
		message:
			result.tabs > 0
				? `${result.tabs} tab(s) came back from ${result.from}${result.newTabs > 0 ? `, ${result.newTabs} of them new` : ''}. Automatic moves leave it here.`
				: 'Automatic moves leave it here.',
	});
}

/**
 * The second confirm a refused Move Back offers, to move the agent back with only this machine's
 * copy, or undefined when the refusal is one an offline return cannot help. Offered when the host
 * cannot be reached, reports a turn running (a host that kept a finished turn's `busy`, which no
 * Stop from here can clear), or answered but could not hand its tabs over (a host window that
 * stopped answering). The come-home job offers the same fallback (`come-home.ts`); in each case
 * the host copy is kept and finished at a later launch, once the host answers.
 */
export function offlineMoveBackPrompt(
	answer: { code: string; error: string },
	agentName: string,
	peerName: string
): string | undefined {
	const kept = `Conversations started on ${peerName} after the move stay there, and its copy there is not removed: Maestro brings home what it wrote at a later launch, once ${peerName} answers.`;
	switch (answer.code) {
		case 'PEER_NOT_CONNECTED':
			return `${peerName} cannot be reached. Move "${agentName}" back anyway, with only this machine's copy? ${kept}`;
		case 'RETURN_BUSY':
			return `${answer.error} If that turn already ended and ${peerName} still reports it, move "${agentName}" back now, with only this machine's copy? Nothing on ${peerName} is stopped. ${kept}`;
		case 'LIFT_HOST_FAILED':
			return `${peerName} could not hand "${agentName}" over: ${answer.error} Move it back anyway, with only this machine's copy? ${kept}`;
		default:
			return undefined;
	}
}

/**
 * Move Back from Host (Left Bar right-click, command palette): confirm, then make the hosted
 * agent an SSH agent again. When its host cannot hand it over (`offlineMoveBackPrompt()`), a
 * second confirm offers to move it back with only this machine's copy.
 */
export function requestMoveBackFromHost(
	sessionId: string,
	agentName: string,
	peerName: string
): void {
	const pointer = selectSessionById(sessionId)(useSessionStore.getState())?.liftedTo;
	const others = pointer?.added
		? ` This computer only added it: other computers that use "${agentName}" on ${peerName} lose it.`
		: '';
	openConfirmModal(
		`Move "${agentName}" back from ${peerName}? It becomes an SSH agent again: its conversations on ${peerName} come back as tabs here, its copy on ${peerName} is removed, and automatic moves leave it here.${others}`,
		() => {
			void (async () => {
				const answer = await callUnlift(sessionId, { offline: false });
				const fallback = answer.ok ? undefined : offlineMoveBackPrompt(answer, agentName, peerName);
				if (fallback) {
					openConfirmModal(fallback, () => {
						void callUnlift(sessionId, { offline: true }).then(reportUnlift);
					});
					return;
				}
				reportUnlift(answer);
			})();
		}
	);
}
