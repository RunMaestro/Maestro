/**
 * notificationStore tests
 *
 * Tests for the toast notification Zustand store:
 * - Toast CRUD (add, remove, clear)
 * - Notification config (duration, audio feedback, OS notifications)
 * - notifyToast wrapper (ID generation, duration calc, side effects)
 * - Selectors
 * - Non-React access
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { logger } from '../../../renderer/utils/logger';
import {
	useNotificationStore,
	notifyToast,
	getNotificationState,
	getNotificationActions,
	selectToasts,
	selectToastCount,
	selectConfig,
	triggerCustomNotification,
	selectUnreadNotificationCount,
	loadNotificationHistory,
	flushNotificationHistoryWrites,
	startNotificationHistorySync,
	NOTIFICATION_HISTORY_LIMIT,
	NOTIFICATION_HISTORY_STORAGE_KEY,
	TOAST_FALLBACK_FLASH_MS,
} from '../../../renderer/stores/notificationStore';
import { useCenterFlashStore, dismissCenterFlash } from '../../../renderer/stores/centerFlashStore';
import type { Toast } from '../../../renderer/stores/notificationStore';
import { showOsNotification } from '../../../renderer/stores/notificationStore';
import { isWebDesktop } from '../../../renderer/utils/runtimeContext';
import { installLocalStorageMock } from '../../helpers/mockLocalStorage';

// runtimeContext is mocked so tests can flip between the Electron desktop path
// (default false) and the web-desktop browser path.
vi.mock('../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: vi.fn(() => false),
	isElectronDesktop: vi.fn(() => true),
}));

// ============================================================================
// Mocks
// ============================================================================

const mockSpeak = vi.fn().mockResolvedValue(undefined);
const mockShow = vi.fn().mockResolvedValue(undefined);
const mockLoggerToast = vi.fn();
const mockIsWebDesktop = vi.mocked(isWebDesktop);

beforeEach(() => {
	// Reset store
	useNotificationStore.setState({
		toasts: [],
		config: {
			defaultDuration: 20,
			audioFeedbackEnabled: false,
			audioFeedbackCommand: '',
			osNotificationsEnabled: true,
			idleNotificationEnabled: false,
			idleNotificationCommand: '',
			// The Notification Center is on for these tests; the gate has its own cases.
			historyEnabled: true,
		},
	});

	// Mock window.maestro
	(globalThis as any).window = {
		maestro: {
			logger: { toast: mockLoggerToast },
			notification: { speak: mockSpeak, show: mockShow },
		},
	};

	vi.clearAllMocks();
	// Default every test to the Electron desktop path unless it opts into web-desktop.
	mockIsWebDesktop.mockReturnValue(false);
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

// ============================================================================
// Helpers
// ============================================================================

function createToast(overrides: Partial<Toast> = {}): Toast {
	return {
		id: 'test-1',
		type: 'success',
		title: 'Test',
		message: 'Test message',
		timestamp: Date.now(),
		...overrides,
	};
}

// ============================================================================
// Tests
// ============================================================================

describe('notificationStore', () => {
	// ==========================================================================
	// Initial state
	// ==========================================================================

	describe('initial state', () => {
		it('has empty toasts array', () => {
			expect(useNotificationStore.getState().toasts).toEqual([]);
		});

		it('has default config', () => {
			const { config } = useNotificationStore.getState();
			expect(config.defaultDuration).toBe(20);
			expect(config.audioFeedbackEnabled).toBe(false);
			expect(config.audioFeedbackCommand).toBe('');
			expect(config.osNotificationsEnabled).toBe(true);
		});
	});

	// ==========================================================================
	// Toast CRUD
	// ==========================================================================

	describe('addToast', () => {
		it('adds toast to array', () => {
			const toast = createToast({ id: 'a' });
			useNotificationStore.getState().addToast(toast);
			expect(useNotificationStore.getState().toasts).toHaveLength(1);
			expect(useNotificationStore.getState().toasts[0].id).toBe('a');
		});

		it('preserves insertion order', () => {
			useNotificationStore.getState().addToast(createToast({ id: 'a' }));
			useNotificationStore.getState().addToast(createToast({ id: 'b' }));
			useNotificationStore.getState().addToast(createToast({ id: 'c' }));
			const ids = useNotificationStore.getState().toasts.map((t) => t.id);
			expect(ids).toEqual(['a', 'b', 'c']);
		});

		it('creates new array reference', () => {
			const ref1 = useNotificationStore.getState().toasts;
			useNotificationStore.getState().addToast(createToast({ id: 'a' }));
			const ref2 = useNotificationStore.getState().toasts;
			expect(ref1).not.toBe(ref2);
		});
	});

	describe('removeToast', () => {
		it('removes toast by ID', () => {
			useNotificationStore.getState().addToast(createToast({ id: 'a' }));
			useNotificationStore.getState().addToast(createToast({ id: 'b' }));
			useNotificationStore.getState().removeToast('a');
			expect(useNotificationStore.getState().toasts).toHaveLength(1);
			expect(useNotificationStore.getState().toasts[0].id).toBe('b');
		});

		it('does nothing for non-existent ID', () => {
			useNotificationStore.getState().addToast(createToast({ id: 'a' }));
			useNotificationStore.getState().removeToast('nonexistent');
			expect(useNotificationStore.getState().toasts).toHaveLength(1);
		});
	});

	describe('clearToasts', () => {
		it('removes all toasts', () => {
			useNotificationStore.getState().addToast(createToast({ id: 'a' }));
			useNotificationStore.getState().addToast(createToast({ id: 'b' }));
			useNotificationStore.getState().clearToasts();
			expect(useNotificationStore.getState().toasts).toEqual([]);
		});

		it('is safe to call on empty array', () => {
			useNotificationStore.getState().clearToasts();
			expect(useNotificationStore.getState().toasts).toEqual([]);
		});
	});

	// ==========================================================================
	// Configuration
	// ==========================================================================

	describe('setDefaultDuration', () => {
		it('updates default duration', () => {
			useNotificationStore.getState().setDefaultDuration(30);
			expect(useNotificationStore.getState().config.defaultDuration).toBe(30);
		});

		it('allows 0 (never dismiss)', () => {
			useNotificationStore.getState().setDefaultDuration(0);
			expect(useNotificationStore.getState().config.defaultDuration).toBe(0);
		});

		it('allows -1 (toasts disabled)', () => {
			useNotificationStore.getState().setDefaultDuration(-1);
			expect(useNotificationStore.getState().config.defaultDuration).toBe(-1);
		});

		it('does not affect other config fields', () => {
			useNotificationStore.getState().setAudioFeedback(true, 'say');
			useNotificationStore.getState().setDefaultDuration(5);
			expect(useNotificationStore.getState().config.audioFeedbackEnabled).toBe(true);
			expect(useNotificationStore.getState().config.audioFeedbackCommand).toBe('say');
		});
	});

	describe('setAudioFeedback', () => {
		it('enables audio feedback', () => {
			useNotificationStore.getState().setAudioFeedback(true, 'say');
			const { config } = useNotificationStore.getState();
			expect(config.audioFeedbackEnabled).toBe(true);
			expect(config.audioFeedbackCommand).toBe('say');
		});

		it('disables audio feedback', () => {
			useNotificationStore.getState().setAudioFeedback(true, 'say');
			useNotificationStore.getState().setAudioFeedback(false, '');
			const { config } = useNotificationStore.getState();
			expect(config.audioFeedbackEnabled).toBe(false);
			expect(config.audioFeedbackCommand).toBe('');
		});
	});

	describe('setOsNotifications', () => {
		it('disables OS notifications', () => {
			useNotificationStore.getState().setOsNotifications(false);
			expect(useNotificationStore.getState().config.osNotificationsEnabled).toBe(false);
		});

		it('enables OS notifications', () => {
			useNotificationStore.getState().setOsNotifications(false);
			useNotificationStore.getState().setOsNotifications(true);
			expect(useNotificationStore.getState().config.osNotificationsEnabled).toBe(true);
		});
	});

	describe('setIdleNotification', () => {
		it('enables idle notification with command', () => {
			useNotificationStore.getState().setIdleNotification(true, 'say Maestro is idle');
			const { config } = useNotificationStore.getState();
			expect(config.idleNotificationEnabled).toBe(true);
			expect(config.idleNotificationCommand).toBe('say Maestro is idle');
		});

		it('disables idle notification', () => {
			useNotificationStore.getState().setIdleNotification(true, 'say idle');
			useNotificationStore.getState().setIdleNotification(false, '');
			const { config } = useNotificationStore.getState();
			expect(config.idleNotificationEnabled).toBe(false);
			expect(config.idleNotificationCommand).toBe('');
		});

		it('does not affect other config fields', () => {
			useNotificationStore.getState().setAudioFeedback(true, 'say');
			useNotificationStore.getState().setIdleNotification(true, 'notify-send idle');
			expect(useNotificationStore.getState().config.audioFeedbackEnabled).toBe(true);
			expect(useNotificationStore.getState().config.audioFeedbackCommand).toBe('say');
		});
	});

	// ==========================================================================
	// notifyToast wrapper
	// ==========================================================================

	describe('notifyToast', () => {
		describe('ID generation', () => {
			it('returns generated toast ID with expected shape', () => {
				const id = notifyToast({ type: 'success', title: 'Test', message: 'msg' });
				expect(id).toMatch(/^toast-[0-9a-f-]{36}$/);
			});

			it('generates unique IDs', () => {
				const id1 = notifyToast({ type: 'success', title: 'A', message: 'a' });
				const id2 = notifyToast({ type: 'success', title: 'B', message: 'b' });
				expect(id1).not.toBe(id2);
			});
		});

		describe('duration calculation', () => {
			it('uses default duration when toast has no explicit duration', () => {
				useNotificationStore.getState().setDefaultDuration(10);
				notifyToast({ type: 'success', title: 'Test', message: 'msg' });
				const toast = useNotificationStore.getState().toasts[0];
				expect(toast.duration).toBe(10000); // 10s → 10000ms
			});

			it('uses explicit toast duration when provided', () => {
				notifyToast({ type: 'success', title: 'Test', message: 'msg', duration: 5000 });
				const toast = useNotificationStore.getState().toasts[0];
				expect(toast.duration).toBe(5000);
			});

			it('sets duration 0 when default is 0 (never dismiss)', () => {
				useNotificationStore.getState().setDefaultDuration(0);
				notifyToast({ type: 'success', title: 'Test', message: 'msg' });
				const toast = useNotificationStore.getState().toasts[0];
				expect(toast.duration).toBe(0);
			});
		});

		describe('toast queue', () => {
			it('adds toast to visible queue', () => {
				notifyToast({ type: 'info', title: 'Hello', message: 'World' });
				expect(useNotificationStore.getState().toasts).toHaveLength(1);
				expect(useNotificationStore.getState().toasts[0].title).toBe('Hello');
			});

			it('skips toast queue when defaultDuration is -1 (disabled)', () => {
				useNotificationStore.getState().setDefaultDuration(-1);
				notifyToast({ type: 'info', title: 'Hello', message: 'World' });
				expect(useNotificationStore.getState().toasts).toHaveLength(0);
			});

			it('still triggers side effects when toasts disabled', () => {
				useNotificationStore.getState().setDefaultDuration(-1);
				notifyToast({ type: 'info', title: 'Hello', message: 'World' });
				// Logging should still happen
				expect(mockLoggerToast).toHaveBeenCalled();
				// OS notification should still fire
				expect(mockShow).toHaveBeenCalled();
			});

			describe('flashWhenToastsOff', () => {
				beforeEach(() => {
					dismissCenterFlash();
				});

				it('fires a Center Flash with the title and message when toasts are off', () => {
					useNotificationStore.getState().setDefaultDuration(-1);
					notifyToast({
						color: 'yellow',
						title: 'Could not steer this round',
						message: 'More than one agent is working.',
						flashWhenToastsOff: true,
					});

					expect(useNotificationStore.getState().toasts).toHaveLength(0);
					expect(useCenterFlashStore.getState().active).toMatchObject({
						message: 'Could not steer this round',
						detail: 'More than one agent is working.',
						wrapDetail: true,
						color: 'yellow',
						duration: TOAST_FALLBACK_FLASH_MS,
					});
				});

				it('shows only the toast when toasts are on', () => {
					notifyToast({ title: 'Sent', message: 'Steered.', flashWhenToastsOff: true });

					expect(useNotificationStore.getState().toasts).toHaveLength(1);
					expect(useCenterFlashStore.getState().active).toBeNull();
				});

				it('never flashes without the flag, or for a history-only notification', () => {
					useNotificationStore.getState().setDefaultDuration(-1);
					notifyToast({ title: 'Quiet', message: 'No flag.' });
					notifyToast({
						title: 'Inbox',
						message: 'History only.',
						historyOnly: true,
						flashWhenToastsOff: true,
					});

					expect(useCenterFlashStore.getState().active).toBeNull();
				});

				it('keeps the flag out of the stored toast', () => {
					notifyToast({ title: 'Sent', message: 'Steered.', flashWhenToastsOff: true });

					expect(useNotificationStore.getState().toasts[0]).not.toHaveProperty(
						'flashWhenToastsOff'
					);
				});
			});

			describe('showWhenToastsOff', () => {
				beforeEach(() => {
					dismissCenterFlash();
				});

				it('shows the real, sticky popup when toasts are off', () => {
					useNotificationStore.getState().setDefaultDuration(-1);
					notifyToast({
						title: 'Performance profile saved',
						message: 'Saved to /Desktop/p.zip',
						dismissible: true,
						showWhenToastsOff: true,
					});

					const toasts = useNotificationStore.getState().toasts;
					expect(toasts).toHaveLength(1);
					expect(toasts[0].duration).toBe(0);
					expect(toasts[0]).not.toHaveProperty('showWhenToastsOff');
					expect(useCenterFlashStore.getState().active).toBeNull();
				});

				it('leaves every other toast off when toasts are off', () => {
					useNotificationStore.getState().setDefaultDuration(-1);
					notifyToast({ title: 'Ambient', message: 'Nobody asked.' });

					expect(useNotificationStore.getState().toasts).toHaveLength(0);
				});

				it('keeps action buttons on the toast and in the history', () => {
					const actions = [
						{ label: 'Reveal', action: { kind: 'reveal-path' as const, path: '/Desktop/p.zip' } },
					];
					notifyToast({ title: 'Saved', message: 'p.zip', actions });

					expect(useNotificationStore.getState().toasts[0].actions).toEqual(actions);
					expect(useNotificationStore.getState().history[0].actions).toEqual(actions);
				});
			});

			it('sets timestamp on toast', () => {
				const before = Date.now();
				notifyToast({ type: 'success', title: 'Test', message: 'msg' });
				const toast = useNotificationStore.getState().toasts[0];
				expect(toast.timestamp).toBeGreaterThanOrEqual(before);
			});
		});

		describe('logging', () => {
			it('logs toast via window.maestro.logger.toast', () => {
				notifyToast({
					type: 'success',
					title: 'Done',
					message: 'Task complete',
					group: 'MyGroup',
					project: 'MyProject',
				});
				expect(mockLoggerToast).toHaveBeenCalledWith(
					'Done',
					expect.objectContaining({
						type: 'success',
						message: 'Task complete',
						group: 'MyGroup',
						project: 'MyProject',
					})
				);
			});

			it('includes sessionId and tabId in logged toast data for navigation', () => {
				notifyToast({
					type: 'success',
					title: 'Done',
					message: 'Task complete',
					sessionId: 'sess-123',
					tabId: 'tab-456',
				});
				expect(mockLoggerToast).toHaveBeenCalledWith(
					'Done',
					expect.objectContaining({
						sessionId: 'sess-123',
						tabId: 'tab-456',
					})
				);
			});

			it('includes audioNotification disabled reason', () => {
				notifyToast({ type: 'info', title: 'Test', message: 'msg' });
				expect(mockLoggerToast).toHaveBeenCalledWith(
					'Test',
					expect.objectContaining({
						audioNotification: expect.objectContaining({
							enabled: false,
							reason: 'disabled',
						}),
					})
				);
			});

			it('includes audioNotification enabled info when triggering', () => {
				useNotificationStore.getState().setAudioFeedback(true, 'say');
				notifyToast({ type: 'info', title: 'Test', message: 'Hello world' });
				expect(mockLoggerToast).toHaveBeenCalledWith(
					'Test',
					expect.objectContaining({
						audioNotification: expect.objectContaining({
							enabled: true,
							command: 'say',
						}),
					})
				);
			});
		});

		describe('audio feedback', () => {
			it('calls speak when enabled with command, content, and Maestro context vars', () => {
				useNotificationStore.getState().setAudioFeedback(true, 'say');
				notifyToast({
					type: 'success',
					title: 'Test',
					message: 'Hello world',
					project: 'refactor-auth',
					tabName: 'main',
					group: 'Backend',
				});
				// The agent/tab/group/task context rides along so custom commands can
				// reference it via MAESTRO_NOTIFY_* env vars.
				expect(mockSpeak).toHaveBeenCalledWith('Hello world', 'say', {
					agent: 'refactor-auth',
					tab: 'main',
					group: 'Backend',
					task: 'Test',
				});
			});

			it('does not call speak when disabled', () => {
				useNotificationStore.getState().setAudioFeedback(false, 'say');
				notifyToast({ type: 'success', title: 'Test', message: 'Hello' });
				expect(mockSpeak).not.toHaveBeenCalled();
			});

			it('does not call speak when no command', () => {
				useNotificationStore.getState().setAudioFeedback(true, '');
				notifyToast({ type: 'success', title: 'Test', message: 'Hello' });
				expect(mockSpeak).not.toHaveBeenCalled();
			});

			it('does not call speak when message is empty', () => {
				useNotificationStore.getState().setAudioFeedback(true, 'say');
				notifyToast({ type: 'success', title: 'Test', message: '' });
				expect(mockSpeak).not.toHaveBeenCalled();
			});

			it('does not call speak when message is whitespace only', () => {
				useNotificationStore.getState().setAudioFeedback(true, 'say');
				notifyToast({ type: 'success', title: 'Test', message: '   ' });
				expect(mockSpeak).not.toHaveBeenCalled();
			});

			it('does not call speak when skipCustomNotification is true', () => {
				useNotificationStore.getState().setAudioFeedback(true, 'say');
				notifyToast({
					type: 'success',
					title: 'Test',
					message: 'Hello',
					skipCustomNotification: true,
				});
				expect(mockSpeak).not.toHaveBeenCalled();
			});
		});

		describe('triggerCustomNotification (audio without a visual toast)', () => {
			it('fires the command and returns true when enabled with content', () => {
				useNotificationStore.getState().setAudioFeedback(true, 'say');
				const fired = triggerCustomNotification('Task complete');
				expect(fired).toBe(true);
				expect(mockSpeak).toHaveBeenCalledWith('Task complete', 'say');
			});

			it('does not fire and returns false when disabled', () => {
				useNotificationStore.getState().setAudioFeedback(false, 'say');
				const fired = triggerCustomNotification('Task complete');
				expect(fired).toBe(false);
				expect(mockSpeak).not.toHaveBeenCalled();
			});

			it('does not fire when no command is configured', () => {
				useNotificationStore.getState().setAudioFeedback(true, '');
				const fired = triggerCustomNotification('Task complete');
				expect(fired).toBe(false);
				expect(mockSpeak).not.toHaveBeenCalled();
			});

			it('does not fire when message is empty or whitespace only', () => {
				useNotificationStore.getState().setAudioFeedback(true, 'say');
				expect(triggerCustomNotification('')).toBe(false);
				expect(triggerCustomNotification('   ')).toBe(false);
				expect(triggerCustomNotification(undefined)).toBe(false);
				expect(mockSpeak).not.toHaveBeenCalled();
			});

			it('never fires from a web-desktop client (the host owns the spoken cue)', () => {
				// The bridge refuses notification:speak, so firing here raised a
				// "Submission rejected" notice on every toast in the browser.
				mockIsWebDesktop.mockReturnValue(true);
				useNotificationStore.getState().setAudioFeedback(true, 'say');
				expect(triggerCustomNotification('Task complete')).toBe(false);
				expect(mockSpeak).not.toHaveBeenCalled();
			});
		});

		describe('OS notifications', () => {
			it('calls show when enabled', () => {
				notifyToast({ type: 'success', title: 'Done', message: 'Task complete.' });
				expect(mockShow).toHaveBeenCalledWith('Done', 'Task complete.', undefined, undefined);
			});

			it('does not call show when disabled', () => {
				useNotificationStore.getState().setOsNotifications(false);
				notifyToast({ type: 'success', title: 'Done', message: 'Task complete.' });
				expect(mockShow).not.toHaveBeenCalled();
			});

			it('does not call show when the toast opts out with skipOsNotification', () => {
				notifyToast({
					type: 'info',
					title: 'Toast Width: Large',
					message: 'Toasts now render 480-720px wide.',
					skipOsNotification: true,
				});
				expect(mockShow).not.toHaveBeenCalled();
			});

			it('still renders an in-app toast when the OS notification is skipped', () => {
				notifyToast({
					type: 'info',
					title: 'Toast Width: Large',
					message: 'Toasts now render 480-720px wide.',
					skipOsNotification: true,
				});
				expect(useNotificationStore.getState().toasts).toHaveLength(1);
			});

			it('uses project as notification title when available', () => {
				notifyToast({
					type: 'success',
					title: 'Done',
					message: 'Finished.',
					project: 'MyAgent',
				});
				expect(mockShow).toHaveBeenCalledWith('MyAgent', 'Finished.', undefined, undefined);
			});

			it('builds body with group prefix', () => {
				notifyToast({
					type: 'success',
					title: 'Done',
					message: 'Finished.',
					group: 'Backend',
				});
				expect(mockShow).toHaveBeenCalledWith('Done', 'Backend: Finished.', undefined, undefined);
			});

			it('builds body with tab prefix', () => {
				notifyToast({
					type: 'success',
					title: 'Done',
					message: 'Finished.',
					tabName: 'Tab1',
				});
				expect(mockShow).toHaveBeenCalledWith('Done', 'Tab1: Finished.', undefined, undefined);
			});

			it('builds body with group > tab prefix', () => {
				notifyToast({
					type: 'success',
					title: 'Done',
					message: 'Finished.',
					group: 'Backend',
					tabName: 'Tab1',
				});
				expect(mockShow).toHaveBeenCalledWith(
					'Done',
					'Backend > Tab1: Finished.',
					undefined,
					undefined
				);
			});

			it('uses short agentSessionId when no tabName', () => {
				notifyToast({
					type: 'success',
					title: 'Done',
					message: 'Finished.',
					agentSessionId: 'abcdefgh-1234-5678-9abc-def012345678',
				});
				expect(mockShow).toHaveBeenCalledWith('Done', 'abcdefgh: Finished.', undefined, undefined);
			});

			it('extracts first sentence from message', () => {
				notifyToast({
					type: 'success',
					title: 'Done',
					message: 'First sentence. Second sentence.',
				});
				expect(mockShow).toHaveBeenCalledWith('Done', 'First sentence.', undefined, undefined);
			});
		});

		describe('web-desktop OS notifications', () => {
			let notificationCtor: ReturnType<typeof vi.fn>;
			let requestPermission: ReturnType<typeof vi.fn>;

			// Install a fake Web Notifications API on both the global scope (the
			// store references bare `Notification`) and the mock window (the store's
			// `'Notification' in window` support check).
			function installNotificationApi(
				permission: NotificationPermission,
				requestResult: NotificationPermission = 'granted'
			) {
				notificationCtor = vi.fn();
				requestPermission = vi.fn().mockResolvedValue(requestResult);
				class MockNotification {
					onclick: (() => void) | null = null;
					static permission: NotificationPermission = permission;
					static requestPermission = requestPermission;
					constructor(title: string, options?: NotificationOptions) {
						notificationCtor(title, options);
					}
				}
				(globalThis as any).Notification = MockNotification;
				(globalThis as any).window.Notification = MockNotification;
			}

			// Let a suspended `await Notification.requestPermission()` continuation run.
			async function flushMicrotasks() {
				await Promise.resolve();
				await Promise.resolve();
			}

			beforeEach(() => {
				mockIsWebDesktop.mockReturnValue(true);
			});

			afterEach(() => {
				delete (globalThis as any).Notification;
				if ((globalThis as any).window) {
					delete (globalThis as any).window.Notification;
				}
			});

			it('shows a browser notification instead of the host bridge when granted', () => {
				installNotificationApi('granted');
				showOsNotification('Title', 'Body');
				expect(notificationCtor).toHaveBeenCalledWith('Title', { body: 'Body' });
				expect(mockShow).not.toHaveBeenCalled();
			});

			it('falls back to an in-app toast when permission is denied', () => {
				installNotificationApi('denied');
				const before = useNotificationStore.getState().toasts.length;
				showOsNotification('Title', 'Body');
				const toasts = useNotificationStore.getState().toasts;
				expect(toasts).toHaveLength(before + 1);
				expect(toasts[toasts.length - 1].message).toBe('Body');
				expect(notificationCtor).not.toHaveBeenCalled();
				expect(mockShow).not.toHaveBeenCalled();
			});

			it('does not add a fallback toast when fallbackToast is false', () => {
				installNotificationApi('denied');
				const before = useNotificationStore.getState().toasts.length;
				showOsNotification('Title', 'Body', undefined, undefined, { fallbackToast: false });
				expect(useNotificationStore.getState().toasts).toHaveLength(before);
				expect(mockShow).not.toHaveBeenCalled();
			});

			it('falls back to a toast when the Notification API is unavailable', () => {
				// No installNotificationApi(): the mock window has no Notification.
				const before = useNotificationStore.getState().toasts.length;
				showOsNotification('Title', 'Body');
				expect(useNotificationStore.getState().toasts).toHaveLength(before + 1);
				expect(mockShow).not.toHaveBeenCalled();
			});

			it('requests permission lazily when default, then shows on grant', async () => {
				installNotificationApi('default', 'granted');
				showOsNotification('Title', 'Body');
				expect(requestPermission).toHaveBeenCalledTimes(1);
				await flushMicrotasks();
				expect(notificationCtor).toHaveBeenCalledWith('Title', { body: 'Body' });
				expect(mockShow).not.toHaveBeenCalled();
			});

			it('never routes through the host bridge (show) in web-desktop', async () => {
				installNotificationApi('default', 'denied');
				showOsNotification('Title', 'Body');
				await flushMicrotasks();
				expect(mockShow).not.toHaveBeenCalled();
			});

			it('notifyToast uses the browser notification when granted', () => {
				installNotificationApi('granted');
				notifyToast({ type: 'success', title: 'Done', message: 'Task complete.' });
				expect(notificationCtor).toHaveBeenCalledWith('Done', { body: 'Task complete.' });
				expect(mockShow).not.toHaveBeenCalled();
			});

			it('notifyToast keeps a single toast (no duplicate) when denied', () => {
				installNotificationApi('denied');
				notifyToast({ type: 'success', title: 'Done', message: 'Task complete.' });
				// Just the one visible toast - the failed web notification must not
				// spawn a second fallback toast.
				expect(useNotificationStore.getState().toasts).toHaveLength(1);
				expect(mockShow).not.toHaveBeenCalled();
			});
		});

		describe('auto-dismiss', () => {
			it('removes toast after duration', () => {
				notifyToast({ type: 'success', title: 'Test', message: 'msg' });
				expect(useNotificationStore.getState().toasts).toHaveLength(1);
				const toast = useNotificationStore.getState().toasts[0];
				vi.advanceTimersByTime(toast.duration!);
				expect(useNotificationStore.getState().toasts).toHaveLength(0);
			});

			it('does not auto-dismiss when duration is 0', () => {
				useNotificationStore.getState().setDefaultDuration(0);
				notifyToast({ type: 'success', title: 'Test', message: 'msg' });
				vi.advanceTimersByTime(60000);
				expect(useNotificationStore.getState().toasts).toHaveLength(1);
			});

			it('does not set timer when toasts disabled', () => {
				useNotificationStore.getState().setDefaultDuration(-1);
				notifyToast({ type: 'success', title: 'Test', message: 'msg' });
				// No timer set, no toast in queue
				expect(useNotificationStore.getState().toasts).toHaveLength(0);
			});
		});
	});

	// ==========================================================================
	// Selectors
	// ==========================================================================

	describe('store state access', () => {
		it('toasts array reflects addToast calls', () => {
			useNotificationStore.getState().addToast(createToast({ id: 'a' }));
			expect(useNotificationStore.getState().toasts).toHaveLength(1);
		});

		it('toasts length reflects count', () => {
			useNotificationStore.getState().addToast(createToast({ id: 'a' }));
			useNotificationStore.getState().addToast(createToast({ id: 'b' }));
			expect(useNotificationStore.getState().toasts).toHaveLength(2);
		});

		it('config object exposes defaults', () => {
			const { config } = useNotificationStore.getState();
			expect(config.defaultDuration).toBe(20);
			expect(config.osNotificationsEnabled).toBe(true);
		});
	});

	// ==========================================================================
	// Non-React access
	// ==========================================================================

	describe('non-React access', () => {
		it('useNotificationStore.getState() returns current state', () => {
			notifyToast({ type: 'info', title: 'Test', message: 'msg' });
			expect(useNotificationStore.getState().toasts).toHaveLength(1);
		});

		it('useNotificationStore.getState() exposes working action references', () => {
			useNotificationStore.getState().addToast(createToast({ id: 'from-actions' }));
			expect(useNotificationStore.getState().toasts[0].id).toBe('from-actions');
		});

		it('useNotificationStore.getState().clearToasts works', () => {
			notifyToast({ type: 'info', title: 'A', message: 'a' });
			useNotificationStore.getState().clearToasts();
			expect(useNotificationStore.getState().toasts).toHaveLength(0);
		});
	});

	// ==========================================================================
	// Action stability
	// ==========================================================================

	describe('action stability', () => {
		it('action references are stable across state changes', () => {
			const actions1 = useNotificationStore.getState();
			notifyToast({ type: 'info', title: 'Change', message: 'msg' });
			const actions2 = useNotificationStore.getState();
			expect(actions1.addToast).toBe(actions2.addToast);
			expect(actions1.removeToast).toBe(actions2.removeToast);
			expect(actions1.clearToasts).toBe(actions2.clearToasts);
			expect(actions1.setDefaultDuration).toBe(actions2.setDefaultDuration);
			expect(actions1.setAudioFeedback).toBe(actions2.setAudioFeedback);
			expect(actions1.setOsNotifications).toBe(actions2.setOsNotifications);
			expect(actions1.setIdleNotification).toBe(actions2.setIdleNotification);
		});
	});

	// ==========================================================================
	// Store reset
	// ==========================================================================

	describe('store reset', () => {
		it('can reset entire store', () => {
			notifyToast({ type: 'info', title: 'A', message: 'a' });
			useNotificationStore.getState().setAudioFeedback(true, 'say');

			useNotificationStore.setState({
				toasts: [],
				config: {
					defaultDuration: 20,
					audioFeedbackEnabled: false,
					audioFeedbackCommand: '',
					osNotificationsEnabled: true,
					idleNotificationEnabled: false,
					idleNotificationCommand: '',
				},
			});

			expect(useNotificationStore.getState().toasts).toEqual([]);
			expect(useNotificationStore.getState().config.audioFeedbackEnabled).toBe(false);
		});
	});

	// ==========================================================================
	// Config and toast isolation
	// ==========================================================================

	describe('config and toast isolation', () => {
		it('config changes do not affect toasts array reference', () => {
			notifyToast({ type: 'info', title: 'A', message: 'a' });
			const toastsRef = useNotificationStore.getState().toasts;
			useNotificationStore.getState().setDefaultDuration(5);
			expect(useNotificationStore.getState().toasts).toBe(toastsRef);
		});

		it('toast changes do not affect config reference', () => {
			const configRef = useNotificationStore.getState().config;
			notifyToast({ type: 'info', title: 'A', message: 'a' });
			expect(useNotificationStore.getState().config).toBe(configRef);
		});
	});

	// ==========================================================================
	// Error resilience
	// ==========================================================================

	describe('error resilience', () => {
		it('notifyToast works when window.maestro is undefined', () => {
			(globalThis as any).window = {};
			const id = notifyToast({ type: 'info', title: 'Test', message: 'msg' });
			expect(id).toBeDefined();
			expect(useNotificationStore.getState().toasts).toHaveLength(1);
		});

		it('notifyToast works when window.maestro.logger is undefined', () => {
			(globalThis as any).window = { maestro: {} };
			const id = notifyToast({ type: 'info', title: 'Test', message: 'msg' });
			expect(id).toBeDefined();
			expect(useNotificationStore.getState().toasts).toHaveLength(1);
		});

		it('notifyToast works when window.maestro.notification is undefined', () => {
			(globalThis as any).window = {
				maestro: { logger: { toast: mockLoggerToast } },
			};
			useNotificationStore.getState().setAudioFeedback(true, 'say');
			const id = notifyToast({ type: 'info', title: 'Test', message: 'Speak me' });
			expect(id).toBeDefined();
			expect(mockSpeak).not.toHaveBeenCalled();
		});

		it('handles speak() rejection gracefully', async () => {
			const consoleSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
			mockSpeak.mockRejectedValueOnce(new Error('speak failed'));
			useNotificationStore.getState().setAudioFeedback(true, 'say');
			notifyToast({ type: 'info', title: 'Test', message: 'Hello' });

			// Flush the microtask queue so the .catch handler runs
			await vi.advanceTimersByTimeAsync(0);
			expect(consoleSpy).toHaveBeenCalledWith(
				'[notificationStore] Custom notification failed:',
				undefined,
				expect.any(Error)
			);
			consoleSpy.mockRestore();
		});

		it('handles show() rejection gracefully', async () => {
			const consoleSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
			mockShow.mockRejectedValueOnce(new Error('show failed'));
			notifyToast({ type: 'info', title: 'Test', message: 'Hello' });

			await vi.advanceTimersByTimeAsync(0);
			expect(consoleSpy).toHaveBeenCalledWith(
				'[notificationStore] Failed to show OS notification:',
				undefined,
				expect.any(Error)
			);
			consoleSpy.mockRestore();
		});
	});

	// ==========================================================================
	// notifyToast - logging disabled reason variants
	// ==========================================================================

	describe('notifyToast logging disabled reasons', () => {
		it('logs no-command reason when audio enabled but no command', () => {
			useNotificationStore.getState().setAudioFeedback(true, '');
			notifyToast({ type: 'info', title: 'Test', message: 'Hello' });
			expect(mockLoggerToast).toHaveBeenCalledWith(
				'Test',
				expect.objectContaining({
					audioNotification: expect.objectContaining({
						enabled: false,
						reason: 'no-command',
					}),
				})
			);
		});

		it('logs opted-out reason when skipCustomNotification is true', () => {
			useNotificationStore.getState().setAudioFeedback(true, 'say');
			notifyToast({ type: 'info', title: 'Test', message: 'Hello', skipCustomNotification: true });
			expect(mockLoggerToast).toHaveBeenCalledWith(
				'Test',
				expect.objectContaining({
					audioNotification: expect.objectContaining({
						enabled: false,
						reason: 'opted-out',
					}),
				})
			);
		});

		it('logs no-content reason when message is empty', () => {
			useNotificationStore.getState().setAudioFeedback(true, 'say');
			notifyToast({ type: 'info', title: 'Test', message: '' });
			expect(mockLoggerToast).toHaveBeenCalledWith(
				'Test',
				expect.objectContaining({
					audioNotification: expect.objectContaining({
						enabled: false,
						reason: 'no-content',
					}),
				})
			);
		});
	});

	// ==========================================================================
	// notifyToast - OS notification body construction
	// ==========================================================================

	describe('notifyToast OS notification body variants', () => {
		it('passes terminal navigation to the native notification without navigating yet', () => {
			const clickAction = {
				kind: 'open-terminal' as const,
				sessionId: 'agent-1',
				tabRef: 'term-1',
			};
			notifyToast({
				title: 'Terminal needs your input',
				message: 'Waiting for a password.',
				project: 'MyAgent',
				tabName: 'Sudo',
				sessionId: 'agent-1',
				clickAction,
			});
			expect(mockShow).toHaveBeenCalledWith(
				'MyAgent',
				'Sudo: Waiting for a password.',
				'agent-1',
				undefined,
				clickAction
			);
		});

		it('builds body with group + project + tabName', () => {
			notifyToast({
				type: 'success',
				title: 'Done',
				message: 'Finished.',
				group: 'Backend',
				project: 'MyAgent',
				tabName: 'Tab2',
			});
			// project overrides title
			expect(mockShow).toHaveBeenCalledWith(
				'MyAgent',
				'Backend > Tab2: Finished.',
				undefined,
				undefined
			);
		});

		it('builds body with no prefix when no metadata', () => {
			notifyToast({
				type: 'success',
				title: 'Done',
				message: 'Finished.',
			});
			expect(mockShow).toHaveBeenCalledWith('Done', 'Finished.', undefined, undefined);
		});

		it('handles message with no sentence-ending punctuation', () => {
			notifyToast({
				type: 'success',
				title: 'Done',
				message: 'No period here',
			});
			expect(mockShow).toHaveBeenCalledWith('Done', 'No period here', undefined, undefined);
		});
	});

	// ==========================================================================
	// notifyToast - optional field passthrough
	// ==========================================================================

	describe('notifyToast field passthrough', () => {
		it('preserves sessionId, tabId, actionUrl, actionLabel on toast', () => {
			notifyToast({
				type: 'success',
				title: 'PR Created',
				message: 'Pull request opened.',
				sessionId: 'sess-1',
				tabId: 'tab-1',
				actionUrl: 'https://github.com/org/repo/pull/1',
				actionLabel: 'View PR',
			});
			const toast = useNotificationStore.getState().toasts[0];
			expect(toast.sessionId).toBe('sess-1');
			expect(toast.tabId).toBe('tab-1');
			expect(toast.actionUrl).toBe('https://github.com/org/repo/pull/1');
			expect(toast.actionLabel).toBe('View PR');
		});

		it('preserves taskDuration on toast', () => {
			notifyToast({
				type: 'success',
				title: 'Done',
				message: 'Complete.',
				taskDuration: 5000,
			});
			const toast = useNotificationStore.getState().toasts[0];
			expect(toast.taskDuration).toBe(5000);
		});

		it('preserves clickAction (jump-session) on toast', () => {
			notifyToast({
				type: 'info',
				title: 'Agent ready',
				message: 'Click to jump.',
				clickAction: { kind: 'jump-session', sessionId: 'sess-9', tabId: 'tab-3' },
			});
			const toast = useNotificationStore.getState().toasts[0];
			expect(toast.clickAction).toEqual({
				kind: 'jump-session',
				sessionId: 'sess-9',
				tabId: 'tab-3',
			});
		});

		it('preserves clickAction (open-file) on toast', () => {
			notifyToast({
				type: 'info',
				title: 'Diff ready',
				message: 'Open the patch.',
				clickAction: { kind: 'open-file', sessionId: 'sess-9', path: '/tmp/foo.ts' },
			});
			const toast = useNotificationStore.getState().toasts[0];
			expect(toast.clickAction).toEqual({
				kind: 'open-file',
				sessionId: 'sess-9',
				path: '/tmp/foo.ts',
			});
		});

		it('preserves clickAction (open-url) on toast', () => {
			notifyToast({
				type: 'info',
				title: 'Run finished',
				message: 'View logs.',
				clickAction: { kind: 'open-url', url: 'https://example.com/logs' },
			});
			const toast = useNotificationStore.getState().toasts[0];
			expect(toast.clickAction).toEqual({
				kind: 'open-url',
				url: 'https://example.com/logs',
			});
		});
	});

	// ==========================================================================
	// notifyToast - concurrent auto-dismiss timers
	// ==========================================================================

	describe('notifyToast concurrent auto-dismiss', () => {
		it('dismisses multiple toasts at their own durations independently', () => {
			useNotificationStore.getState().setDefaultDuration(5);
			notifyToast({ type: 'info', title: 'A', message: 'a', duration: 2000 });
			notifyToast({ type: 'info', title: 'B', message: 'b', duration: 4000 });
			notifyToast({ type: 'info', title: 'C', message: 'c', duration: 6000 });

			expect(useNotificationStore.getState().toasts).toHaveLength(3);

			vi.advanceTimersByTime(2000);
			expect(useNotificationStore.getState().toasts).toHaveLength(2);
			expect(useNotificationStore.getState().toasts.map((t) => t.title)).toEqual(['B', 'C']);

			vi.advanceTimersByTime(2000);
			expect(useNotificationStore.getState().toasts).toHaveLength(1);
			expect(useNotificationStore.getState().toasts[0].title).toBe('C');

			vi.advanceTimersByTime(2000);
			expect(useNotificationStore.getState().toasts).toHaveLength(0);
		});

		it('manual removal does not break pending auto-dismiss timer', () => {
			notifyToast({ type: 'info', title: 'A', message: 'a', duration: 5000 });
			const toastId = useNotificationStore.getState().toasts[0].id;

			// Remove manually before timer fires
			useNotificationStore.getState().removeToast(toastId);
			expect(useNotificationStore.getState().toasts).toHaveLength(0);

			// Timer fires but toast already gone - should not error
			vi.advanceTimersByTime(5000);
			expect(useNotificationStore.getState().toasts).toHaveLength(0);
		});
	});

	// ==========================================================================
	// notifyToast - duration edge cases
	// ==========================================================================

	describe('notifyToast duration edge cases', () => {
		it('explicit duration 0 means never dismiss', () => {
			notifyToast({ type: 'info', title: 'Sticky', message: 'msg', duration: 0 });
			const toast = useNotificationStore.getState().toasts[0];
			expect(toast.duration).toBe(0);

			vi.advanceTimersByTime(60000);
			expect(useNotificationStore.getState().toasts).toHaveLength(1);
		});

		it('explicit duration overrides disabled default (-1)', () => {
			useNotificationStore.getState().setDefaultDuration(-1);
			// Toasts with explicit duration are still skipped from queue when disabled
			notifyToast({ type: 'info', title: 'Explicit', message: 'msg', duration: 3000 });
			// defaultDuration -1 disables the entire queue
			expect(useNotificationStore.getState().toasts).toHaveLength(0);
		});
	});

	// ==========================================================================
	// Notification history (the notification center's backing list)
	// ==========================================================================

	describe('notification history', () => {
		const history = () => useNotificationStore.getState().history;

		beforeEach(() => {
			installLocalStorageMock();
			useNotificationStore.setState({ history: [], notificationCenterOpen: false });
		});

		it('persists the web inbox locally despite private host history APIs in the preload', async () => {
			mockIsWebDesktop.mockReturnValue(true);
			const changeHistory = vi.fn().mockResolvedValue({ success: false });
			const onHistoryChanged = vi.fn(() => () => {});
			Object.assign(window.maestro.notification, { changeHistory, onHistoryChanged });
			const dispose = startNotificationHistorySync();
			const id = notifyToast({ title: 'Remote completion', message: 'Ready', historyOnly: true });
			await flushNotificationHistoryWrites();
			expect(loadNotificationHistory()).toMatchObject([
				{ id, title: 'Remote completion', read: false },
			]);
			useNotificationStore.getState().markNotificationRead(id);
			expect(loadNotificationHistory()).toMatchObject([{ id, read: true }]);
			useNotificationStore.getState().clearNotificationHistory();
			expect(loadNotificationHistory()).toEqual([]);
			expect(useNotificationStore.getState().historyPersistenceFailed).toBe(false);
			expect(changeHistory).not.toHaveBeenCalled();
			expect(onHistoryChanged).not.toHaveBeenCalled();
			dispose();
		});

		it('records every toast as unread, newest first', () => {
			notifyToast({ type: 'info', title: 'First', message: 'a' });
			notifyToast({ type: 'error', title: 'Second', message: 'b' });

			expect(history().map((n) => n.title)).toEqual(['Second', 'First']);
			expect(history().every((n) => !n.read)).toBe(true);
			expect(selectUnreadNotificationCount(useNotificationStore.getState())).toBe(2);
		});

		it('keeps the entry after the toast leaves the screen', () => {
			const id = notifyToast({ type: 'info', title: 'Gone', message: 'msg', duration: 1000 });
			vi.advanceTimersByTime(1000);

			expect(useNotificationStore.getState().toasts).toHaveLength(0);
			expect(history().map((n) => n.id)).toEqual([id]);
			expect(history()[0].read).toBe(false);
		});

		it('still records when toasts are turned off, so the inbox is the only surface', () => {
			useNotificationStore.getState().setDefaultDuration(-1);
			notifyToast({ type: 'info', title: 'Inbox only', message: 'msg' });

			expect(useNotificationStore.getState().toasts).toHaveLength(0);
			expect(history()).toHaveLength(1);
		});

		it('records nothing while the Notification Center is off, but still shows the toast', () => {
			useNotificationStore.getState().setHistoryEnabled(false);
			notifyToast({ type: 'info', title: 'Unrecorded', message: 'msg' });
			notifyToast({ type: 'info', title: 'History only', message: 'msg', historyOnly: true });

			expect(useNotificationStore.getState().toasts.map((t) => t.title)).toEqual(['Unrecorded']);
			expect(history()).toHaveLength(0);
		});

		it('closes the inbox when the Notification Center turns off, keeping its history', () => {
			notifyToast({ type: 'info', title: 'Kept', message: 'msg' });
			useNotificationStore.setState({
				notificationCenterOpen: true,
				notificationCenterExpandedId: history()[0].id,
			});

			useNotificationStore.getState().setHistoryEnabled(false);

			const state = useNotificationStore.getState();
			expect(state.config.historyEnabled).toBe(false);
			expect(state.notificationCenterOpen).toBe(false);
			expect(state.notificationCenterExpandedId).toBeNull();
			expect(history().map((n) => n.title)).toEqual(['Kept']);
		});

		it('leaves a skipHistory toast out', () => {
			notifyToast({ type: 'info', title: 'Preview', message: 'msg', skipHistory: true });

			expect(useNotificationStore.getState().toasts).toHaveLength(1);
			expect(history()).toHaveLength(0);
		});

		it('drops the oldest entries past the limit', () => {
			for (let i = 0; i < NOTIFICATION_HISTORY_LIMIT + 5; i++) {
				notifyToast({ type: 'info', title: `n${i}`, message: 'msg' });
			}

			expect(history()).toHaveLength(NOTIFICATION_HISTORY_LIMIT);
			expect(history()[0].title).toBe(`n${NOTIFICATION_HISTORY_LIMIT + 4}`);
			expect(history().at(-1)!.title).toBe('n5');
		});

		it('bulk dismissal marks only visible entries read and persists that state', () => {
			const expired = notifyToast({ title: 'Expired', message: '', duration: 1000 });
			vi.advanceTimersByTime(1000);
			const visible = notifyToast({ title: 'Visible', message: '', dismissible: true });
			useNotificationStore.getState().clearToasts();
			expect(history().find((n) => n.id === expired)!.read).toBe(false);
			expect(history().find((n) => n.id === visible)!.read).toBe(true);
			expect(loadNotificationHistory().find((n) => n.id === visible)!.read).toBe(true);
		});

		it('drops malformed persisted action and identity fields', () => {
			notifyToast({
				title: 'Valid',
				message: '',
				clickAction: { kind: 'open-url', url: 'https://example.com' },
			});
			const valid = history()[0];
			localStorage.setItem(
				NOTIFICATION_HISTORY_STORAGE_KEY,
				JSON.stringify([
					{ ...valid, id: 'bad-action', clickAction: { kind: 'open-file' } },
					{ ...valid, id: 'bad-source', sessionId: {} },
					{ ...valid, id: 'bad-callback', onClick: 'not a function' },
					valid,
				])
			);
			expect(loadNotificationHistory()).toEqual([valid]);
		});

		it('marks one entry read and leaves the rest', () => {
			const first = notifyToast({ type: 'info', title: 'First', message: 'a' });
			notifyToast({ type: 'info', title: 'Second', message: 'b' });

			useNotificationStore.getState().markNotificationRead(first);

			expect(history().find((n) => n.id === first)!.read).toBe(true);
			expect(selectUnreadNotificationCount(useNotificationStore.getState())).toBe(1);
		});

		it('keeps the same array when marking read changes nothing', () => {
			const id = notifyToast({ type: 'info', title: 'First', message: 'a' });
			useNotificationStore.getState().markNotificationRead(id);
			const before = history();

			useNotificationStore.getState().markNotificationRead(id);
			useNotificationStore.getState().markNotificationRead('missing');
			useNotificationStore.getState().markAllNotificationsRead();

			expect(history()).toBe(before);
		});

		it('marks everything read and clears', () => {
			notifyToast({ type: 'info', title: 'First', message: 'a' });
			notifyToast({ type: 'info', title: 'Second', message: 'b' });

			useNotificationStore.getState().markAllNotificationsRead();
			expect(selectUnreadNotificationCount(useNotificationStore.getState())).toBe(0);
			expect(history()).toHaveLength(2);

			useNotificationStore.getState().clearNotificationHistory();
			expect(history()).toHaveLength(0);
		});

		it('clearing the history leaves visible toasts alone', () => {
			notifyToast({ type: 'info', title: 'Sticky', message: 'a', duration: 0 });
			useNotificationStore.getState().clearNotificationHistory();

			expect(useNotificationStore.getState().toasts).toHaveLength(1);
		});

		it('persists the history without its onClick callback and reads it back', () => {
			const id = notifyToast({
				type: 'info',
				title: 'Saved',
				message: 'msg',
				sessionId: 'agent-1',
				onClick: () => {},
			});
			useNotificationStore.getState().markNotificationRead(id);

			const restored = loadNotificationHistory();
			expect(restored).toHaveLength(1);
			expect(restored[0]).toMatchObject({ id, title: 'Saved', sessionId: 'agent-1', read: true });
			expect(restored[0].onClick).toBeUndefined();
		});

		it('normalizes optional click-action fields with the canonical parser', () => {
			notifyToast({ title: 'Source', message: '' });
			localStorage.setItem(
				NOTIFICATION_HISTORY_STORAGE_KEY,
				JSON.stringify([
					{
						...history()[0],
						clickAction: {
							kind: 'jump-session',
							sessionId: 'agent-1',
							tabId: {},
							unexpected: true,
						},
					},
				])
			);
			expect(loadNotificationHistory()[0].clickAction).toEqual({
				kind: 'jump-session',
				sessionId: 'agent-1',
				tabId: undefined,
			});
		});

		it('reports failed durable clearing and recovers after a successful write', () => {
			notifyToast({ title: 'Saved', message: '' });
			const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
				throw new Error('Storage denied');
			});
			useNotificationStore.getState().clearNotificationHistory();
			expect(history()).toEqual([]);
			expect(useNotificationStore.getState().historyPersistenceFailed).toBe(true);
			expect(loadNotificationHistory()).toHaveLength(1);
			setItem.mockRestore();
			useNotificationStore.getState().clearNotificationHistory();
			expect(useNotificationStore.getState().historyPersistenceFailed).toBe(false);
			expect(loadNotificationHistory()).toEqual([]);
		});

		it('ignores a stored value that is not a list of records', () => {
			localStorage.setItem(NOTIFICATION_HISTORY_STORAGE_KEY, '{not json');
			expect(loadNotificationHistory()).toEqual([]);

			localStorage.setItem(
				NOTIFICATION_HISTORY_STORAGE_KEY,
				JSON.stringify([{ id: 'x' }, null, 'nope'])
			);
			expect(loadNotificationHistory()).toEqual([]);
		});
	});
});

describe('history-only completion recording', () => {
	beforeEach(() => {
		installLocalStorageMock();
	});

	it('persists an entry without a popup, audio, OS notification, or expiry timer', () => {
		useNotificationStore.setState({ history: [] });
		useNotificationStore.getState().setAudioFeedback(true, 'say');
		const timeout = vi.spyOn(globalThis, 'setTimeout');
		const id = notifyToast({ title: 'Complete', message: 'Reply finished', historyOnly: true });
		expect(useNotificationStore.getState().history).toEqual([
			expect.objectContaining({ id, read: false }),
		]);
		expect(useNotificationStore.getState().toasts).toEqual([]);
		expect(mockSpeak).not.toHaveBeenCalled();
		expect(mockShow).not.toHaveBeenCalled();
		expect(timeout.mock.calls.some(([, delay]) => Number(delay) > 0)).toBe(false);
		expect(loadNotificationHistory()).toEqual([expect.objectContaining({ id })]);
		timeout.mockRestore();
	});
});
