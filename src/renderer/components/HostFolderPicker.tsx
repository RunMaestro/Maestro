import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Theme } from '../types';
import { Modal } from './ui/Modal';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import {
	finishHostFolderSelection,
	getHostFolderRequest,
	readHostFolder,
	subscribeHostFolderRequest,
	type HostFolderListing,
	type HostFolderRequest,
} from '../../web-desktop/remote-file-dialog';
import { joinPath } from '../../shared/formatters';
import {
	formatUserFacingBridgeError,
	isBridgeRecoverableReadError,
	isBridgeTransportReady,
	WEB_BRIDGE_STATE_EVENT,
} from '../../shared/bridgeError';

export function HostFolderPicker({ theme }: { theme: Theme }) {
	const pending = useSyncExternalStore(subscribeHostFolderRequest, getHostFolderRequest);
	return pending ? <Picker theme={theme} pending={pending} /> : null;
}

function Picker({ theme, pending }: { theme: Theme; pending: HostFolderRequest }) {
	const [listing, setListing] = useState<HostFolderListing | null>(null);
	const [path, setPath] = useState('');
	const [error, setError] = useState<string | null>(null);
	const [waitingForReconnect, setWaitingForReconnect] = useState(false);
	const [reconnecting, setReconnecting] = useState(false);
	const [loading, setLoading] = useState(true);
	const [filename, setFilename] = useState(pending.saveName ?? '');
	const generation = useRef(0);
	const navAbortRef = useRef<AbortController | null>(null);
	const lastTargetRef = useRef<string | undefined>(undefined);
	const navigate = useCallback(
		async (target?: string) => {
			navAbortRef.current?.abort();
			const controller = new AbortController();
			navAbortRef.current = controller;
			lastTargetRef.current = target;
			const current = ++generation.current;
			setLoading(true);
			setReconnecting(false);
			setWaitingForReconnect(false);
			setError(null);
			try {
				const next = await readHostFolder(pending, target, {
					signal: controller.signal,
					onReconnecting: () => {
						if (generation.current === current) setReconnecting(true);
					},
				});
				if (generation.current !== current) return;
				setListing(next);
				setPath(next.path);
				setReconnecting(false);
				setWaitingForReconnect(false);
			} catch (cause) {
				if (generation.current === current) {
					setListing(null);
					setReconnecting(false);
					const recoverable = isBridgeRecoverableReadError(cause);
					setWaitingForReconnect(recoverable);
					setError(formatUserFacingBridgeError(cause, 'Failed to read host directory.'));
				}
			} finally {
				if (generation.current === current) setLoading(false);
			}
		},
		[pending]
	);
	useEffect(() => {
		void navigate();
		return () => {
			generation.current++;
			navAbortRef.current?.abort();
		};
	}, [navigate]);
	// If a prolonged outage outlasted the inline recovery wait, automatically
	// retry the directory listing the instant the bridge reports connected again.
	useEffect(() => {
		if (!waitingForReconnect) return;
		if (isBridgeTransportReady()) {
			void navigate(lastTargetRef.current);
			return;
		}
		const onBridgeState = () => {
			if (isBridgeTransportReady()) {
				void navigate(lastTargetRef.current);
			}
		};
		window.addEventListener(WEB_BRIDGE_STATE_EVENT, onBridgeState);
		return () => window.removeEventListener(WEB_BRIDGE_STATE_EVENT, onBridgeState);
	}, [waitingForReconnect, navigate]);
	const close = useCallback(() => {
		navAbortRef.current?.abort();
		finishHostFolderSelection(null);
	}, []);
	const choose = async () => {
		if (!listing || loading || error) return;
		navAbortRef.current?.abort();
		const controller = new AbortController();
		navAbortRef.current = controller;
		setLoading(true);
		setReconnecting(false);
		try {
			if (
				pending.saveName !== undefined &&
				(!filename.trim() || /[/\\:\0]/.test(filename) || filename === '.' || filename === '..')
			) {
				throw new Error('Enter a file name, not a path');
			}
			// Recheck existence at acceptance; the host may have moved the directory.
			const selected = await readHostFolder(pending, listing.path, {
				signal: controller.signal,
				onReconnecting: () => setReconnecting(true),
			});
			if (controller.signal.aborted) return;
			finishHostFolderSelection(
				pending.saveName === undefined ? selected.path : joinPath(selected.path, filename)
			);
		} catch (cause) {
			if (controller.signal.aborted) return;
			const recoverable = isBridgeRecoverableReadError(cause);
			setWaitingForReconnect(recoverable);
			setError(formatUserFacingBridgeError(cause, 'Failed to verify host directory.'));
		} finally {
			if (!controller.signal.aborted) {
				setReconnecting(false);
				setLoading(false);
			}
		}
	};
	return (
		<Modal
			theme={theme}
			title={pending.saveName === undefined ? 'Select Host Directory' : 'Save File on Host'}
			subtitle="Browse the filesystem of the connected Maestro host"
			priority={MODAL_PRIORITIES.CONFIRM}
			onClose={close}
			width={640}
			footer={
				<div className="flex justify-end gap-3 p-3">
					<button onClick={close}>Cancel</button>
					<button
						onClick={() => void choose()}
						disabled={!listing || loading || Boolean(error)}
						style={{ color: theme.colors.accent }}
					>
						{pending.saveName === undefined ? 'Select this host directory' : 'Save on host'}
					</button>
				</div>
			}
		>
			<form
				className="flex gap-2 p-3"
				onSubmit={(event) => {
					event.preventDefault();
					void navigate(path);
				}}
			>
				<input
					aria-label="Absolute host directory path"
					value={path}
					onChange={(event) => setPath(event.target.value)}
					className="flex-1 min-w-0 rounded border px-2 py-1"
					style={{
						background: theme.colors.bgMain,
						color: theme.colors.textMain,
						borderColor: theme.colors.border,
					}}
				/>
				<button type="submit" disabled={loading}>
					Go
				</button>
			</form>
			{pending.saveName !== undefined && (
				<label className="block px-3 pb-3">
					File name on host
					<input
						aria-label="File name on host"
						value={filename}
						onChange={(event) => {
							setFilename(event.target.value);
							setError(null);
						}}
						className="w-full rounded border px-2 py-1"
						style={{
							background: theme.colors.bgMain,
							color: theme.colors.textMain,
							borderColor: theme.colors.border,
						}}
					/>
					{pending.filters && (
						<span className="text-xs">
							Formats:{' '}
							{pending.filters
								.map((filter) => filter.extensions.map((extension) => `.${extension}`).join(', '))
								.join('; ')}
						</span>
					)}
				</label>
			)}
			<div className="flex flex-wrap gap-3 px-3 pb-2">
				<button
					disabled={loading || !listing?.parent}
					onClick={() => listing?.parent && void navigate(listing.parent)}
				>
					Parent
				</button>
				<button disabled={loading} onClick={() => void navigate()}>
					Host home
				</button>
				{listing?.roots.map((root) => (
					<button key={root} disabled={loading} onClick={() => void navigate(root)}>
						{root}
					</button>
				))}
			</div>
			{error && (
				<div className="flex items-center justify-between gap-2 px-3 pb-2">
					<p role="alert" className="min-w-0" style={{ color: theme.colors.error }}>
						{error}
					</p>
					{waitingForReconnect && (
						<button
							type="button"
							onClick={() => void navigate(lastTargetRef.current)}
							className="shrink-0 rounded border px-2 py-1 text-xs"
							style={{
								color: theme.colors.accent,
								borderColor: theme.colors.border,
							}}
						>
							Retry
						</button>
					)}
				</div>
			)}
			{loading ? (
				<p role="status" className="p-3">
					{reconnecting ? 'Reconnecting to host...' : 'Reading host directory...'}
				</p>
			) : (
				<div className="overflow-auto max-h-80 p-3" aria-label="Host directories">
					{listing?.entries.map((entry) => (
						<button
							key={entry.path}
							className="truncate block w-full text-left rounded px-2 py-2 hover:bg-white/10"
							title={entry.name}
							onClick={() => void navigate(entry.path)}
						>
							{entry.name}
							{entry.isSymlink ? ' ↗' : ''}
						</button>
					))}
					{listing && listing.entries.length === 0 && <p>No subdirectories</p>}
				</div>
			)}
		</Modal>
	);
}
