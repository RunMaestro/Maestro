import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type {
	GroupChat,
	GroupChatMessage,
	GroupChatQueuedItem,
} from '../../src/shared/group-chat-types';
import { THEMES } from '../../src/shared/themes';
import { GroupChatPanel } from '../../src/renderer/components/GroupChatPanel';
import { DEFAULT_SHORTCUTS } from '../../src/renderer/constants/shortcuts';
import { LayerStackProvider } from '../../src/renderer/contexts/LayerStackContext';

const theme = THEMES.dracula;
const chat: GroupChat = {
	id: 'queue-layout',
	name: 'Release planning',
	createdAt: 0,
	moderatorAgentId: 'claude-code',
	moderatorSessionId: 'group-chat-queue-layout-moderator',
	participants: [],
	logPath: '',
	imagesDir: '',
};

function GroupChatQueueFixture() {
	const [messages, setMessages] = useState<GroupChatMessage[]>([]);
	const [items, setItems] = useState<GroupChatQueuedItem[]>([]);
	const [paused, setPaused] = useState(true);
	const isBusy = messages.length > 0;

	return (
		<main style={{ height: '100dvh', overflow: 'hidden', color: theme.colors.textMain }}>
			<GroupChatPanel
				theme={theme}
				groupChat={chat}
				messages={messages}
				state={isBusy ? 'moderator-thinking' : 'idle'}
				onSendMessage={(content) => {
					if (isBusy) {
						setItems((previous) => [
							...previous,
							{
								id: crypto.randomUUID(),
								timestamp: 0,
								text: content,
								failed: true,
								failureReason: 'Moderator is unavailable',
							},
						]);
					} else {
						setMessages([{ timestamp: '2026-01-01T12:00:00Z', from: 'user', content }]);
					}
				}}
				onStopAll={() => {}}
				onRename={() => {}}
				onShowInfo={() => {}}
				rightPanelOpen={false}
				onToggleRightPanel={() => {}}
				onToggleModeratorOnly={() => {}}
				shortcuts={DEFAULT_SHORTCUTS}
				queueState={{ paused: isBusy && paused, items }}
				onResumeQueue={() => setPaused(false)}
				onRemoveQueuedItem={(id) =>
					setItems((previous) => previous.filter((item) => item.id !== id))
				}
			/>
		</main>
	);
}

createRoot(document.getElementById('root')!).render(
	<LayerStackProvider>
		<GroupChatQueueFixture />
	</LayerStackProvider>
);
