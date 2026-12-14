import { useRef } from 'react';
import type { Theme } from '../../types';
import { useTemplateAutocomplete } from '../../hooks/input/useTemplateAutocomplete';
import { useResizableTextarea } from '../../hooks/ui/useResizableTextarea';
import { TemplateAutocompleteDropdown } from '../TemplateAutocompleteDropdown';

export interface TemplatePromptTextareaProps {
	theme: Theme;
	value: string;
	onChange: (value: string) => void;
	sizeKey: string;
	minHeight?: number;
	rows?: number;
	placeholder?: string;
	monospace?: boolean;
}

/**
 * Resizable prompt textarea with `{{` template variable autocomplete and
 * Tab-to-indent insertion, shared by AICommandsPanel and SpecCommandsPanel.
 */
export function TemplatePromptTextarea({
	theme,
	value,
	onChange,
	sizeKey,
	minHeight = 300,
	rows = 15,
	placeholder,
	monospace = true,
}: TemplatePromptTextareaProps) {
	const textareaRef = useRef<HTMLTextAreaElement>(null);

	const {
		autocompleteState,
		handleKeyDown: handleAutocompleteKeyDown,
		handleChange: handleAutocompleteChange,
		selectVariable,
		autocompleteRef,
	} = useTemplateAutocomplete({
		textareaRef,
		value,
		onChange,
	});

	const promptResize = useResizableTextarea({
		sizeKey,
		minHeight,
		externalRef: textareaRef,
	});

	return (
		<div className="relative">
			<textarea
				ref={textareaRef}
				value={value}
				onChange={handleAutocompleteChange}
				onKeyDown={(e) => {
					if (handleAutocompleteKeyDown(e)) {
						return;
					}
					if (e.key === 'Tab') {
						e.preventDefault();
						const textarea = e.currentTarget;
						const start = textarea.selectionStart;
						const end = textarea.selectionEnd;
						const current = textarea.value;
						const nextValue = current.substring(0, start) + '\t' + current.substring(end);
						onChange(nextValue);
						setTimeout(() => {
							textarea.selectionStart = textarea.selectionEnd = start + 1;
						}, 0);
					}
				}}
				placeholder={placeholder}
				rows={rows}
				className={`w-full p-2 rounded border bg-transparent outline-none text-sm resize-y scrollbar-thin ${monospace ? 'font-mono' : ''}`.trim()}
				style={{
					borderColor: theme.colors.border,
					color: theme.colors.textMain,
					minHeight,
					...promptResize.style,
				}}
			/>
			<TemplateAutocompleteDropdown
				ref={autocompleteRef}
				theme={theme}
				state={autocompleteState}
				onSelect={selectVariable}
			/>
		</div>
	);
}

export default TemplatePromptTextarea;
