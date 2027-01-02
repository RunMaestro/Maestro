import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createMockSession } from '../../src/__tests__/helpers/mockSession';
import { WizardConversationView } from '../../src/renderer/components/InlineWizard/WizardConversationView';
import { WizardInputPanel } from '../../src/renderer/components/InlineWizard/WizardInputPanel';
import type { WizardMessageBubbleMessage } from '../../src/renderer/components/Wizard/shared/WizardMessageBubble';
import { useSettingsStore } from '../../src/renderer/stores/settingsStore';
import { THEMES } from '../../src/shared/themes';

const theme = THEMES.dracula;
const session = createMockSession();
const phone = window.innerWidth === 390;
const settings = useSettingsStore.getState();
useSettingsStore.setState({ encoreFeatures: { ...settings.encoreFeatures, crew: true } });

function InlineWizardFixture() {
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const [draft, setDraft] = useState('');
	const [history, setHistory] = useState<WizardMessageBubbleMessage[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [images, setImages] = useState<string[]>([]);
	const [thinking, setThinking] = useState(false);
	const [crew, setCrew] = useState(false);
	const [enterToSend, setEnterToSend] = useState(true);

	return (
		<main
			className="flex h-full flex-col"
			style={{ width: phone ? '100%' : 356, color: theme.colors.textMain }}
		>
			<WizardConversationView
				theme={theme}
				conversationHistory={history}
				isLoading={busy}
				error={error}
				onClearError={() => setError(null)}
			/>
			<WizardInputPanel
				session={session}
				theme={theme}
				inputRef={inputRef}
				inputValue={draft}
				setInputValue={setDraft}
				processInput={() => {
					setHistory([{ id: 'message', role: 'user', content: draft, timestamp: Date.now() }]);
					setDraft('');
					setBusy(true);
				}}
				handleInputKeyDown={() => {}}
				handlePaste={() => {}}
				stagedImages={images}
				setStagedImages={setImages}
				onOpenPromptComposer={() => {}}
				toggleInputMode={() => {}}
				confidence={history.length > 0 ? 20 : 0}
				canAttachImages
				isBusy={busy}
				onExitWizard={() => {}}
				onStopTurn={() => {
					setBusy(false);
					setError('Connection timed out');
				}}
				enterToSend={enterToSend}
				setEnterToSend={setEnterToSend}
				showThinking={thinking}
				onToggleShowThinking={() => setThinking(!thinking)}
				crewCompatible={crew}
				onToggleCrewCompatible={() => setCrew(!crew)}
			/>
		</main>
	);
}

createRoot(document.getElementById('root')!).render(<InlineWizardFixture />);
