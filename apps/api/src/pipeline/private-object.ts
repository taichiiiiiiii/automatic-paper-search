// #1203: runtime wiring of the private ledger (private-ledger.ts has the rules).
//
// PrivateLedger is a Durable Object class of its own, not another name of QuotaCounter:
// that class lives in the production Worker, next to GitHub's token, the Publisher and
// the public patrol, and answers every ledger operation under any name. This one is for
// the pipeline Worker, next to the Container slots and the cost permit, which are all
// it needs. The runtime hands a Durable Object its Worker's whole env (Pacer, egress
// and operator secrets); the constructor keeps the two of `PrivateLedgerEnv`.
//
// It is not part of any Worker yet: worker.ts does not export it and no config names
// it, so no deploy registers the class. Design 58 row 5c does both (runbook,
// 「非公開の生成の台帳」); the accounts Worker then binds it by script name, as the
// pipeline Worker binds the production Worker's Pacer.

import { DurableObject } from "cloudflare:workers";
import type { PipelineEnv } from "./container-env.js";
import { type PermitAnswer, readCostPermit } from "./cost-permit.js";
import { nextRound, PrivateRules, patrolPrivate } from "./private-ledger.js";
import { type PrivateSlotBackend, privatePair } from "./private-pair.js";
import { PRIVATE_BUILDS_OPEN } from "./private-switch.js";
import { ROUTED_SOURCE_SLOT } from "./routed-runs.js";

/** The slots and the switch of the cost permit. Nothing else of the Worker's env. */
export type PrivateLedgerEnv = Pick<PipelineEnv, "PIPELINE" | "COST_PERMIT">;

/** PipelineContainer as the ledger uses it; the money is on shadow-0's. */
interface SlotStub extends PrivateSlotBackend {
  costReserve(buildId: string, day: string): Promise<PermitAnswer>;
  costReserveClose(buildId: string, day: string): Promise<void>;
}

type In<
  M extends
    | "accept"
    | "turn"
    | "start"
    | "verify"
    | "look"
    | "finish"
    | "fail"
    | "cancel"
    | "breakerClose",
> = Parameters<PrivateRules[M]>[0];

/** One object for the whole service: whoever binds the class uses this name. */
export const PRIVATE_LEDGER_NAME = "private-ledger";

export class PrivateLedger extends DurableObject<PrivateLedgerEnv> {
  readonly #rules: PrivateRules;
  readonly #log = (line: string) => console.log(line);

  constructor(ctx: DurableObjectState, env: PrivateLedgerEnv) {
    const { PIPELINE, COST_PERMIT } = env;
    super(ctx, { PIPELINE, COST_PERMIT });
    const slot = (name: string) => {
      const ns = this.env.PIPELINE;
      if (!ns) throw new TypeError("PIPELINE binding missing");
      return ns.get(ns.idFromName(name)) as unknown as SlotStub;
    };
    const money = () => slot(ROUTED_SOURCE_SLOT);
    this.#rules = new PrivateRules({
      storage: ctx.storage,
      pair: privatePair(slot),
      cost: {
        reserve: (buildId, day) => money().costReserve(buildId, day),
        close: (buildId, day) => money().costReserveClose(buildId, day),
      },
      open: PRIVATE_BUILDS_OPEN,
      enforced: () => readCostPermit(this.env).mode === "enforce",
      now: Date.now,
      buildId: () => crypto.randomUUID(),
      arm: (at) => void ctx.storage.setAlarm(at),
      log: this.#log,
    });
  }

  async accept(input: In<"accept">) {
    return this.#rules.accept(input);
  }
  async turn(input: In<"turn">) {
    return this.#rules.turn(input);
  }
  async start(input: In<"start">) {
    return this.#rules.start(input);
  }
  async verify(input: In<"verify">) {
    return this.#rules.verify(input);
  }
  async look(input: In<"look">) {
    return this.#rules.look(input);
  }
  async finish(input: In<"finish">) {
    return this.#rules.finish(input);
  }
  async fail(input: In<"fail">) {
    return this.#rules.fail(input);
  }
  async cancel(input: In<"cancel">) {
    return this.#rules.cancel(input);
  }
  async known(ids: readonly string[]) {
    return this.#rules.known(ids);
  }
  async failed(ids: readonly string[]) {
    return this.#rules.failed(ids);
  }
  async unused(ids: readonly string[]) {
    return this.#rules.unused(ids);
  }
  async state() {
    return this.#rules.state();
  }
  async breakerOpen() {
    return this.#rules.breakerOpen();
  }
  async breakerClose(input: In<"breakerClose">) {
    return this.#rules.breakerClose(input);
  }

  /** The patrol. The next round is set first: whatever this one does, one follows. */
  override async alarm(): Promise<void> {
    await this.ctx.storage.setAlarm(nextRound(Date.now()));
    try {
      await patrolPrivate(this.#rules, this.#log);
    } catch {
      this.#log("private ledger: patrol failed, next round");
      return;
    }
    const next = this.#rules.nextPatrol();
    await (next === null ? this.ctx.storage.deleteAlarm() : this.ctx.storage.setAlarm(next));
  }
}
