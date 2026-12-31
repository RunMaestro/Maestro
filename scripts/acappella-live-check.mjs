#!/usr/bin/env node
/** Runs the A Cappella live mode (phase 1) check. See `acappella-live-check.ts` for what it proves. */

import { runHarness } from './acappella-harness.mjs';

await runHarness('live-check');
