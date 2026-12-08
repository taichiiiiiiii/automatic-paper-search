/**
 * Child-process probe for `run47642802294.test.ts`: `guardDrainedEventLoop`
 * with a run that never settles (nothing else on the event loop) must end
 * the process with exit 2 and an `::error::` line; with `settle` the run's
 * own code (0) stands.
 */
import { guardDrainedEventLoop } from "../../../../../src/lineage/theme/cli.js";

const settle = process.argv[2] === "settle";
guardDrainedEventLoop(settle ? Promise.resolve(0) : new Promise<number>(() => {}));
