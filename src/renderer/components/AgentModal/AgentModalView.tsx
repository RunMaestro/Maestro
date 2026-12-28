/**
 * One agent modal: Maestro's frame and banner, the agent's content inside, and
 * the buttons that answer it.
 */

import { useCallback, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { Theme } from '../../types';
import {
	agentModalAsks,
	agentModalFooter,
	type AgentModalAction,
	type AgentModalRecord,
	type AgentModalResponse,
	type AgentModalSize,
} from '../../../shared/agentModal';
import {
	initialFormValues,
	toBlocks,
	validateForm,
	visibleFormValues,
	type BlockFormValues,
} from '../../../shared/blockSpec';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { AGENT_MODAL_ID_ATTRIBUTE, respondToAgentModal } from '../../services/agentModals';
import { useAgentModalStore } from '../../stores/agentModalStore';
import { isImeComposing } from '../../utils/ime';
import { viewportModalSize } from '../../utils/modalSizing';
import { BlockFormContext, BlockView, type BlockForm } from '../BlockView';
import { Modal, MODAL_BUTTON_BASE_CLASS, MODAL_BUTTON_SECONDARY_CLASS } from '../ui/Modal';
import { AgentModalBanner } from './AgentModalBanner';
import {
	AgentModalFrame,
	type AgentModalFrameHandle,
	type AgentModalPageEvent,
} from './AgentModalFrame';

const WIDTHS: Record<Exclude<AgentModalSize, 'full'>, number> = {
	sm: 460,
	md: 660,
	lg: 880,
	xl: 1140,
};

interface AgentModalViewProps {
	theme: Theme;
	modal: AgentModalRecord;
	/** Set aside: kept mounted, off screen. */
	hidden: boolean;
}

export function AgentModalView({ theme, modal, hidden }: AgentModalViewProps) {
	const setAside = useAgentModalStore((s) => s.setAside);
	const frameRef = useRef<AgentModalFrameHandle>(null);
	const cardRef = useCallback(
		(card: HTMLDivElement | null) => card?.setAttribute(AGENT_MODAL_ID_ATTRIBUTE, modal.id),
		[modal.id]
	);
	const { colors } = theme;

	const blocks = useMemo(() => toBlocks(modal.blocks), [modal.blocks]);
	// A reopened form starts from the last answer.
	const [entered, setEntered] = useState(() => (modal.previousValues ?? {}) as BlockFormValues);
	// A field the agent adds in an update starts at its own value. The rest keep what was entered.
	const values = useMemo(() => initialFormValues(blocks, entered), [blocks, entered]);
	const [errors, setErrors] = useState<Record<string, string>>({});
	const [edited, setEdited] = useState(false);
	const [confirmingDiscard, setConfirmingDiscard] = useState(false);
	const [sending, setSending] = useState(false);

	const form = useMemo<BlockForm>(
		() => ({
			values,
			errors,
			menuPriority: MODAL_PRIORITIES.AGENT_MODAL_MENU,
			setValue: (name, value) => {
				setEntered((current) => ({ ...current, [name]: value }));
				setErrors(({ [name]: _fixed, ...rest }) => rest);
				setEdited(true);
			},
		}),
		[values, errors]
	);

	const respond = async (response: AgentModalResponse) => {
		if (sending) return;
		setSending(true);
		// On success the modal is gone, and this component with it.
		if (!(await respondToAgentModal(modal, response))) setSending(false);
	};

	const actions = agentModalFooter(modal);
	const primary = actions.find((action) => action.tone === 'primary') ?? actions[0];

	const press = (action: AgentModalAction) => {
		// A neutral button ("Skip", "Not now") must work on an unfinished form.
		const validate = action.tone !== 'neutral';
		if (modal.mode === 'html') {
			frameRef.current?.requestSubmit(action.id, validate);
			return;
		}
		const problems = validate ? validateForm(blocks, values) : {};
		setErrors(problems);
		if (Object.keys(problems).length > 0) return;
		void respond({ kind: 'submit', action: action.id, values: visibleFormValues(blocks, values) });
	};

	const dismiss = () => void respond({ kind: 'dismiss' });
	/** Escape and the ESC pill. The first one does not throw away what was entered. */
	const requestClose = () => {
		if (confirmingDiscard) setConfirmingDiscard(false);
		else if (edited && agentModalAsks(modal)) setConfirmingDiscard(true);
		else dismiss();
	};

	const handlePageEvent = (event: AgentModalPageEvent) => {
		if (event.kind === 'submit') {
			void respond({ ...event, action: event.action ?? primary?.id });
		} else if (event.kind === 'edited') setEdited(true);
		else if (event.kind === 'escape') requestClose();
		else dismiss();
	};

	const handleKeyDown = (e: KeyboardEvent) => {
		if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || isImeComposing(e)) return;
		if (!primary || confirmingDiscard) return;
		e.preventDefault();
		press(primary);
	};

	const fill = modal.size === 'full';
	const footer = confirmingDiscard ? (
		<div role="alertdialog" aria-label="Discard your answers?" className="contents">
			<span className="mr-auto self-center text-sm" style={{ color: colors.textMain }}>
				Discard what you entered?
			</span>
			<button
				type="button"
				autoFocus
				className={MODAL_BUTTON_SECONDARY_CLASS}
				style={{ borderColor: colors.border, color: colors.textMain }}
				onClick={() => setConfirmingDiscard(false)}
			>
				Keep editing
			</button>
			<button
				type="button"
				className={MODAL_BUTTON_SECONDARY_CLASS}
				style={{ borderColor: colors.error, color: colors.error }}
				onClick={dismiss}
			>
				Discard
			</button>
		</div>
	) : (
		actions.length > 0 &&
		// The primary button sits last, at the right edge, as in every Maestro modal.
		[...actions.filter((action) => action !== primary), ...(primary ? [primary] : [])].map(
			(action) => (
				<button
					key={action.id}
					type="button"
					disabled={sending}
					onClick={() => press(action)}
					className={`${
						action.tone === 'primary' ? MODAL_BUTTON_BASE_CLASS : MODAL_BUTTON_SECONDARY_CLASS
					} max-w-[16rem] truncate whitespace-nowrap font-medium disabled:opacity-50`}
					style={
						action.tone === 'primary'
							? { backgroundColor: colors.accent, color: colors.accentForeground }
							: action.tone === 'danger'
								? { borderColor: colors.error, color: colors.error }
								: { borderColor: colors.border, color: colors.textMain }
					}
				>
					{action.label}
				</button>
			)
		)
	);

	return (
		<Modal
			theme={theme}
			title={modal.title}
			priority={MODAL_PRIORITIES.AGENT_MODAL}
			onClose={requestClose}
			hidden={hidden}
			portal
			phoneFullscreen
			resizeKey={`agent-modal-${modal.size}`}
			defaultSize={
				modal.size === 'full'
					? viewportModalSize({ width: 0.9, height: 0.9 })
					: { width: WIDTHS[modal.size], height: viewportModalSize({ height: 0.85 }).height }
			}
			fitContentHeight={!fill}
			cardRef={cardRef}
			// One border on every agent modal, and on nothing else in the app.
			cardClassName="!border-2 !border-[var(--accent-color)]"
			customHeader={
				<AgentModalBanner
					theme={theme}
					modal={modal}
					onSetAside={setAside}
					onClose={requestClose}
				/>
			}
			contentClassName={`flex-1 min-h-0 overflow-y-auto select-text ${
				modal.mode === 'blocks' ? 'px-6 pt-5 pb-6 agent-modal-blocks' : ''
			}`}
			footer={footer}
			onKeyDown={handleKeyDown}
			testId="agent-modal"
		>
			{modal.mode === 'html' ? (
				<AgentModalFrame
					ref={frameRef}
					theme={theme}
					modal={modal}
					fill={fill}
					onEvent={handlePageEvent}
				/>
			) : (
				<BlockFormContext.Provider value={form}>
					<BlockView spec={blocks} theme={theme} />
				</BlockFormContext.Provider>
			)}
		</Modal>
	);
}
