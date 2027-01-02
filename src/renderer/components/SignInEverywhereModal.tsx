/**
 * Sign in Everywhere: which provider accounts of this computer each SSH host
 * is signed in to, and one login after another where one is missing.
 *
 * Opening the window asks every host, and a host joins its group when it answers.
 * Each login is the provider's own, run on the host it is for, and nothing is
 * copied between computers. Rules: `src/shared/hostSignIn.ts`. CLI: `maestro-cli account hosts`,
 * `host-add`, `host-remove` and `sign-in`.
 */

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { ExternalLink, KeyRound, RefreshCw } from 'lucide-react';
import type { Theme } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { selectModalData, selectModalOpen, useModalStore } from '../stores/modalStore';
import { useHostSignIn } from '../hooks/agent/useHostSignIn';
import { accountLabel, buildSignInHostRows } from '../utils/signInHostList';
import { signInQueueReducer } from '../utils/signInQueue';
import { openUrl } from '../utils/openUrl';
import { LoginTerminal, loginPtySessionId, type LoginTerminalStatus } from './LoginTerminal';
import { SignInHostList } from './SignInHostList';
import { Modal } from './ui/Modal';
import { HelpHoverIcon } from './ui/HelpHoverIcon';
import { Spinner } from './ui/Spinner';
import { CLAUDE_TOKEN_FILE } from '../../shared/claudeTokenFile';
import {
	buildHostLoginCommand,
	isProviderSignInUrl,
	needsHostSignIn,
	signInTargetKey,
	type SignInAccount,
	type SignInTarget,
} from '../../shared/hostSignIn';

/** A login URL arrives in pieces. Open it once it has stopped growing. */
const LOGIN_URL_SETTLE_MS = 600;
const BUTTON_CLASS =
	'inline-flex items-center gap-1.5 px-3 py-1 rounded border text-xs whitespace-nowrap transition-colors hover:bg-white/5 disabled:opacity-50 disabled:pointer-events-none';

export function SignInEverywhereModalHost({ theme }: { theme: Theme }) {
	const isOpen = useModalStore(selectModalOpen('signInEverywhere'));
	const data = useModalStore(selectModalData('signInEverywhere'));
	if (!isOpen) return null;
	return (
		<SignInEverywhereModal
			theme={theme}
			startRequest={data?.startRequest}
			onClose={() => useModalStore.getState().closeModal('signInEverywhere')}
		/>
	);
}

interface SignInEverywhereModalProps {
	theme: Theme;
	/** Set, and changed, by each `maestro-cli account sign-in`: start the logins that are due. */
	startRequest?: number;
	onClose: () => void;
}

export function SignInEverywhereModal({
	theme,
	startRequest,
	onClose,
}: SignInEverywhereModalProps) {
	const {
		overview,
		statuses,
		checking,
		asking,
		answered,
		problems,
		checkedOnce,
		error,
		check,
		search,
		setTarget,
	} = useHostSignIn();
	const [queue, dispatch] = useReducer(signInQueueReducer, null);
	const [loginUrl, setLoginUrl] = useState<string | null>(null);

	const accounts = overview?.accounts ?? [];
	const hosts = overview?.hosts ?? [];
	const targets = useMemo(() => overview?.targets ?? [], [overview]);
	const due = targets.filter((t) => needsHostSignIn(statuses.get(signInTargetKey(t))?.state));

	const rows = useMemo(
		() => (overview ? buildSignInHostRows(overview, { statuses, asking, answered, problems }) : []),
		[overview, statuses, asking, answered, problems]
	);

	const searching = asking.size > 0;

	const describe = (target: Pick<SignInTarget, 'toolType' | 'account' | 'remoteId'>) =>
		`${accountLabel(target)} on ${hosts.find((h) => h.remoteId === target.remoteId)?.name ?? 'host'}`;

	// A start request waits for the first check, then runs once.
	const handledStartRef = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (startRequest === undefined || handledStartRef.current === startRequest) return;
		if (!checkedOnce || queue) return;
		handledStartRef.current = startRequest;
		dispatch({ type: 'start', targets: due });
	}, [startRequest, checkedOnce, queue, due]);

	const current = queue?.targets[queue.index];
	const attempt = queue?.attempt;
	// One terminal per attempt: a retry must not type into the shell that ended.
	const ptySessionId = useMemo(
		() => (attempt === undefined ? '' : loginPtySessionId('host-sign-in')),
		[attempt]
	);
	const currentAccount: SignInAccount | undefined =
		current &&
		accounts.find((a) => a.toolType === current.toolType && a.account === current.account);
	const commandLine = current
		? buildHostLoginCommand(current, {
				email: currentAccount?.email,
				binaryPath: statuses.get(signInTargetKey(current))?.binaryPath,
			})
		: '';

	useEffect(() => setLoginUrl(null), [ptySessionId]);

	// The page opens by itself once per login, in the browser the user is signed
	// in to: a Maestro browser tab would open behind this window.
	const openedForRef = useRef('');
	useEffect(() => {
		if (!loginUrl || openedForRef.current === ptySessionId) return;
		const timer = setTimeout(() => {
			openedForRef.current = ptySessionId;
			openUrl(`system+${loginUrl}`);
		}, LOGIN_URL_SETTLE_MS);
		return () => clearTimeout(timer);
	}, [loginUrl, ptySessionId]);

	const handleLoginUrl = useCallback(
		(url: string) => {
			if (current && isProviderSignInUrl(current.toolType, url)) setLoginUrl(url);
		},
		[current]
	);

	const handleTerminalStatus = useCallback(
		(status: LoginTerminalStatus, problem: string | null) => {
			if (status === 'failed') {
				dispatch({ type: 'login-failed', problem: problem ?? 'The login could not start.' });
			}
		},
		[]
	);

	const verifying = queue?.phase === 'verifying' ? current : undefined;
	useEffect(() => {
		if (!verifying) return;
		let superseded = false;
		void check([verifying]).then(([status]) => {
			if (!superseded) dispatch({ type: 'verified', status });
		});
		return () => {
			superseded = true;
		};
	}, [verifying, check]);

	const headerActions = (
		<div className="flex items-center gap-2">
			<button
				type="button"
				className={BUTTON_CLASS}
				style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
				disabled={!overview || searching || !!queue || hosts.length === 0 || accounts.length === 0}
				onClick={() => void search()}
			>
				{searching ? <Spinner size={12} decorative /> : <RefreshCw className="w-3 h-3" />}
				<span className="tabular-nums" role="status">
					{searching ? `Asked ${hosts.length - asking.size} of ${hosts.length}` : 'Check Again'}
				</span>
			</button>
			<button
				type="button"
				className={BUTTON_CLASS}
				style={{
					borderColor: theme.colors.accent,
					backgroundColor: theme.colors.accent,
					color: theme.colors.accentForeground,
				}}
				disabled={!!queue || due.length === 0}
				onClick={() => dispatch({ type: 'start', targets: due })}
				data-testid="sign-in-everywhere-start"
			>
				Sign In {due.length}
			</button>
		</div>
	);

	return (
		<Modal
			theme={theme}
			title="Sign in Everywhere"
			headerVariant="surface"
			headerIcon={<KeyRound className="w-5 h-5" style={{ color: theme.colors.accent }} />}
			headerActions={headerActions}
			priority={MODAL_PRIORITIES.SIGN_IN_EVERYWHERE}
			onClose={onClose}
			resizeKey="sign-in-everywhere"
			defaultSize={{ width: 1040, height: 760 }}
			minSize={{ width: 560, height: 420 }}
			contentClassName="flex-1 min-h-0 flex flex-col gap-3 p-4 select-none"
			testId="sign-in-everywhere-modal"
		>
			<div
				className="flex items-start gap-1 text-xs shrink-0"
				style={{ color: theme.colors.textDim }}
			>
				<p>
					Accounts a host already has turn on by themselves. Turn on any other with +. Each host
					signs in for itself and keeps its own login; nothing is copied between computers. Hosts
					linked without SSH sign in on their own screen.
				</p>
				<HelpHoverIcon
					theme={theme}
					ariaLabel="Fewer Claude logins on many hosts"
					iconClassName="w-3.5 h-3.5"
					label={
						<>
							<strong>Many hosts?</strong> Run <code>claude setup-token</code> once a year for each
							Claude account and keep the tokens in <code>{CLAUDE_TOKEN_FILE}</code> on each host,
							one <code>.claude-work=token</code> line per account, readable only by you. Agents
							there use them with no login. Maestro never sees or copies a token.
						</>
					}
				/>
			</div>
			{error && (
				<p className="text-xs shrink-0 select-text" style={{ color: theme.colors.error }}>
					{error}
				</p>
			)}

			<div
				className={`overflow-auto scrollbar-thin rounded border ${queue ? 'max-h-[40%] shrink-0' : 'flex-1 min-h-0'}`}
				style={{ borderColor: theme.colors.border }}
			>
				{!overview ? (
					<div className="flex justify-center py-12">{!error && <Spinner size={18} />}</div>
				) : hosts.length === 0 || accounts.length === 0 ? (
					<p className="py-12 text-center text-sm" style={{ color: theme.colors.textDim }}>
						{hosts.length === 0
							? 'No SSH remotes. Add one in Settings, SSH Hosts.'
							: 'No Claude Code, Codex or Antigravity account on this computer.'}
					</p>
				) : (
					<SignInHostList
						theme={theme}
						rows={rows}
						asking={asking}
						checking={checking}
						busy={!!queue}
						onSignIn={(asked) => dispatch({ type: 'start', targets: asked })}
						onSetTarget={(target, included) => void setTarget(target, included)}
					/>
				)}
			</div>

			{queue && current && (
				<div className="flex-1 min-h-0 flex flex-col gap-2" data-testid="sign-in-everywhere-login">
					<div className="flex items-center gap-2 shrink-0 text-sm">
						<span
							className="min-w-0 truncate select-text"
							style={{ color: theme.colors.textMain }}
							title={currentAccount?.email}
						>
							{queue.index + 1} of {queue.targets.length}: {describe(current)}
							{currentAccount?.email ? `, as ${currentAccount.email}` : ''}
						</span>
						<div className="ml-auto flex items-center gap-2 shrink-0">
							{loginUrl && queue.phase === 'signing-in' && (
								<button
									type="button"
									className={BUTTON_CLASS}
									style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
									onClick={() => openUrl(`system+${loginUrl}`)}
								>
									<ExternalLink className="w-3 h-3" />
									Open Sign-In Page
								</button>
							)}
							{queue.phase === 'stuck' && (
								<button
									type="button"
									className={BUTTON_CLASS}
									style={{ borderColor: theme.colors.accent, color: theme.colors.accent }}
									onClick={() => dispatch({ type: 'retry' })}
								>
									Retry
								</button>
							)}
							<button
								type="button"
								className={BUTTON_CLASS}
								style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
								onClick={() => dispatch({ type: 'skip' })}
							>
								Skip
							</button>
							<button
								type="button"
								className={BUTTON_CLASS}
								style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
								onClick={() => dispatch({ type: 'stop' })}
							>
								Stop
							</button>
						</div>
					</div>
					{queue.phase !== 'signing-in' && (
						<p
							className="text-xs shrink-0 select-text"
							style={{
								color: queue.phase === 'stuck' ? theme.colors.warning : theme.colors.textDim,
							}}
						>
							{queue.phase === 'stuck'
								? queue.problem
								: 'Asking the host whether it is signed in...'}
						</p>
					)}
					<LoginTerminal
						key={ptySessionId}
						theme={theme}
						ptySessionId={ptySessionId}
						commandLine={commandLine}
						spawn={{
							sshConfig: { enabled: true, remoteId: current.remoteId },
							// This computer's account variables must not follow the login there.
							omitLocalEnv: true,
						}}
						onStatusChange={handleTerminalStatus}
						onExit={(exitCode) => dispatch({ type: 'login-ended', exitCode })}
						onLoginUrl={handleLoginUrl}
						testIdPrefix="host-sign-in"
					/>
				</div>
			)}
		</Modal>
	);
}
