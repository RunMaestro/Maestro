/**
 * Remote Desktop Access: the host owner's side of pairing.
 *
 * It lets another Maestro ask for control of this computer, shows the code, and
 * takes the final yes. Main owns the access; this modal is its screen. Closing
 * it ends temporary HTTPS access, and leaves the other transports on.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Laptop } from 'lucide-react';
import type { RemoteAccessState } from '../../../shared/remoteDesktopAccess';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useModalStore } from '../../stores/modalStore';
import type { Theme } from '../../types';
import { Modal } from '../ui/Modal';
import { ModalBackButton } from '../ui/ModalBackButton';
import { Spinner } from '../ui/Spinner';
import { AccessStep } from './AccessStep';
import {
	activeTransport,
	isOpenRequest,
	isReadyForRequests,
	progressLabel,
	requestAnnouncement,
	selectRequest,
	type AccessTransport,
} from './accessView';
import { HttpsPage } from './HttpsPage';
import { ManagePage } from './ManagePage';
import { ActionButton, Notice, Text } from './parts';
import { RequestStep } from './RequestStep';
import { UpdatesPage } from './UpdatesPage';
import { useRemoteAccessSession, type RunRemoteAccessAction } from './useRemoteAccessSession';
import { WaitingStep } from './WaitingStep';

type Page = 'connect' | 'manage' | 'https' | 'updates';

export function RemoteDesktopAccessModal({ theme }: { theme: Theme }) {
	const closeModal = useModalStore((s) => s.closeModal);
	const close = () => closeModal('remoteDesktopAccess');
	const { state, error, pending, run } = useRemoteAccessSession();
	const [page, setPage] = useState<Page>('connect');
	const [removingId, setRemovingId] = useState<string>();
	const [selectedId, setSelectedId] = useState<string>();
	const handledFocusId = useRef<string>();

	// Before paint: a passive effect would show the access step, then swap it for
	// the request, and a click could land on the step that is about to go.
	useLayoutEffect(() => {
		if (!state) return;
		const next = selectRequest(state, selectedId, handledFocusId.current);
		if (next.focusId) {
			handledFocusId.current = next.focusId;
			setPage('connect');
		}
		if (next.requestId !== selectedId) setSelectedId(next.requestId);
	}, [state, selectedId]);

	const request = state?.requests.find((row) => row.requestId === selectedId);
	const otherRequests =
		state?.requests.filter((row) => isOpenRequest(row) && row.requestId !== selectedId) ?? [];

	const goTo = (next: Page) => {
		setRemovingId(undefined);
		setPage(next);
	};
	const goBack = () => goTo(page === 'manage' ? 'connect' : 'manage');
	const showNextRequest = () => {
		const open = state?.requests.filter(isOpenRequest) ?? [];
		const index = open.findIndex((row) => row.requestId === selectedId);
		setSelectedId(open[(index + 1) % open.length]?.requestId);
	};

	return (
		<Modal
			theme={theme}
			title="Remote Desktop Access"
			priority={MODAL_PRIORITIES.REMOTE_DESKTOP_ACCESS}
			onClose={close}
			onEscape={() => {
				if (removingId) setRemovingId(undefined);
				else if (page !== 'connect') goBack();
				else close();
			}}
			headerIcon={<Laptop className="w-4 h-4" style={{ color: theme.colors.accent }} />}
			width={560}
			resizeKey="remoteDesktopAccess"
			defaultSize={{ width: 560, height: 720 }}
			minSize={{ width: 460, height: 320 }}
			fitContentHeight
			contentClassName="p-5 select-none overflow-y-auto flex-1 min-h-0 space-y-4"
			testId="remote-desktop-access-modal"
			footer={
				<div className="flex items-center justify-between gap-2 w-full">
					<div className="flex items-center gap-2">
						{page !== 'connect' ? (
							<ModalBackButton theme={theme} onBack={goBack} />
						) : (
							state &&
							!(request && isOpenRequest(request)) && (
								<ActionButton theme={theme} onClick={() => goTo('manage')}>
									Manage access
								</ActionButton>
							)
						)}
						{page === 'connect' && otherRequests.length > 0 && (
							<ActionButton theme={theme} onClick={showNextRequest}>
								Next request ({otherRequests.length})
							</ActionButton>
						)}
					</div>
					<ActionButton theme={theme} onClick={close}>
						Close
					</ActionButton>
				</div>
			}
		>
			{error && (
				<div role="alert">
					<Notice theme={theme} color={theme.colors.error}>
						<span className="select-text">{error}</span>
					</Notice>
				</div>
			)}
			{state ? (
				<RemoteAccessPages
					theme={theme}
					state={state}
					pending={pending}
					run={run}
					page={page}
					goTo={goTo}
					requestId={selectedId}
					onDismissRequest={() => setSelectedId(undefined)}
					removingId={removingId}
					onRemovingChange={setRemovingId}
					onDone={close}
				/>
			) : (
				!error && (
					<div className="flex items-center gap-2">
						<Spinner size={16} color={theme.colors.accent} decorative />
						<Text theme={theme} dim>
							Checking this computer...
						</Text>
					</div>
				)
			)}
		</Modal>
	);
}

interface RemoteAccessPagesProps {
	theme: Theme;
	state: RemoteAccessState;
	pending: boolean;
	run: RunRemoteAccessAction;
	page: Page;
	goTo: (page: Page) => void;
	requestId?: string;
	onDismissRequest: () => void;
	removingId?: string;
	onRemovingChange: (id: string | undefined) => void;
	onDone: () => void;
}

function RemoteAccessPages({
	theme,
	state,
	pending,
	run,
	page,
	goTo,
	requestId,
	onDismissRequest,
	removingId,
	onRemovingChange,
	onDone,
}: RemoteAccessPagesProps) {
	const [chosenTransport, setChosenTransport] = useState<AccessTransport>('tailscale');
	const active = activeTransport(state);
	// Turning access off leaves the choice on what was on, not on the default.
	useEffect(() => {
		if (active) setChosenTransport(active);
	}, [active]);
	const transport = active ?? chosenTransport;

	const request =
		page === 'connect' ? state.requests.find((row) => row.requestId === requestId) : undefined;
	const ready = isReadyForRequests(state);
	const announcement = request ? requestAnnouncement(request) : undefined;

	// Each step replaces the one before it, along with the control that had focus.
	// Its heading takes focus, so a key press never lands on a new step's button.
	const step = request
		? `request:${request.requestId}:${request.state}`
		: page === 'connect' && ready
			? 'waiting'
			: page;
	const headingRef = useRef<HTMLHeadingElement>(null);
	const shownStep = useRef(step);
	useEffect(() => {
		if (shownStep.current === step) return;
		shownStep.current = step;
		headingRef.current?.focus();
	}, [step]);

	const shared = { theme, state, pending, run, headingRef };
	return (
		<>
			{page === 'connect' && (
				<Text theme={theme} dim>
					{progressLabel(state, request)}
				</Text>
			)}
			{page === 'manage' ? (
				<ManagePage
					{...shared}
					transport={transport}
					removingId={removingId}
					onRemovingChange={onRemovingChange}
					onOpenHttps={() => goTo('https')}
					onOpenUpdates={() => goTo('updates')}
				/>
			) : page === 'https' ? (
				<HttpsPage {...shared} />
			) : page === 'updates' ? (
				<UpdatesPage {...shared} />
			) : request ? (
				<RequestStep
					key={request.requestId}
					theme={theme}
					request={request}
					pending={pending}
					run={run}
					headingRef={headingRef}
					onDismiss={onDismissRequest}
					onDone={onDone}
				/>
			) : ready ? (
				<WaitingStep {...shared} />
			) : (
				<AccessStep {...shared} transport={transport} onTransportChange={setChosenTransport} />
			)}
			{/* Last, so the hidden line takes no spacing above the step. */}
			<p className="sr-only" role="status">
				{announcement}
			</p>
		</>
	);
}
