#!/usr/bin/env node
/** Runs the A Cappella routing evaluation harness. See `acappella-routing-eval.ts` for what it measures. */

import { runHarness } from './acappella-harness.mjs';

await runHarness('routing-eval');
