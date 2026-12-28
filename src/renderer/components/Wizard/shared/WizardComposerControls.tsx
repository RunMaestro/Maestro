import type { CSSProperties, MutableRefObject, RefObject, TextareaHTMLAttributes } from 'react';
import { Brain } from 'lucide-react';
import type { Theme } from '../../../types';
import { useAutosizeTextarea } from '../../../hooks/ui/useAutosizeTextarea';

export interface WizardAutoResizeTextareaProps extends Omit<
	TextareaHTMLAttributes<HTMLTextAreaElement>,
	'value' | 'onChange'
> {
	textareaRef: RefObject<HTMLTextAreaElement> | MutableRefObject<HTMLTextAreaElement | null>;
	value: string;
	onValueChange: (value: string) => void;
	maxHeight: number;
}

/**
 * Auto-resizing textarea shared by the onboarding and inline wizard composers.
 * Delegates sizing to `useAutosizeTextarea` so programmatic edits and dictation
 * resize cleanly while keeping the caret visible once scrolling starts.
 */
export function WizardAutoResizeTextarea({
	textareaRef,
	value,
	onValueChange,
	maxHeight,
	style,
	...rest
}: WizardAutoResizeTextareaProps): JSX.Element {
	useAutosizeTextarea({
		textareaRef,
		value,
		maxHeight,
	});

	return (
		<textarea
			ref={textareaRef}
			value={value}
			onChange={(e) => onValueChange(e.target.value)}
			rows={1}
			style={{
				...style,
				maxHeight: `${maxHeight}px`,
			}}
			{...rest}
		/>
	);
}

export interface WizardThinkingToggleProps {
	theme: Theme;
	showThinking: boolean;
	onToggle: () => void;
	className?: string;
	style?: CSSProperties;
}

/**
 * Toggle button switching between raw AI thinking output and filler phrases.
 */
export function WizardThinkingToggle({
	theme,
	showThinking,
	onToggle,
	className = '',
	style,
}: WizardThinkingToggleProps): JSX.Element {
	return (
		<button
			type="button"
			onClick={onToggle}
			className={`flex items-center gap-1 px-2 py-1 rounded hover:bg-white/5 transition-opacity ${
				showThinking ? 'opacity-100' : 'opacity-50 hover:opacity-100'
			} ${className}`.trim()}
			title={showThinking ? 'Hide AI thinking (show filler messages)' : 'Show AI thinking'}
			style={{
				color: showThinking ? theme.colors.accent : theme.colors.textDim,
				...style,
			}}
		>
			<Brain className="w-3 h-3" />
			<span>Thinking</span>
		</button>
	);
}
