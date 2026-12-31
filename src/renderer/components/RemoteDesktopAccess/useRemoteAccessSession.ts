import { useCallback, useEffect, useRef, useState } from 'react';
import type {
	RemoteAccessAction,
	RemoteAccessPayload,
	RemoteAccessState,
} from '../../../shared/remoteDesktopAccess';
import { createKeyedWriteQueue } from '../../../shared/keyedWriteQueue';
import { ipcErrorMessage } from '../../../shared/serializeError';

const POLL_MS = 1000;

/**
 * Attach and detach run in the order the modal asked for them. A modal closed
 * before its attach landed would otherwise detach first and stay attached, and
 * temporary HTTPS access would then outlive the last open modal.
 */
const attachQueue = createKeyedWriteQueue();
const inOrder = <T>(run: () => Promise<T>) => attachQueue.enqueue('remote-access', run);

export type RunRemoteAccessAction = (
	action: RemoteAccessAction,
	payload?: RemoteAccessPayload
) => Promise<boolean>;

export interface RemoteAccessSession {
	/** `null` until main answers the first time. */
	state: RemoteAccessState | null;
	error: string;
	/** An action is running, so every control that changes access is off. */
	pending: boolean;
	/** Resolves `true` when the action succeeded. A second one while busy is refused. */
	run: RunRemoteAccessAction;
}

/** Attach this window to the host's access controls for as long as the caller is mounted. */
export function useRemoteAccessSession(): RemoteAccessSession {
	const [state, setState] = useState<RemoteAccessState | null>(null);
	const [error, setError] = useState('');
	/** Why main cannot be read. Kept apart from a failed action's error, which must outlast the next poll. */
	const [readError, setReadError] = useState('');
	const [pending, setPending] = useState(false);
	const pendingRef = useRef(false);
	const liveRef = useRef(false);
	const issuedRef = useRef(0);
	const appliedRef = useRef(0);

	// Answers can land out of order. One asked for earlier never replaces one asked for later.
	const read = useCallback(async (request: () => Promise<RemoteAccessState>) => {
		const ticket = ++issuedRef.current;
		const next = await request();
		if (!liveRef.current || ticket < appliedRef.current) return;
		appliedRef.current = ticket;
		setReadError('');
		setState(next);
	}, []);

	useEffect(() => {
		const api = window.maestro.remoteAccess;
		let timer: ReturnType<typeof setInterval> | undefined;
		let disposed = false;
		let polling = false;
		liveRef.current = true;

		const report = (cause: unknown) => {
			if (disposed) return;
			setReadError(ipcErrorMessage(cause, 'Could not open Remote Desktop Access.'));
		};
		const poll = async () => {
			if (polling) return;
			polling = true;
			try {
				await read(() => api.action('state'));
			} catch (cause) {
				report(cause);
			} finally {
				polling = false;
			}
		};
		read(() => inOrder(() => api.open())).then(() => {
			if (!disposed) timer = setInterval(() => void poll(), POLL_MS);
		}, report);

		return () => {
			disposed = true;
			liveRef.current = false;
			clearInterval(timer);
			// Nothing is left to show a failure on, and main drops a window that goes away.
			void inOrder(() => api.close()).catch(() => {});
		};
	}, [read]);

	const run = useCallback<RunRemoteAccessAction>(
		async (action, payload) => {
			if (pendingRef.current) return false;
			pendingRef.current = true;
			setPending(true);
			setError('');
			try {
				await read(() => window.maestro.remoteAccess.action(action, payload));
				return true;
			} catch (cause) {
				setError(ipcErrorMessage(cause, 'That did not work. Try again.'));
				return false;
			} finally {
				pendingRef.current = false;
				setPending(false);
			}
		},
		[read]
	);

	return { state, error: error || readError || state?.error || '', pending, run };
}
