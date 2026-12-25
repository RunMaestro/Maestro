import { selectStudioEnabled, useSettingsStore } from '../stores/settingsStore';
import type { Session } from '../types';
import { isConversationSession } from './studioThreads';

/** What dialogs and menus call a session: Studio lists its conversations as threads. */
export function sessionNoun(session: Session): 'Thread' | 'Agent' {
	return selectStudioEnabled(useSettingsStore.getState()) && isConversationSession(session)
		? 'Thread'
		: 'Agent';
}
