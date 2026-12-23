/**
 * #810: topic-gate decisions whose embedding z-score sits close to a
 * threshold can flip between runners (#902, #870). Each is reported as one
 * stderr line so a one-node difference between two builds can be traced from
 * the logs. Report only: nothing here reaches a verdict or an output file.
 * Ids only, no titles.
 */

export const NEAR_THRESHOLD_BAND = 0.05;

export type NearThresholdGate =
  | "reference"
  | "citing"
  | "descendant"
  | "support"
  | "influential-classic"
  | "weak-entry";

export class NearThresholdLog {
  /** The same gate asked again about the same paper with the same z and
   * verdict (a second anchor) is one decision. */
  private readonly seen = new Set<string>();

  constructor(
    private readonly write: (line: string) => void = (line) => {
      process.stderr.write(`${line}\n`);
    },
    readonly band: number = NEAR_THRESHOLD_BAND,
  ) {}

  /** True when `z` is within the band of any of `thresholds` (what {@link record} reports). */
  isNear(z: number, thresholds: readonly number[]): boolean {
    return thresholds.some((t) => Math.abs(z - t) <= this.band);
  }

  /** `check` (weak-entry only): whether the corroboration check applied. */
  record(
    gate: NearThresholdGate,
    id: string,
    z: number,
    threshold: number,
    admit: boolean,
    check?: "exempt" | "checked",
  ): void {
    if (!this.isNear(z, [threshold])) return;
    const line =
      `topic-near-threshold: gate=${gate} id=${id} z=${z.toFixed(4)} ` +
      `threshold=${threshold.toFixed(2)} verdict=${admit ? "admit" : "reject"}` +
      (check === undefined ? "" : ` check=${check}`);
    if (this.seen.has(line)) return;
    this.seen.add(line);
    this.write(line);
  }

  summary(): void {
    this.write(`topic-near-threshold: n=${this.seen.size}`);
  }
}
