/**
 * Tests for src/shared/synopsis.ts
 *
 * Coverage:
 * - parseSynopsis: Parse synopsis response into summary and full text
 * - NOTHING_TO_REPORT: Sentinel token constant
 * - isFailedSynopsisResponse: Provider error vs. real synopsis
 */

import { describe, it, expect } from 'vitest';
import { parseSynopsis, NOTHING_TO_REPORT, isFailedSynopsisResponse } from '../../shared/synopsis';

// Local alias mirroring the (now-internal) ParsedSynopsis shape returned by
// parseSynopsis. Kept in sync with shared/synopsis.ts.
type ParsedSynopsis = ReturnType<typeof parseSynopsis>;

describe('synopsis', () => {
	describe('parseSynopsis', () => {
		describe('proper format parsing', () => {
			it('should parse response with Summary and Details sections', () => {
				const response =
					'**Summary:** Fixed the authentication bug\n\n**Details:** Updated the login handler to properly validate tokens and handle edge cases.';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Fixed the authentication bug');
				expect(result.fullSynopsis).toBe(
					'Fixed the authentication bug\n\nUpdated the login handler to properly validate tokens and handle edge cases.'
				);
				expect(result.nothingToReport).toBe(false);
			});

			it('should parse response with Summary only', () => {
				const response = '**Summary:** No changes made.';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('No changes made.');
				expect(result.fullSynopsis).toBe('No changes made.');
				expect(result.nothingToReport).toBe(false);
			});

			it('should handle case-insensitive section headers', () => {
				const response = '**SUMMARY:** All tests pass\n\n**DETAILS:** Ran full test suite.';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('All tests pass');
				expect(result.fullSynopsis).toBe('All tests pass\n\nRan full test suite.');
			});

			it('should handle multiline Details section', () => {
				const response = `**Summary:** Refactored component

**Details:** Made several changes:
- Updated state management
- Fixed prop types
- Added new tests`;

				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Refactored component');
				expect(result.fullSynopsis).toContain('Made several changes:');
				expect(result.fullSynopsis).toContain('- Updated state management');
			});
		});

		describe('ANSI code cleaning', () => {
			it('should strip ANSI color codes', () => {
				const response = '\x1b[32m**Summary:**\x1b[0m Test passed\n\n**Details:** All green.';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Test passed');
				expect(result.fullSynopsis).toBe('Test passed\n\nAll green.');
			});

			it('should handle multiple ANSI codes', () => {
				const response = '\x1b[1m\x1b[36m**Summary:**\x1b[0m \x1b[33mWarning handled\x1b[0m';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Warning handled');
			});

			it('should handle complex ANSI sequences', () => {
				const response = '\x1b[38;5;196m**Summary:**\x1b[0m Critical fix applied';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Critical fix applied');
			});
		});

		describe('box drawing character cleaning', () => {
			it('should strip horizontal box lines', () => {
				const response = '─────────────────\n**Summary:** Task complete\n─────────────────';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Task complete');
			});

			it('should strip vertical box characters', () => {
				const response = '│**Summary:** Task done│';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Task done');
			});

			it('should strip corner and junction box characters', () => {
				const response = '┌──────────┐\n│**Summary:** Test│\n└──────────┘';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Test');
			});

			it('should strip mixed box drawing characters', () => {
				const response = '├──┬──┤\n│**Summary:** Mixed box│\n├──┴──┤';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Mixed box');
			});
		});

		describe('combined ANSI and box character cleaning', () => {
			it('should clean both ANSI codes and box characters together', () => {
				const response =
					'\x1b[32m───────────────────\x1b[0m\n│**Summary:** Test summary│\n└──────────────────┘';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Test summary');
			});
		});

		describe('conversational filler filtering', () => {
			it('should skip "Excellent!" and use next meaningful line', () => {
				const response = 'Excellent!\n\nThe markdown generation is working perfectly.';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('The markdown generation is working perfectly.');
			});

			it('should skip "Perfect!" and use next meaningful line', () => {
				const response = 'Perfect!\n\nAll tests are passing now.';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('All tests are passing now.');
			});

			it('should skip multiple filler words at start', () => {
				const response = 'Great!\n\nExcellent!\n\nFixed the authentication bug in login handler.';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Fixed the authentication bug in login handler.');
			});

			it('should skip filler with exclamation marks and variations', () => {
				const fillers = [
					'Excellent!',
					'Perfect!',
					'Great!',
					'Awesome!',
					'Done!',
					'Wonderful!',
					'Fantastic!',
				];

				for (const filler of fillers) {
					const response = `${filler}\n\nActual content here.`;
					const result = parseSynopsis(response);
					expect(result.shortSummary).toBe('Actual content here.');
				}
			});

			it('should skip phrase fillers like "Looks good!"', () => {
				const response = 'Looks good!\n\nUpdated the config file with new settings.';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Updated the config file with new settings.');
			});

			it('should skip "All done!" style fillers', () => {
				const response = 'All done!\n\nRefactored the component to use hooks.';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Refactored the component to use hooks.');
			});

			it('should fall back to "Task completed" if only filler exists', () => {
				const response = 'Excellent!';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Task completed');
			});
		});

		describe('Details-headline rescue', () => {
			it('should promote bolded Details headline when Summary ends with "Task complete."', () => {
				const response =
					'**Summary:** The playbook file is gitignored - no commit needed for that. Task complete.\n\n**Details:** **Added maestro-p session-id discovery (session-watcher.ts)** - phase 1, task 6 of the maestro-p playbook.';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe(
					'Added maestro-p session-id discovery (session-watcher.ts)'
				);
				// Body is preserved as-is so HistoryDetailModal continues to show
				// the model's original formatting.
				expect(result.fullSynopsis).toContain('phase 1, task 6 of the maestro-p playbook');
				expect(result.fullSynopsis).toContain('**Added maestro-p');
			});

			it('should promote bolded Details headline when Summary is "Checkbox flipped..."', () => {
				const response =
					'**Summary:** Checkbox flipped to [x]. Task done.\n\n**Details:** **Implemented the maestro-p stream-json emitter (phase 1, task 5)** with full event coverage.';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe(
					'Implemented the maestro-p stream-json emitter (phase 1, task 5)'
				);
				expect(result.fullSynopsis).toContain('full event coverage');
			});

			it('should promote markdown heading from Details when Summary is "Pushed cleanly..."', () => {
				const response =
					'**Summary:** Pushed cleanly. Per playbook instructions, I exit after one task.\n\n**Details:** ## Implemented the maestro-p TUI driver core (phase 1 task 3)\nThe new TuiDriver class spawns claude via node-pty.';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe(
					'Implemented the maestro-p TUI driver core (phase 1 task 3)'
				);
				expect(result.fullSynopsis).toContain('spawns claude via node-pty');
			});

			it('should leave wrap-up Summary alone when Details has no leading headline', () => {
				const response =
					'**Summary:** Task complete.\n\n**Details:** Updated the config file with new timeouts.';
				const result = parseSynopsis(response);

				// No headline to promote, so wrap-up Summary stays as-is rather than
				// falling all the way to the generic "Task completed" default.
				expect(result.shortSummary).toBe('Task complete.');
				expect(result.fullSynopsis).toContain('Updated the config file');
			});

			it('should not promote when Summary is already strong', () => {
				const response =
					'**Summary:** Fixed login validation bug in auth handler\n\n**Details:** **Some secondary heading** with more detail.';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Fixed login validation bug in auth handler');
				// Details preserved verbatim since Summary was fine
				expect(result.fullSynopsis).toContain('**Some secondary heading**');
			});

			it('should skip bolded labels like "**Note:**" - not headlines', () => {
				const response =
					'**Summary:** Task complete.\n\n**Details:** **Note:** all tests pass after the migration.';
				const result = parseSynopsis(response);

				// "Note:" is a label, not a headline - no promotion
				expect(result.shortSummary).toBe('Task complete.');
			});
		});

		describe('fallback behavior', () => {
			it('should use first line as summary when no format detected', () => {
				const response = 'Just a plain text response\nWith multiple lines.\nAnd more content.';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Just a plain text response');
				expect(result.fullSynopsis).toBe('Just a plain text response');
			});

			it('should handle single line without format', () => {
				const response = 'Single line response without format markers';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Single line response without format markers');
				expect(result.fullSynopsis).toBe('Single line response without format markers');
			});

			it('should return default message for empty string', () => {
				const response = '';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Task completed');
				expect(result.fullSynopsis).toBe('Task completed');
			});

			it('should return default message for whitespace-only string', () => {
				const response = '   \n\t\n   ';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Task completed');
				expect(result.fullSynopsis).toBe('Task completed');
			});

			it('should handle response with only box characters', () => {
				const response = '───────────────────\n│││\n───────────────────';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Task completed');
			});
		});

		describe('edge cases', () => {
			it('should handle Summary followed immediately by text (no newline before Details)', () => {
				const response = '**Summary:** Quick fix**Details:** No newline separator';
				const result = parseSynopsis(response);

				// Summary should capture up to Details marker
				expect(result.shortSummary).toBe('Quick fix');
			});

			it('should handle extra whitespace around sections', () => {
				const response = '**Summary:**   Lots of spaces   \n\n\n**Details:**   Also spaced   ';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Lots of spaces');
				expect(result.fullSynopsis).toContain('Also spaced');
			});

			it('should handle unicode in content', () => {
				const response =
					'**Summary:** Added emoji support 🎉\n\n**Details:** Now supports émojis and ünïcödë.';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Added emoji support 🎉');
				expect(result.fullSynopsis).toContain('émojis and ünïcödë');
			});

			it('should handle markdown formatting in content', () => {
				const response =
					'**Summary:** Updated `config.ts` file\n\n**Details:** Changed `timeout` from **500ms** to *1000ms*.';
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe('Updated `config.ts` file');
				expect(result.fullSynopsis).toContain('Changed `timeout`');
			});

			it('should handle very long summary text', () => {
				const longText = 'A'.repeat(500);
				const response = `**Summary:** ${longText}\n\n**Details:** Short details.`;
				const result = parseSynopsis(response);

				expect(result.shortSummary).toBe(longText);
				expect(result.fullSynopsis).toContain('Short details.');
			});

			it('should handle newlines within sections', () => {
				const response = `**Summary:** First line of summary
second line still summary

**Details:** Detail line one
detail line two`;

				const result = parseSynopsis(response);

				expect(result.shortSummary).toContain('First line of summary');
				expect(result.fullSynopsis).toContain('Detail line one');
			});
		});

		describe('return type validation', () => {
			it('should always return object with shortSummary, fullSynopsis, and nothingToReport', () => {
				const result = parseSynopsis('test');

				expect(result).toHaveProperty('shortSummary');
				expect(result).toHaveProperty('fullSynopsis');
				expect(result).toHaveProperty('nothingToReport');
				expect(typeof result.shortSummary).toBe('string');
				expect(typeof result.fullSynopsis).toBe('string');
				expect(typeof result.nothingToReport).toBe('boolean');
			});

			it('should satisfy ParsedSynopsis interface', () => {
				const result: ParsedSynopsis = parseSynopsis('**Summary:** Test');

				// TypeScript ensures interface compliance at compile time
				// Runtime check that properties exist
				expect(result.shortSummary).toBeDefined();
				expect(result.fullSynopsis).toBeDefined();
				expect(result.nothingToReport).toBe(false);
			});
		});

		describe('NOTHING_TO_REPORT detection', () => {
			it('should detect NOTHING_TO_REPORT token and return nothingToReport: true', () => {
				const result = parseSynopsis('NOTHING_TO_REPORT');

				expect(result.nothingToReport).toBe(true);
				expect(result.shortSummary).toBe('');
				expect(result.fullSynopsis).toBe('');
			});

			it('should detect NOTHING_TO_REPORT with surrounding whitespace', () => {
				const result = parseSynopsis('  \n  NOTHING_TO_REPORT  \n  ');

				expect(result.nothingToReport).toBe(true);
				expect(result.shortSummary).toBe('');
				expect(result.fullSynopsis).toBe('');
			});

			it('should detect NOTHING_TO_REPORT with ANSI codes', () => {
				const result = parseSynopsis('\x1b[32mNOTHING_TO_REPORT\x1b[0m');

				expect(result.nothingToReport).toBe(true);
			});

			it('should detect NOTHING_TO_REPORT with box drawing characters', () => {
				const result = parseSynopsis('───────\n│NOTHING_TO_REPORT│\n───────');

				expect(result.nothingToReport).toBe(true);
			});

			it('should return nothingToReport: false for normal synopsis', () => {
				const result = parseSynopsis('**Summary:** Fixed the bug\n\n**Details:** Updated code.');

				expect(result.nothingToReport).toBe(false);
				expect(result.shortSummary).toBe('Fixed the bug');
			});

			it('should return nothingToReport: false for empty responses', () => {
				// Empty responses should fall back to "Task completed", not NOTHING_TO_REPORT
				const result = parseSynopsis('');

				expect(result.nothingToReport).toBe(false);
				expect(result.shortSummary).toBe('Task completed');
			});
		});
	});

	describe('NOTHING_TO_REPORT constant', () => {
		it('should be the expected string value', () => {
			expect(NOTHING_TO_REPORT).toBe('NOTHING_TO_REPORT');
		});
	});
});

describe('isFailedSynopsisResponse', () => {
	it('treats a bare provider error as a failure', () => {
		// `claude -p` prints the API error and exits, so the run still produces
		// stdout. Parsed as prose it becomes the History entry for the turn.
		expect(isFailedSynopsisResponse('Prompt is too long')).toBe(true);
		expect(isFailedSynopsisResponse('prompt is too long: 206491 tokens > 200000 maximum')).toBe(
			true
		);
	});

	it('treats empty output as a failure', () => {
		expect(isFailedSynopsisResponse('')).toBe(true);
		expect(isFailedSynopsisResponse('   \n  ')).toBe(true);
	});

	it('does not mistake a synopsis ABOUT an error for an error', () => {
		// The error bank matches phrases that appear legitimately in prose, so
		// the length guard is what keeps a real synopsis out of the failure path.
		const synopsis =
			'**Summary:** Fixed the "Prompt is too long" failure in background synopsis runs.\n\n' +
			'**Details:** The synopsis resumed the tab transcript on a cheap 200k model while the ' +
			"agent itself runs Anthropic's 1M beta, so any conversation past 200k tokens failed " +
			'to replay. The spawn now keeps the tab model whenever the cheap tier would shrink the ' +
			'context window, and a failed run is reported as failed rather than written to History.';
		expect(isFailedSynopsisResponse(synopsis)).toBe(false);
	});

	it('tells an agy quota notice from a short synopsis that names it after a colon', () => {
		const failed = (text: string) => isFailedSynopsisResponse(text, 'antigravity');

		expect(failed('Individual quota reached. Resets in 2h51m1s.')).toBe(true);
		expect(failed('failed to generate: individual quota reached')).toBe(true);
		expect(failed('Fixed: Model quota reached error in billing')).toBe(false);
	});

	it('accepts an ordinary short synopsis', () => {
		expect(isFailedSynopsisResponse('**Summary:** Rebased rc onto main.')).toBe(false);
	});
});
