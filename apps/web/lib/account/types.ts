/**
 * The account screens' view of the server (design 58 §3, PR 6 / #1196).
 * Only sample data implements it today (./fake.ts); the real API comes with
 * another PR. Nothing here is part of the published site.
 */
import type { LineageArtifact } from "../themes-quality";

export interface Account {
  displayName: string;
  role: "user" | "admin";
  /** Random number shown for contact; it cannot be used to sign in. */
  accountNumber: string;
  /** ISO date the sign-in method was linked. */
  linkedSince: string;
}

export type Session =
  | { state: "signed_out"; expired: boolean }
  /** Google has confirmed the visitor; no account yet (10 minutes). */
  | { state: "pending" }
  | { state: "signed_in"; account: Account };

export type LoginOutcome = "welcome" | "signed_in" | "cancelled" | "failed" | "cookie_blocked";

export interface Quota {
  used: number;
  limit: number;
  remaining: number;
  /** ISO instant the monthly count opens again. */
  resetsAt: string;
  held: number;
  holdLimit: number;
}

/** Why no new lineage can be requested right now (the list stays readable). */
export type ServiceBlock = "paused" | "broken" | "suspended";

/** Coarse stage of a build, the same steps as today's request form. */
export type BuildStage = "accepted" | "queued" | "generate" | "check" | "prepare";

export type FailureReason = "too_few_papers" | "busy" | "check_failed";

export type LineageStatus =
  | { kind: "ready"; paperCount: number }
  /** `startedAt`: when the build itself began (not the wait in the queue). */
  | { kind: "building"; stage: BuildStage; startedAt?: string }
  | { kind: "failed"; reason: FailureReason; counted: boolean }
  | { kind: "blocked" };

export interface LineageSummary {
  /** Random id: what these screens put in a URL. The reused viewer also adds
   * the search text and selected paper ids to it (#1196, still open). */
  id: string;
  theme: string;
  createdAt: string;
  status: LineageStatus;
}

export type LineageDetail =
  | (LineageSummary & { artifact: LineageArtifact | null })
  | { status: { kind: "not_found" } };

export interface Overview {
  quota: Quota;
  block: ServiceBlock | null;
  lineages: LineageSummary[];
}

export type Rejection =
  | "user_limit"
  | "global_limit"
  | "daily_limit"
  /** Shown with the same words as the whole-service limit (§7.2). */
  | "cost_limit"
  | "unverifiable"
  /** Another request of this reader is still being built. */
  | "open_request"
  | ServiceBlock
  | "invalid_theme";

export type RequestResult =
  | { kind: "created"; id: string }
  /** The theme is one of the published samples; nothing is counted. */
  | { kind: "public_sample"; slug: string }
  | { kind: "already_owned"; id: string }
  | { kind: "reused"; id: string }
  | { kind: "rejected"; reason: Rejection; resetsAt?: string };

export interface AccountClient {
  session(): Promise<Session>;
  login(): Promise<LoginOutcome>;
  createAccount(input: { displayName: string; consent: true }): Promise<"created" | "expired">;
  cancelWelcome(): Promise<void>;
  logout(): Promise<void>;
  logoutAll(): Promise<void>;
  overview(): Promise<Overview>;
  requestLineage(theme: string): Promise<RequestResult>;
  lineage(id: string): Promise<LineageDetail>;
  cancelRequest(id: string): Promise<void>;
  deleteLineage(id: string): Promise<void>;
  rename(displayName: string): Promise<Account>;
  exportData(): Promise<{ filename: string; json: string }>;
  /** Second Google confirmation before an account can be deleted. */
  reauthenticate(): Promise<"ok" | "cancelled" | "failed">;
  deleteAccount(): Promise<"deleted" | "admin_refused">;
}

export class AccountError extends Error {
  constructor(readonly kind: "network" | "session_expired") {
    super(kind);
    this.name = "AccountError";
  }
}
