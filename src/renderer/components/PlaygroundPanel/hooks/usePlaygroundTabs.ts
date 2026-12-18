import { useState } from 'react';
import { useBracketTabCycle } from '../../../hooks/utils/useBracketTabCycle';
import type { TabId } from '../types';

const TAB_ORDER: readonly TabId[] = ['achievements', 'confetti', 'baton'];

export function usePlaygroundTabs() {
	const [activeTab, setActiveTab] = useState<TabId>('achievements');

	useBracketTabCycle({
		enabled: true,
		values: TAB_ORDER,
		active: activeTab,
		onChange: setActiveTab,
	});

	return { activeTab, setActiveTab };
}
