import { create } from 'zustand';

interface NavHistoryStoreState {
	canGoBack: boolean;
	canGoForward: boolean;
	onNavBack: (() => void) | null;
	onNavForward: (() => void) | null;
	syncState: (canGoBack: boolean, canGoForward: boolean) => void;
	registerHandlers: (onNavBack: (() => void) | null, onNavForward: (() => void) | null) => void;
	goBack: () => void;
	goForward: () => void;
}

export const useNavHistoryStore = create<NavHistoryStoreState>((set, get) => ({
	canGoBack: false,
	canGoForward: false,
	onNavBack: null,
	onNavForward: null,
	syncState: (canGoBack, canGoForward) => {
		const prev = get();
		if (prev.canGoBack === canGoBack && prev.canGoForward === canGoForward) return;
		set({ canGoBack, canGoForward });
	},
	registerHandlers: (onNavBack, onNavForward) => {
		set({ onNavBack, onNavForward });
	},
	goBack: () => {
		get().onNavBack?.();
	},
	goForward: () => {
		get().onNavForward?.();
	},
}));
