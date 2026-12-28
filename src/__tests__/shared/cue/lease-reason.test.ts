import { describe, it, expect } from 'vitest';
import {
	formatCueStartFailureReason,
	formatUnreadableLeaseReason,
	isCueDbFromNewerBuildError,
	isCueStartFailureReason,
	isUnreadableLeaseReason,
} from '../../../shared/cue/lease-reason';

describe('lease-reason', () => {
	describe('unreadable lease', () => {
		it('round-trips through its predicate', () => {
			const reason = formatUnreadableLeaseReason('EBUSY');
			expect(isUnreadableLeaseReason(reason)).toBe(true);
			expect(isCueStartFailureReason(reason)).toBe(false);
		});
	});

	describe('isCueDbFromNewerBuildError', () => {
		it('matches the receipt reader floor a Release Candidate installs', () => {
			expect(
				isCueDbFromNewerBuildError(new Error('no such function: maestro_cue_receipt_reader'))
			).toBe(true);
		});

		it('matches any future maestro_cue_ fence function', () => {
			expect(isCueDbFromNewerBuildError('no such function: maestro_cue_something_new')).toBe(true);
		});

		it('does not match unrelated SQLite errors', () => {
			expect(isCueDbFromNewerBuildError(new Error('no such function: json_extract'))).toBe(false);
			expect(isCueDbFromNewerBuildError(new Error('database disk image is malformed'))).toBe(false);
		});
	});

	describe('formatCueStartFailureReason', () => {
		it('tells the user a newer build upgraded the database and what to do', () => {
			const reason = formatCueStartFailureReason(
				new Error('no such function: maestro_cue_receipt_reader')
			);
			expect(isCueStartFailureReason(reason)).toBe(true);
			expect(isUnreadableLeaseReason(reason)).toBe(false);
			expect(reason).toContain('upgraded by a newer Maestro build');
			expect(reason).toContain('move cue.db');
			// Callers append their own punctuation.
			expect(reason.endsWith('.')).toBe(false);
		});

		it('names the raw error for any other open failure', () => {
			const reason = formatCueStartFailureReason(new Error('disk full'));
			expect(isCueStartFailureReason(reason)).toBe(true);
			expect(reason).toContain('(disk full)');
		});
	});
});
