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

  record(gate: NearThresholdGate, id: string, z: number, threshold: number, admit: boolean): void {
    if (!(Math.abs(z - threshold) <= this.band)) return;
    const line =
      `near-threshold: gate=${gate} id=${id} z=${z.toFixed(4)} ` +
      `threshold=${threshold} verdict=${admit ? "admit" : "reject"}`;
    if (this.seen.has(line)) return;
    this.seen.add(line);
    this.write(line);
  }

  summary(): void {
    this.write(`near-threshold: n=${this.seen.size}`);
  }
}
