/**
 * DeclinedStepModal - what asking the Refusal model for a declined step sends,
 * before it goes.
 *
 * It shows the message and the excerpt word for word, and Send sends that same
 * object, so the two cannot differ. Opened from `DeclinedStepCard`.
 */

import { useMemo, useRef, useState } from 'react';
import { CornerDownRight } from 'lucide-react';
import { formatCountNoun, formatTokensCompact } from '../../shared/formatters';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { askDeclinedStep, prepareDeclinedStep } from '../services/declinedStep';
import type { DeclinedStepModalData } from '../stores/modalStore';
import type { Theme } from '../types';
import { Modal, ModalFooter } from './ui/Modal';

interface DeclinedStepModalProps extends DeclinedStepModalData {
	theme: Theme;
	onClose: () => void;
}

function SentText({ theme, label, text }: { theme: Theme; label: string; text: string }) {
	return (
		<section className="space-y-1">
			<h3 className="text-xs font-medium" style={{ color: theme.colors.textDim }}>
				{label}
			</h3>
			<pre
				className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded border p-2 text-xs select-text"
				style={{
					borderColor: theme.colors.border,
					backgroundColor: theme.colors.bgActivity,
					color: theme.colors.textMain,
				}}
			>
				{text}
			</pre>
		</section>
	);
}

export function DeclinedStepModal({
	theme,
	onClose,
	sessionId,
	tabId,
	stepId,
}: DeclinedStepModalProps) {
	// Read once: what is on screen is what Send sends.
	const request = useMemo(
		() => prepareDeclinedStep(sessionId, tabId, stepId),
		[sessionId, tabId, stepId]
	);
	const [problem, setProblem] = useState<string | null>(request.ok ? null : request.message);
	const sendRef = useRef<HTMLButtonElement>(null);
	const preview = request.ok ? request.preview : null;

	const send = () => {
		if (!request.ok) return;
		const failed = askDeclinedStep(sessionId, tabId, request);
		if (failed) setProblem(failed);
		else onClose();
	};

	return (
		<Modal
			theme={theme}
			title={preview ? `Ask ${preview.toModel}` : 'Ask the Refusal model'}
			headerIcon={<CornerDownRight className="w-4 h-4" style={{ color: theme.colors.warning }} />}
			priority={MODAL_PRIORITIES.DECLINED_STEP}
			onClose={onClose}
			width={640}
			initialFocusRef={sendRef}
			testId="declined-step-modal"
			footer={
				<ModalFooter
					theme={theme}
					onCancel={onClose}
					onConfirm={send}
					confirmLabel="Send"
					confirmDisabled={!request.ok || problem !== null}
					confirmButtonRef={sendRef}
				/>
			}
		>
			<div className="space-y-3 text-sm select-none" style={{ color: theme.colors.textMain }}>
				{problem && <p style={{ color: theme.colors.error }}>{problem}</p>}
				{preview && (
					<>
						<p>
							{preview.runsHere
								? 'This model runs on this machine.'
								: 'This model does not run on this machine. The text below leaves it.'}{' '}
							Your agent&apos;s system prompt goes too, and so does anything the model reads while
							it works.
						</p>
						<SentText theme={theme} label="Message" text={preview.message} />
						{preview.context && (
							<SentText
								theme={theme}
								label={`Conversation: ${formatCountNoun(preview.included, 'message')} sent, ${preview.omitted} left out, about ${formatTokensCompact(preview.tokens)} tokens`}
								text={preview.context}
							/>
						)}
						<p className="text-xs" style={{ color: theme.colors.textDim }}>
							{preview.redacted
								? 'Secrets were removed and are marked in the text.'
								: 'No secrets were found.'}{' '}
							A password written as an ordinary word is not recognized, so check the text.
						</p>
					</>
				)}
			</div>
		</Modal>
	);
}
