import { admission, judgeRunTrace } from "./runnerJudgement.js";
import { runScenarioPass } from "./runnerPass.js";
import { snapshotRunTrace, type PassTrace } from "./runnerTrace.js";
import type { StorefrontRunOptions, StorefrontRunResult } from "./runnerTypes.js";
import { refuse, validateRunOptions, validateViewport } from "./runnerValidation.js";

export async function executeStorefrontScenario(options: StorefrontRunOptions): Promise<StorefrontRunResult> {
  const context = validateRunOptions(options);
  const { scenario, header, judgement, control } = context;
  const passes: PassTrace[] = [];
  let ended = header.started;
  const now = () => {
    ended = options.clock.now();
    return ended;
  };

  if (admission(header, scenario, judgement, control) === null) {
    validateViewport(options, header.identity.channel);
    const clean = await runScenarioPass(options, { ...context, isolates: header.isolates }, "clean", now);
    passes.push(clean);
    if (judgement.stopAt === null && clean.termination.kind === "complete" && control.kind !== "none") {
      passes.push(await runScenarioPass(options, { ...context, isolates: header.isolates }, "control", now));
    }
  }

  // Stop-at has never read the clock again after its last step.
  if (judgement.stopAt === null) now();
  const result = judgeRunTrace(snapshotRunTrace(header, ended, passes), scenario, judgement);
  if (result.kind === "stop_unreached") {
    throw refuse("storefront_stop_state_unreached", result.observed, result.cause, result.fix, result.recheck);
  }
  return result;
}
