import { useRef, useState } from 'react';
import type {
	ClipboardEvent,
	CSSProperties,
	Dispatch,
	DragEvent,
	KeyboardEvent,
	MutableRefObject,
	SetStateAction,
} from 'react';
import { Brain, Paperclip } from 'lucide-react';
import type { Theme } from '../../../../../types';
import { READY_CONFIDENCE_THRESHOLD } from '../../../services/wizardPrompts';
import type { WizardMessage } from '../../../WizardContext';
import { formatShortcutKeys } from '../../../../../utils/shortcutFormatter';
import { useAutosizeTextarea } from '../../../../../hooks/ui/useAutosizeTextarea';
import { dragHasOsFiles } from '../../../../../utils/osFileDrop';
import type { StagedPromptAttachment } from '../../../../../utils/promptAttachments';
import { StagedAttachmentStrip } from './AttachmentStrip';

const MAX_TEXTAREA_HEIGHT = 120;

export function ConversationInputPanel({
	theme,
	inputRef,
	inputValue,
	setInputValue,
	isConversationLoading,
	conversationHistory,
	confidenceLevel,
	showThinking,
	setShowThinking,
	onSendMessage,
	attachments = [],
	attachmentNotice = null,
	isReadingAttachments = false,
	canAttachImages = false,
	onAddFiles,
	onRemoveAttachment,
}: {
	theme: Theme;
	inputRef: MutableRefObject<HTMLTextAreaElement | null>;
	inputValue: string;
	setInputValue: Dispatch<SetStateAction<string>>;
	isConversationLoading: boolean;
	conversationHistory: WizardMessage[];
	confidenceLevel: number;
	showThinking: boolean;
	setShowThinking: Dispatch<SetStateAction<boolean>>;
	onSendMessage: () => void;
	/** Files staged for the next message. */
	attachments?: StagedPromptAttachment[];
	/** Why the last file(s) could not be attached. */
	attachmentNotice?: string | null;
	/** Attached files are still being read; Send waits for them. */
	isReadingAttachments?: boolean;
	/** Whether images go to this provider natively (only changes the tooltip). */
	canAttachImages?: boolean;
	/** Omit to hide every attach affordance (button, paste, drop). */
	onAddFiles?: (files: File[]) => void;
	onRemoveAttachment?: (id: string) => void;
}): JSX.Element {
	const fileInputRef = useRef<HTMLInputElement>(null);
	const [isDragOver, setIsDragOver] = useState(false);

	// Grow the composer with its content and keep the caret visible once it is
	// tall enough to scroll (a bare height='auto' toggle scrolls back to the top
	// on every keystroke, which clips the line being typed).
	useAutosizeTextarea({
		textareaRef: inputRef,
		value: inputValue,
		maxHeight: MAX_TEXTAREA_HEIGHT,
	});

	// Held while attached files are still being read: sending now would leave
	// them off this message and drop them onto the next one.
	const canSend =
		(!!inputValue.trim() || attachments.length > 0) &&
		!isConversationLoading &&
		!isReadingAttachments;
	const canAttach = !!onAddFiles && !isConversationLoading;
	const attachTitle = canAttachImages
		? 'Attach files or images (you can also paste or drop them here)'
		: 'Attach files (you can also paste or drop them here)';

	// Pasted files (a screenshot, a file copied in Finder) are attachments. The
	// default paste has to be cancelled to keep the files out of the box, so any
	// text in the same paste is inserted at the caret by hand. Finder's own text
	// for a copied file is just its name, which the chip already shows, so that
	// is the one text this skips.
	const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
		if (!canAttach) return;
		const files = Array.from(e.clipboardData?.files ?? []);
		if (files.length === 0) return;
		e.preventDefault();
		onAddFiles?.(files);

		const text = e.clipboardData.getData('text/plain') ?? '';
		const fileNames = files.map((f) => f.name);
		const isJustFileNames = text
			.trim()
			.split(/\r?\n/)
			.every((line) => fileNames.includes(line.trim()));
		if (!text || isJustFileNames) return;

		const textarea = e.currentTarget;
		const start = textarea.selectionStart ?? inputValue.length;
		const end = textarea.selectionEnd ?? start;
		setInputValue((prev) => prev.slice(0, start) + text + prev.slice(end));
		requestAnimationFrame(() => {
			const caret = start + text.length;
			inputRef.current?.setSelectionRange(caret, caret);
		});
	};

	const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
		if (!canAttach || !dragHasOsFiles(e.dataTransfer)) return;
		e.preventDefault();
		e.dataTransfer.dropEffect = 'copy';
		if (!isDragOver) setIsDragOver(true);
	};

	const handleDrop = (e: DragEvent<HTMLDivElement>) => {
		setIsDragOver(false);
		if (!canAttach || !dragHasOsFiles(e.dataTransfer)) return;
		// Ours: the app-level drop handlers would stage it on the agent behind
		// the wizard instead.
		e.preventDefault();
		e.stopPropagation();
		onAddFiles?.(Array.from(e.dataTransfer.files));
		inputRef.current?.focus();
	};
	const lastMessage = conversationHistory[conversationHistory.length - 1];
	const shouldShowYourTurn =
		!isConversationLoading &&
		conversationHistory.length > 0 &&
		lastMessage?.role === 'assistant' &&
		confidenceLevel < READY_CONFIDENCE_THRESHOLD;

	const handleTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
			e.preventDefault();
			onSendMessage();
		}
	};

	return (
		<div
			className="px-6 py-4 border-t"
			style={{
				backgroundColor: theme.colors.bgSidebar,
				borderColor: theme.colors.border,
				outline: isDragOver ? `2px dashed ${theme.colors.accent}` : undefined,
				outlineOffset: -4,
			}}
			onDragOver={handleDragOver}
			onDragLeave={() => setIsDragOver(false)}
			onDrop={handleDrop}
		>
			{shouldShowYourTurn && (
				<div
					className="flex items-center gap-2 mb-2 text-xs"
					style={{ color: theme.colors.accent }}
				>
					<span
						className="w-2 h-2 rounded-full animate-pulse"
						style={{ backgroundColor: theme.colors.accent }}
					/>
					<span>Your turn - continue the conversation</span>
				</div>
			)}
			{onRemoveAttachment && (
				<StagedAttachmentStrip
					theme={theme}
					attachments={attachments}
					onRemove={(id) => {
						onRemoveAttachment(id);
						inputRef.current?.focus();
					}}
				/>
			)}
			{isReadingAttachments && (
				<div className="mb-2 text-xs" role="status" style={{ color: theme.colors.textDim }}>
					Reading attachments... Send is available once they are ready.
				</div>
			)}
			{attachmentNotice && (
				<div className="mb-2 text-xs" role="status" style={{ color: theme.colors.warning }}>
					{attachmentNotice}
				</div>
			)}
			<div className="flex gap-3">
				<div className="flex-1 relative flex items-center">
					<textarea
						ref={inputRef}
						value={inputValue}
						onChange={(e) => setInputValue(e.target.value)}
						onKeyDown={handleTextareaKeyDown}
						onPaste={handlePaste}
						placeholder="Describe your project..."
						disabled={isConversationLoading}
						rows={1}
						className="w-full px-4 py-3 rounded-lg border resize-none outline-none transition-all"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
							maxHeight: `${MAX_TEXTAREA_HEIGHT}px`,
							lineHeight: '1.5',
							minHeight: '48px',
						}}
					/>
				</div>
				{onAddFiles && (
					<>
						<button
							type="button"
							onClick={() => fileInputRef.current?.click()}
							disabled={!canAttach}
							className="px-3 rounded-lg border transition-all flex items-center shrink-0 self-end focus:outline-none focus:ring-2 focus:ring-offset-2 disabled:opacity-50"
							style={
								{
									height: '48px',
									borderColor: theme.colors.border,
									color: theme.colors.textDim,
									cursor: canAttach ? 'pointer' : 'not-allowed',
									'--tw-ring-color': theme.colors.accent,
									'--tw-ring-offset-color': theme.colors.bgSidebar,
								} as CSSProperties
							}
							title={attachTitle}
							aria-label={attachTitle}
						>
							<Paperclip className="w-4 h-4" />
						</button>
						<input
							ref={fileInputRef}
							type="file"
							multiple
							className="hidden"
							data-testid="wizard-attach-input"
							onChange={(e) => {
								const files = Array.from(e.target.files ?? []);
								// Reset so picking the same file again still fires onChange.
								e.target.value = '';
								if (files.length > 0) onAddFiles(files);
								inputRef.current?.focus();
							}}
						/>
					</>
				)}
				<button
					onClick={onSendMessage}
					disabled={!canSend}
					className="px-4 rounded-lg font-medium transition-all flex items-center gap-2 shrink-0 self-end focus:outline-none focus:ring-2 focus:ring-offset-2"
					style={
						{
							backgroundColor: canSend ? theme.colors.accent : theme.colors.border,
							color: canSend ? theme.colors.accentForeground : theme.colors.textDim,
							cursor: canSend ? 'pointer' : 'not-allowed',
							height: '48px',
							'--tw-ring-color': theme.colors.accent,
							'--tw-ring-offset-color': theme.colors.bgSidebar,
						} as CSSProperties
					}
				>
					{isConversationLoading ? (
						<div
							className="w-4 h-4 border-2 border-t-transparent rounded-full animate-spin"
							style={{ borderColor: 'currentColor', borderTopColor: 'transparent' }}
						/>
					) : (
						<svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
							<path
								strokeLinecap="round"
								strokeLinejoin="round"
								strokeWidth={2}
								d="M5 10l7-7m0 0l7 7m-7-7v18"
							/>
						</svg>
					)}
					Send
				</button>
			</div>

			<div className="mt-4 flex justify-center gap-6 items-center">
				<span className="text-xs flex items-center gap-1" style={{ color: theme.colors.textDim }}>
					<kbd
						className="px-1.5 py-0.5 rounded text-xs"
						style={{ backgroundColor: theme.colors.border }}
					>
						{formatShortcutKeys(['Meta', 'Shift', 'k'])}
					</kbd>
					<button
						onClick={() => setShowThinking(!showThinking)}
						className={`flex items-center gap-1 px-2 py-1 rounded hover:bg-white/5 transition-opacity focus:outline-none focus:ring-2 focus:ring-offset-1 ${
							showThinking ? 'opacity-100' : 'opacity-50 hover:opacity-100'
						}`}
						title={showThinking ? 'Hide AI thinking (show filler messages)' : 'Show AI thinking'}
						style={
							{
								color: showThinking ? theme.colors.accent : theme.colors.textDim,
								'--tw-ring-color': theme.colors.accent,
								'--tw-ring-offset-color': theme.colors.bgSidebar,
							} as CSSProperties
						}
					>
						<Brain className="w-3 h-3" />
						<span>Thinking</span>
					</button>
				</span>
				<span className="text-xs flex items-center gap-1" style={{ color: theme.colors.textDim }}>
					<kbd
						className="px-1.5 py-0.5 rounded text-xs"
						style={{ backgroundColor: theme.colors.border }}
					>
						{formatShortcutKeys(['Meta', 'Enter'])}
					</kbd>
					Send
				</span>
				<span className="text-xs flex items-center gap-1" style={{ color: theme.colors.textDim }}>
					<kbd
						className="px-1.5 py-0.5 rounded text-xs"
						style={{ backgroundColor: theme.colors.border }}
					>
						Enter
					</kbd>
					New line
				</span>
				<span className="text-xs flex items-center gap-1" style={{ color: theme.colors.textDim }}>
					<kbd
						className="px-1.5 py-0.5 rounded text-xs"
						style={{ backgroundColor: theme.colors.border }}
					>
						Esc
					</kbd>
					Exit Wizard
				</span>
			</div>
		</div>
	);
}
