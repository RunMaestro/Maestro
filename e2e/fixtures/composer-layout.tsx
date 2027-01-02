import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatComposerFrame } from '../../src/renderer/components/ChatComposer/ChatComposerFrame';
import { CrewSquadDraftPicker } from '../../src/renderer/components/Crew/CrewSquadDraftPicker';
import { PromptComposerModal } from '../../src/renderer/components/PromptComposerModal';
import { LayerStackProvider } from '../../src/renderer/contexts/LayerStackContext';
import { useSettingsStore } from '../../src/renderer/stores/settingsStore';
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

function CrewComposerFixture() {
	const [promptOpen, setPromptOpen] = useState(false);

	return (
		<LayerStackProvider>
			<div className="flex" style={{ height: '100dvh', background: theme.colors.bgMain }}>
				<aside
					className="relative z-20 shrink-0 p-4 phone:hidden"
					style={{
						width: 459,
						background: theme.colors.bgSidebar,
						color: theme.colors.textMain,
					}}
				>
					<p>Projects</p>
					<p>Demo Tab</p>
				</aside>
				<main
					className="relative isolate flex min-w-0 flex-1 flex-col justify-end overflow-hidden p-4"
					style={{ maxWidth: 410 }}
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
							modelEffort: false,
						}}
						fold={{ isFolded: false, toggle: () => {} }}
						textarea={
							<textarea
								aria-label="Message"
								placeholder="Write a message"
								className="resize-none bg-transparent p-3"
								style={{ color: theme.colors.textMain }}
							/>
						}
						onOpenPromptComposer={() => setPromptOpen(true)}
						onSend={() => {}}
						toolbarExtras={<CrewSquadDraftPicker theme={theme} surface="toolbar" />}
						sheetExtras={<CrewSquadDraftPicker theme={theme} surface="phone-sheet" />}
					/>
				</main>
				<PromptComposerModal
					isOpen={promptOpen}
					onClose={() => setPromptOpen(false)}
					theme={theme}
					initialValue="Review the changes"
					sessionName="Demo Tab"
					onSubmit={() => {}}
					onSend={() => {}}
					setStagedImages={() => {}}
					onToggleTabSaveToHistory={() => {}}
					onToggleEnterToSend={() => {}}
				/>
			</div>
		</LayerStackProvider>
	);
}

const crew = new URLSearchParams(location.search).has('crew');
if (crew) {
	useSettingsStore.setState(({ encoreFeatures }) => ({
		encoreFeatures: { ...encoreFeatures, crew: true },
	}));
}
createRoot(document.getElementById('root')!).render(
	crew ? <CrewComposerFixture /> : <ComposerFixture />
);
