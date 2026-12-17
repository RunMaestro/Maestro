/**
 * The backup notice after a SQLite viewer's first write.
 *
 * The backup is the user's only way back from a bad edit, so where it went
 * must reach them even with in-app toasts off: the notice asks for a Center
 * Flash in that case instead of landing only in the Notification Center.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const notifyToast = vi.fn();
vi.mock('../../../../renderer/stores/notificationStore', () => ({
	notifyToast: (...args: unknown[]) => notifyToast(...args),
}));

import { announceSqliteBackup } from '../../../../renderer/components/SqliteViewer/sqliteWriteNotice';

describe('announceSqliteBackup', () => {
	beforeEach(() => {
		notifyToast.mockClear();
	});

	it('names the backup path and still shows with toasts off', () => {
		announceSqliteBackup({ path: '/tmp/app.db.maestro-backup', bytes: 2048, createdAt: 0 });

		expect(notifyToast).toHaveBeenCalledTimes(1);
		const toast = notifyToast.mock.calls[0][0];
		expect(toast.message).toContain('/tmp/app.db.maestro-backup');
		expect(toast.flashWhenToastsOff).toBe(true);
	});

	it('says nothing for a write that took no backup', () => {
		announceSqliteBackup(undefined);
		expect(notifyToast).not.toHaveBeenCalled();
	});
});
