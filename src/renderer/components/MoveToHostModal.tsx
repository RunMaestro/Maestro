/**
 * Move to Host (Federation lift, FED-SSH-06): lift a local SSH remote agent onto the
 * `maestro-cli host` on its remote, so its work keeps running with the laptop closed.
 *
 * Opened from the Left Bar's right-click menu or the command palette for an SSH agent whose remote
 * takes part in Federation. Two stages, one modal:
 * 1. Set up, while the remote runs no host: install this app's maestro-cli there
 *    and start the host, the same `setupRemoteHost()` as `maestro-cli remote-host install --start`.
 * 2. Move, once the peer is connected: show the `maestro-cli lift --dry-run` plan, drawn from its
 *    summary (`MoveToHostPlan`, with the CLI text one click away), then run the same lift the CLI
 *    runs. Afterwards the local agent keeps every tab and transcript and shows where it moved, and
 *    the window becomes the success page (`MoveToHostDone`): what moved and what hosting gives.
 *
 * A failure is pinned above the scrolling body, so it shows without a scroll. A host whose Maestro
 * predates `import_agent` (`LIFT_HOST_TOO_OLD`) takes the body over with the steps that fix it.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Copy, Download, RotateCw, ServerCog } from 'lucide-react';
import type { Theme } from '../types';
import type { DesktopLiftAnswer } from '../../main/federation/lift';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { selectModalData, selectModalOpen, useModalStore } from '../stores/modalStore';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';
import {
	moveAgentToHost,
	notifyMovedToHost,
	planMoveToHost,
	setupRemoteHostFromWindow,
	turnOnHostingForRemote,
} from '../services/agentLift';
import { useAgentFederationStatus } from '../hooks/federation/useAgentLift';
import type { AgentFederationStatus } from '../utils/peerMirrorView';
import type { DesktopSetupHostOptions } from '../../main/federation/setup-host';
import { Modal } from './ui/Modal';
import { Spinner } from './ui/Spinner';
import { BundleNotice, BundleOption } from './Bundles/bundleUi';
import { MoveToHostDone, MoveToHostDoneFooter } from './MoveToHostDone';
import { MoveToHostPlan, liftPlanOneLine } from './MoveToHostPlan';
import { LIFT_HOST_TOO_OLD } from '../../shared/federationCommands';
import type { LiftPlanSummary } from '../../shared/maestro-lib/agents/lift-plan';
import type { LiftResult } from '../../shared/maestro-lib/agents/lift-run';
import { safeClipboardWrite } from '../utils/clipboard';
import { flashCopiedToClipboard } from '../utils/flashCopiedToClipboard';

/** Mounts the Move to Host modal from the modal store. */
export function MoveToHostModalHost({ theme }: { theme: Theme }) {
	const open = useModalStore(selectModalOpen('moveToHost'));
	const data = useModalStore(selectModalData('moveToHost'));
	const session = useSessionStore(selectSessionById(data?.sessionId ?? ''));
	const closeModal = useModalStore((s) => s.closeModal);
	const status = useAgentFederationStatus(session ?? null);
	if (!open || !session) return null;
	return (
		<MoveToHostModal
			theme={theme}
			sessionId={session.id}
			agentName={session.name}
			status={status}
			onClose={() => closeModal('moveToHost')}
		/>
	);
}

/** A setup failure the person can fix from here with one more option. */
const SETUP_RETRY: Record<
	string,
	{ label: string; options: DesktopSetupHostOptions; hint: string }
> = {
	'host-running': {
		label: 'Upgrade and Restart Host',
		options: { restart: true },
		hint: 'Stops the host once its work in flight finishes, upgrades it, and starts it again.',
	},
	'broken-cli': {
		label: 'Reinstall maestro-cli',
		options: { force: true },
		hint: "The maestro-cli on the remote no longer runs. Installs Maestro's own copy in ~/.maestro, which takes precedence; a copy Maestro did not install is left on disk.",
	},
	'foreign-cli': {
		label: "Install Maestro's Own Copy",
		options: { force: true },
		hint: 'Leaves the existing install alone and puts a copy in ~/.maestro that takes precedence.',
	},
};

/**
 * The host's Maestro predates `import_agent`: only a newer Maestro on the remote fixes that, so
 * the failure takes the body over with the steps instead of a line under the plan.
 */
function HostTooOldCard({
	theme,
	summary,
	error,
}: {
	theme: Theme;
	summary: LiftPlanSummary;
	error: string;
}) {
	const [planOpen, setPlanOpen] = useState(false);
	const remote = summary.remote.name;
	const Chevron = planOpen ? ChevronDown : ChevronRight;
	const steps = [`Update Maestro.app on ${remote}`, 'Relaunch it', 'Click Retry Move'];
	return (
		<>
			<div
				role="alert"
				className="rounded-lg border p-4 space-y-3"
				style={{
					borderColor: theme.colors.error,
					backgroundColor: `${theme.colors.error}14`,
				}}
				data-testid="move-to-host-too-old"
			>
				<div>
					<div className="text-sm font-semibold" style={{ color: theme.colors.error }}>
						{remote} can&apos;t accept this agent yet
					</div>
					<div className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
						Its Maestro build predates Move to Host. Nothing moved; this agent is unchanged.
					</div>
				</div>
				<ol className="space-y-1.5">
					{steps.map((step, index) => (
						<li
							key={step}
							className="flex items-center gap-2 text-sm"
							style={{ color: theme.colors.textMain }}
						>
							<span
								className="w-5 h-5 shrink-0 rounded-full border flex items-center justify-center text-xs"
								style={{ borderColor: theme.colors.textMain }}
							>
								{index + 1}
							</span>
							{step}
						</li>
					))}
				</ol>
				<div className="text-xs select-text" style={{ color: theme.colors.textDim }}>
					No desktop app runs there? Run{' '}
					<code className="font-mono" style={{ color: theme.colors.textMain }}>
						maestro-cli remote-host install {remote} --restart --force
					</code>{' '}
					on this machine instead.
				</div>
				<details className="text-xs" style={{ color: theme.colors.textDim }}>
					<summary className="cursor-pointer">Full error</summary>
					<div className="mt-1 select-text">{error}</div>
				</details>
			</div>
			<div
				className="rounded-lg border"
				style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgActivity }}
			>
				<button
					type="button"
					onClick={() => setPlanOpen((open) => !open)}
					className="w-full flex items-center gap-2 px-3 py-2 text-left text-xs"
					aria-expanded={planOpen}
					data-testid="move-to-host-plan-fold"
				>
					<Chevron className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.accent }} />
					<span className="font-semibold" style={{ color: theme.colors.textMain }}>
						Plan
					</span>
					<span className="truncate" style={{ color: theme.colors.textDim }}>
						{liftPlanOneLine(summary)}
					</span>
				</button>
				{planOpen && (
					<div className="px-3 pb-3">
						<MoveToHostPlan theme={theme} summary={summary} />
					</div>
				)}
			</div>
		</>
	);
}

export function MoveToHostModal({
	theme,
	sessionId,
	agentName,
	status,
	onClose,
}: {
	theme: Theme;
	sessionId: string;
	agentName: string;
	status: AgentFederationStatus;
	onClose: () => void;
}) {
	const [withEnv, setWithEnv] = useState(false);
	const [plan, setPlan] = useState<DesktopLiftAnswer | null>(null);
	const [lifting, setLifting] = useState(false);
	const [liftError, setLiftError] = useState<{ code: string; error: string } | null>(null);
	// Set once the agent moved. It outranks `status`, which reads `hosted` from then on.
	const [moved, setMoved] = useState<LiftResult | null>(null);
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	const [settingUp, setSettingUp] = useState(false);
	const [setupError, setSetupError] = useState<{ code: string; error: string } | null>(null);
	const [setupNote, setSetupNote] = useState<string | null>(null);
	// Options the person already accepted. A remote can need both (an older host from another
	// install): each retry adds its option to these, so retries never alternate between refusals.
	const [setupOptions, setSetupOptions] = useState<DesktopSetupHostOptions>({});

	const sshStatus = status.kind === 'ssh' ? status : null;
	const hostReady = sshStatus?.hostReady === true;
	const remoteName = sshStatus?.peer?.name ?? "This agent's SSH remote";
	// No mirror entry: hosting is off app-wide or for this remote. Set Up Host turns it on first,
	// since asking for a host is the opt-in.
	const hostingOff = sshStatus !== null && sshStatus.peer === undefined;

	// The plan follows the secret env vars choice, exactly as `--with-env` changes the dry run. It
	// is built once the remote's host is connected; before that the modal is in its setup stage.
	useEffect(() => {
		if (!hostReady) return;
		let cancelled = false;
		setPlan(null);
		void planMoveToHost(sessionId, withEnv).then((answer) => {
			if (!cancelled) setPlan(answer);
		});
		return () => {
			cancelled = true;
		};
	}, [sessionId, withEnv, hostReady]);

	const handleSetUp = useCallback(
		async (options: DesktopSetupHostOptions = {}) => {
			if (!sshStatus) return;
			setSetupOptions(options);
			setSettingUp(true);
			setSetupError(null);
			setSetupNote(null);
			if (sshStatus.peer === undefined) {
				const turnedOn = await turnOnHostingForRemote(sshStatus.remoteId);
				if (!turnedOn.ok) {
					setSettingUp(false);
					setSetupError({ code: 'HOSTING_OFF', error: turnedOn.error });
					return;
				}
			}
			const answer = await setupRemoteHostFromWindow(sshStatus.remoteId, options, {
				toastOnError: false,
			});
			setSettingUp(false);
			if (!answer.ok) {
				setSetupError({ code: answer.code, error: answer.error });
				return;
			}
			if (answer.reconnectError) setSetupNote(answer.reconnectError);
			else if (answer.result.lingerFix) {
				setSetupNote(
					`Lingering is off for the SSH user, so the host may stop when the SSH session ends. Run on the remote: ${answer.result.lingerFix}`
				);
			}
		},
		[sshStatus]
	);

	const handleMove = useCallback(async () => {
		setLifting(true);
		setLiftError(null);
		const answer = await moveAgentToHost(sessionId, withEnv);
		if (answer.ok) notifyMovedToHost(answer.result, { popup: !mountedRef.current });
		setLifting(false);
		if (answer.ok) setMoved(answer.result);
		else setLiftError({ code: answer.code, error: answer.error });
	}, [sessionId, withEnv]);

	const planReady = hostReady && plan?.ok === true;
	const planSummary = plan?.ok ? plan.result.plan : undefined;
	const planText = plan?.ok ? plan.planText : undefined;
	const retry = setupError ? SETUP_RETRY[setupError.code] : undefined;
	const hostTooOld = liftError?.code === LIFT_HOST_TOO_OLD && planSummary !== undefined;

	const handleCopyPlan = useCallback(async () => {
		if (planText && (await safeClipboardWrite(planText)))
			flashCopiedToClipboard('Move to Host plan');
	}, [planText]);

	// Failures sit above the scrolling body, so they show without a scroll however long the plan is.
	let pinnedError: ReactNode = null;
	if (moved) {
		// Nothing to pin: the agent moved.
	} else if (!hostReady && setupError) {
		pinnedError = (
			<BundleNotice theme={theme} tone="error" title="The host is not set up">
				<div className="select-text">{setupError.error}</div>
				{retry && <div className="mt-1">{retry.hint}</div>}
			</BundleNotice>
		);
	} else if (hostReady && plan && !plan.ok) {
		pinnedError = (
			<BundleNotice theme={theme} tone="error" title="This agent cannot move">
				<div>{plan.error}</div>
			</BundleNotice>
		);
	} else if (hostReady && liftError && !hostTooOld) {
		pinnedError = (
			<BundleNotice theme={theme} tone="error" title="The move failed. Nothing moved.">
				<div>{liftError.error}</div>
			</BundleNotice>
		);
	}

	return (
		<Modal
			theme={theme}
			title="Move to Host"
			subtitle={agentName}
			priority={MODAL_PRIORITIES.MOVE_TO_HOST}
			onClose={onClose}
			headerIcon={<ServerCog className="w-4 h-4" style={{ color: theme.colors.accent }} />}
			width={640}
			resizeKey="moveToHost"
			defaultSize={{ width: 640, height: 520 }}
			contentClassName="flex-1 min-h-0 flex flex-col select-none"
			footer={
				moved ? (
					<MoveToHostDoneFooter
						theme={theme}
						sessionId={sessionId}
						agentName={agentName}
						onClose={onClose}
					/>
				) : (
					<div className="flex gap-2 w-full justify-end">
						<button
							type="button"
							onClick={onClose}
							className="px-3 py-1.5 rounded border text-xs hover:bg-white/5 transition-colors"
							style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
						>
							Cancel
						</button>
						{hostReady ? (
							<button
								type="button"
								onClick={handleMove}
								disabled={!planReady || lifting}
								className="flex items-center gap-2 px-3 py-1.5 rounded text-xs font-medium transition-colors disabled:opacity-50"
								style={{
									backgroundColor: theme.colors.accent,
									color: theme.colors.accentForeground,
								}}
							>
								{lifting ? (
									<Spinner size={14} />
								) : liftError ? (
									<RotateCw className="w-3.5 h-3.5" />
								) : (
									<ServerCog className="w-3.5 h-3.5" />
								)}
								{lifting ? 'Moving…' : liftError ? 'Retry Move' : 'Move to Host'}
							</button>
						) : (
							<button
								type="button"
								onClick={() => void handleSetUp({ ...setupOptions, ...retry?.options })}
								disabled={sshStatus === null || settingUp}
								className="flex items-center gap-2 px-3 py-1.5 rounded text-xs font-medium transition-colors disabled:opacity-50"
								style={{
									backgroundColor: theme.colors.accent,
									color: theme.colors.accentForeground,
								}}
								data-testid="move-to-host-setup"
							>
								{settingUp ? <Spinner size={14} /> : <Download className="w-3.5 h-3.5" />}
								{settingUp ? 'Setting up…' : (retry?.label ?? 'Set Up Host')}
							</button>
						)}
					</div>
				)
			}
		>
			{pinnedError && (
				<div className="px-5 pt-4 shrink-0" data-testid="move-to-host-pinned-error">
					{pinnedError}
				</div>
			)}
			<div className="p-5 overflow-y-auto flex-1 min-h-0 space-y-4">
				{moved && <MoveToHostDone theme={theme} result={moved} />}
				{!moved && !hostReady && (
					<>
						<p className="text-xs" style={{ color: theme.colors.textDim }}>
							{remoteName} runs no Maestro host yet. Set Up Host copies this Maestro&apos;s
							maestro-cli there, with Node.js and SQLite for that machine (Linux, macOS, or Windows
							through Git Bash or WSL), into ~/.maestro as your SSH user, and starts the host. Then
							this agent can move onto it. Same as maestro-cli remote-host install --start.
						</p>
						{hostingOff && (
							<p
								className="text-xs"
								style={{ color: theme.colors.textDim }}
								data-testid="move-to-host-hosting-off"
							>
								Hosting is off for this remote. Set Up Host turns on Run hosted agents on their host
								and this remote&apos;s Hosted agents switch first.
							</p>
						)}
						{settingUp && (
							<div
								className="flex items-center gap-2 text-xs"
								style={{ color: theme.colors.textDim }}
								data-testid="move-to-host-setup-running"
							>
								<Spinner size={14} /> Installing and starting the host. A first install downloads
								Node.js and builds SQLite, which can take a few minutes.
							</div>
						)}
					</>
				)}
				{!moved && setupNote && (
					<BundleNotice theme={theme} tone="warning" title="Host started">
						<div className="select-text">{setupNote}</div>
					</BundleNotice>
				)}
				{!moved && hostReady && hostTooOld && planSummary && liftError && (
					<HostTooOldCard theme={theme} summary={planSummary} error={liftError.error} />
				)}
				{!moved && hostReady && !hostTooOld && (
					<>
						<p className="text-xs" style={{ color: theme.colors.textDim }}>
							The agent moves to the maestro-cli host on its SSH remote and keeps running there with
							this machine off. Every tab and transcript stays here too; this copy becomes a
							pointer, and messages to it are refused. Same as maestro-cli lift.
						</p>

						<BundleOption
							theme={theme}
							label="Send secret env vars too"
							hint="--with-env: keys that look like tokens or passwords stay here unless checked"
							checked={withEnv}
							disabled={lifting}
							onChange={setWithEnv}
						/>

						{!plan && (
							<div
								className="flex items-center gap-2 text-xs"
								style={{ color: theme.colors.textDim }}
								data-testid="move-to-host-plan-loading"
							>
								<Spinner size={14} /> Building the plan…
							</div>
						)}
						{planSummary && <MoveToHostPlan theme={theme} summary={planSummary} />}
						{planText && (
							<button
								type="button"
								onClick={() => void handleCopyPlan()}
								className="flex items-center gap-1.5 text-xs hover:underline"
								style={{ color: theme.colors.textDim }}
								data-testid="move-to-host-copy-plan"
							>
								<Copy className="w-3 h-3" /> Copy Plan as Text
							</button>
						)}
					</>
				)}
			</div>
		</Modal>
	);
}
