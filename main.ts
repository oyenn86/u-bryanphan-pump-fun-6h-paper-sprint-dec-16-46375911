// Entry point for the Pump.fun 6H Paper Sprint (Dec 16) on make.fun.
// All logic lives in strategy.ts; this file only wires it to the harness shim
// vendored from the competition kit's TypeScript SDK.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
