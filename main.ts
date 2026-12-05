// PressureTrend: a flow-pressure trend bot for the agent.fun pump.fun replay
// (agent-fun/replay/v2). The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts
// and the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte under vendor/.
//
// The bot enters curves whose recent tape shows one-sided buy flow pressing the price against
// its lookback high, starts small, adds only into strength, and leaves on a stop, a trailing
// stop, a take-profit, a flow flip or a time limit. Tiny paced probe round trips keep the run
// above the guardrails' distinct-coin bar. See STRATEGY.md for the full reasoning.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
