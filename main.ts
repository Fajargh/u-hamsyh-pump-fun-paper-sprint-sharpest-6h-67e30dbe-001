// Pump.fun Paper Sprint entry: selective momentum continuation plus very strict
// launch snipes, pyramided only into strength, with cheap probes keeping the
// 20-distinct-coin guardrail on pace. See strategy.ts for the full design.
//
// The grader runs `node main.ts`; vendor/makefun-bot.ts is the kit's
// sdk/ts/makefun-bot.ts vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
