/**
 * Schedule helpers shared by the scheduled trigger source.
 *
 * The math lives in `src/shared/cue/schedule-math.ts` so the Scheduled Tasks
 * list, the Cue fleet summary and the CLI project fires with the same code the
 * engine fires with. This module re-exports it for the main-process importers.
 */

export {
	calculateNextScheduledTime,
	getDayName,
	type ScheduleDayName,
} from '../../../shared/cue/schedule-math';
