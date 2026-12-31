import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatComposerFrame } from '../../src/renderer/components/ChatComposer/ChatComposerFrame';
import { THEMES } from '../../src/shared/themes';

const models = ['fable', 'opencode/crux-alpha-free'];
const efforts = ['', 'high'];
const theme = THEMES.dracula;

function ComposerFixture() {
	const [draft, setDraft] = useState('Review the changes');
	const [model, setModel] = useState(models[0]);
	const [effort, setEffort] = useState('high');
	const [modelMenuOpen, setModelMenuOpen] = useState(false);
	const modelMenuRef = useRef<HTMLDivElement>(null);

	return (
		<main
			style={{
				width: 340,
				maxWidth: '100%',
				background: theme.colors.bgMain,
				color: theme.colors.textDim,
			}}
		>
			<ChatComposerFrame
				raised
				theme={theme}
				capabilities={{
					imageAttach: true,
					upload: false,
					voice: false,
					saveToHistory: false,
					permission: false,
					thinking: false,
					modelEffort: true,
				}}
				fold={{ isFolded: false, toggle: () => {} }}
				textarea={
					<textarea
						aria-label="Message"
						className="resize-none bg-transparent p-3"
						rows={1}
						style={{ color: theme.colors.textMain }}
						placeholder="Write a message"
						value={draft}
						onChange={(event) => setDraft(event.target.value)}
					/>
				}
				draftValue={draft}
				onOpenPromptComposer={() => {}}
				toolbarProps={{
					agentId: 'opencode',
					currentModel: model,
					currentEffort: effort,
					availableModels: models,
					availableEfforts: efforts,
					onModelChange: setModel,
					onEffortChange: setEffort,
					modelMenuOpen,
					setModelMenuOpen,
					modelMenuRef,
				}}
				onSend={() => setDraft('')}
			/>
		</main>
	);
}

createRoot(document.getElementById('root')!).render(<ComposerFixture />);
