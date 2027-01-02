/**
 * Sample-data implementation of AccountClient. It keeps its state in the
 * tab's sessionStorage so the static pages share it across full loads.
 * `?sample=<scenario>` on any account page restarts it in that scenario.
 * It never talks to a server.
 */
import { sampleArtifact } from "./sample-artifact";
import { DEFAULT_NAME, THEME_RE } from "./text";
import {
  type Account,
  type AccountClient,
  AccountError,
  type LineageSummary,
  type LoginOutcome,
  type Rejection,
  type ServiceBlock,
  type Session,
} from "./types";

export const SCENARIOS = [
  "default",
  "signed-out",
  "welcome",
  "empty",
  "building",
  "queued",
  "failed",
  "failed-counted",
  "rights",
  "user-limit",
  "global-limit",
  "daily-limit",
  "cost-limit",
  "unverifiable",
  "paused",
  "broken",
  "suspended",
  "admin",
  "network",
  "expired",
  "login-cancelled",
  "login-failed",
  "cookie-blocked",
  /** Every action fails, as a lost connection or an ended session would. */
  "action-failed",
  "action-expired",
  /** The first read works and the later ones fail. */
  "poll-failed",
] as const;
export type Scenario = (typeof SCENARIOS)[number];

export const SAMPLE_KEY = "pp-account-sample";
export const SAMPLE_NOW = new Date("2027-02-10T03:00:00Z");
const MONTH_RESET = "2027-03-01T00:00:00Z";
const DAY_RESET = "2027-02-11T00:00:00Z";
const PUBLIC_SAMPLES: Record<string, string> = {
  "knowledge distillation": "knowledge-distillation",
  "diffusion models": "diffusion-models",
  "state space models": "state-space-models",
};

interface State {
  scenario: Scenario;
  session: "signed_in" | "signed_out" | "pending" | "expired";
  displayName: string;
  used: number;
  next: number;
  /** The account was deleted: the next sign-in starts a new one. */
  deleted?: boolean;
  lineages: LineageSummary[];
}

interface Store {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const LIMIT = 3;

function initial(scenario: Scenario): State {
  const ready: LineageSummary = {
    id: "s-nas",
    theme: "Neural Architecture Search",
    createdAt: "2027-02-03T03:00:00Z",
    status: { kind: "ready", paperCount: 7 },
  };
  const second: LineageSummary = {
    id: "s-speech",
    theme: "Speech Enhancement",
    createdAt: "2027-02-10T02:58:00Z",
    status: {
      kind: "building",
      stage: scenario === "queued" ? "queued" : "check",
      startedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
    },
  };
  let lineages = [ready, second];
  const finished = [
    "default",
    "admin",
    "user-limit",
    "global-limit",
    "daily-limit",
    "cost-limit",
    "unverifiable",
    "action-failed",
    "action-expired",
  ];
  if (finished.includes(scenario)) {
    second.status = { kind: "ready", paperCount: 7 };
  }
  if (scenario === "failed" || scenario === "failed-counted") {
    second.status = {
      kind: "failed",
      reason: "too_few_papers",
      counted: scenario === "failed-counted",
    };
  }
  if (scenario === "rights") second.status = { kind: "blocked" };
  if (scenario === "empty" || scenario === "welcome") lineages = [];
  return {
    scenario,
    session:
      scenario === "welcome"
        ? "pending"
        : ["signed-out", "login-cancelled", "login-failed", "cookie-blocked"].includes(scenario)
          ? "signed_out"
          : scenario === "expired"
            ? "expired"
            : "signed_in",
    displayName: DEFAULT_NAME,
    used: scenario === "user-limit" ? LIMIT : scenario === "empty" ? 0 : 1,
    next: 1,
    lineages,
  };
}

export function createFakeClient(options: { scenario?: Scenario; store?: Store } = {}) {
  const store = options.store;
  let state: State | null = null;
  const saved = store?.getItem(SAMPLE_KEY);
  if (saved) {
    try {
      const parsed = JSON.parse(saved) as State;
      if (!options.scenario || parsed.scenario === options.scenario) state = parsed;
    } catch {
      /* unreadable: start again */
    }
  }
  const s: State = state ?? initial(options.scenario ?? "default");
  const save = () => store?.setItem(SAMPLE_KEY, JSON.stringify(s));
  save();

  const account = (): Account => ({
    displayName: s.displayName,
    role: s.scenario === "admin" ? "admin" : "user",
    accountNumber: "7K3M-92QD",
    linkedSince: "2027-02-01T00:00:00Z",
  });
  const online = () => {
    if (s.scenario === "network") throw new AccountError("network");
  };
  const signedIn = () => {
    online();
    if (s.session !== "signed_in") throw new AccountError("session_expired");
  };
  let reads = 0;
  const read = () => {
    signedIn();
    reads += 1;
    if (s.scenario === "poll-failed" && reads > 1) throw new AccountError("network");
  };
  const act = () => {
    signedIn();
    if (s.scenario === "action-failed") throw new AccountError("network");
    if (s.scenario === "action-expired") throw new AccountError("session_expired");
  };
  const quota = () => ({
    used: s.used,
    limit: LIMIT,
    remaining: Math.max(0, LIMIT - s.used),
    resetsAt: MONTH_RESET,
    held: s.lineages.length,
    holdLimit: 50,
  });
  const block = (): ServiceBlock | null =>
    s.scenario === "paused" || s.scenario === "broken" || s.scenario === "suspended"
      ? s.scenario
      : null;

  const client: AccountClient = {
    async session(): Promise<Session> {
      online();
      if (s.session === "signed_in") return { state: "signed_in", account: account() };
      if (s.session === "pending") return { state: "pending" };
      return { state: "signed_out", expired: s.session === "expired" };
    },
    async login(): Promise<LoginOutcome> {
      online();
      if (s.scenario === "login-cancelled") return "cancelled";
      if (s.scenario === "login-failed") return "failed";
      if (s.scenario === "cookie-blocked") return "cookie_blocked";
      if (s.deleted || s.scenario === "signed-out" || s.scenario === "welcome") {
        s.session = "pending";
        save();
        return "welcome";
      }
      s.session = "signed_in";
      save();
      return "signed_in";
    },
    async createAccount({ displayName }) {
      online();
      if (s.session !== "pending") return "expired";
      s.session = "signed_in";
      s.deleted = false;
      s.displayName = displayName || DEFAULT_NAME;
      s.used = 0;
      s.lineages = [];
      save();
      return "created";
    },
    async cancelWelcome() {
      s.session = "signed_out";
      save();
    },
    async logout() {
      online();
      if (s.scenario.startsWith("action-")) act();
      s.session = "signed_out";
      save();
    },
    async logoutAll() {
      await client.logout();
    },
    async overview() {
      read();
      return { quota: quota(), block: block(), lineages: s.lineages.map((l) => ({ ...l })) };
    },
    async requestLineage(input) {
      act();
      const theme = input.trim().replace(/\s+/g, " ");
      const key = theme.toLowerCase();
      if (!THEME_RE.test(theme)) return { kind: "rejected", reason: "invalid_theme" };
      const blocked = block();
      if (blocked) return { kind: "rejected", reason: blocked };
      const slug = PUBLIC_SAMPLES[key];
      if (slug) return { kind: "public_sample", slug };
      const mine = s.lineages.find(
        (l) => l.theme.toLowerCase() === key && l.status.kind !== "failed",
      );
      if (mine) return { kind: "already_owned", id: mine.id };
      const id = `s-new-${s.next}`;
      const add = (status: LineageSummary["status"]) => {
        s.next += 1;
        s.lineages.push({ id, theme, createdAt: SAMPLE_NOW.toISOString(), status });
        save();
      };
      // A reusable result costs nothing, so it passes every limit (§7.2).
      if (key === "graph transformers") {
        add({ kind: "ready", paperCount: 7 });
        return { kind: "reused", id };
      }
      const limits: Partial<Record<Scenario, Rejection>> = {
        "global-limit": "global_limit",
        "daily-limit": "daily_limit",
        "cost-limit": "cost_limit",
        unverifiable: "unverifiable",
      };
      const limit = limits[s.scenario] ?? (s.used >= LIMIT ? "user_limit" : undefined);
      if (limit) {
        const resetsAt =
          limit === "daily_limit" ? DAY_RESET : limit === "unverifiable" ? undefined : MONTH_RESET;
        return { kind: "rejected", reason: limit, resetsAt };
      }
      if (s.lineages.some((l) => l.status.kind === "building")) {
        return { kind: "rejected", reason: "open_request" };
      }
      s.used += 1;
      add({ kind: "building", stage: "accepted", startedAt: new Date().toISOString() });
      return { kind: "created", id };
    },
    async lineage(id) {
      read();
      const found = s.lineages.find((l) => l.id === id);
      if (!found) return { status: { kind: "not_found" } };
      return {
        ...found,
        artifact: found.status.kind === "ready" ? sampleArtifact(found.theme) : null,
      };
    },
    async cancelRequest(id) {
      act();
      const found = s.lineages.find((l) => l.id === id);
      if (found?.status.kind !== "building") return;
      // Only a build that has not started gives the count back (§7.2).
      if (found.status.stage === "accepted" || found.status.stage === "queued") s.used -= 1;
      s.lineages = s.lineages.filter((l) => l !== found);
      save();
    },
    async deleteLineage(id) {
      act();
      s.lineages = s.lineages.filter((l) => l.id !== id);
      save();
    },
    async rename(displayName) {
      act();
      s.displayName = displayName.trim() || DEFAULT_NAME;
      save();
      return account();
    },
    async exportData() {
      act();
      return {
        filename: "paperpilot-my-data.json",
        json: JSON.stringify(
          { sample: true, displayName: s.displayName, signIn: "google", lineages: s.lineages },
          null,
          2,
        ),
      };
    },
    async reauthenticate() {
      act();
      return "ok";
    },
    async deleteAccount() {
      act();
      if (s.scenario === "admin") return "admin_refused";
      s.session = "signed_out";
      s.deleted = true;
      s.displayName = DEFAULT_NAME;
      s.lineages = [];
      s.used = 0;
      save();
      return "deleted";
    },
  };
  return client;
}

/** The browser's client: scenario from `?sample=`, state in sessionStorage. */
export function browserFakeClient(): AccountClient {
  const asked = new URLSearchParams(window.location.search).get("sample");
  const scenario = SCENARIOS.find((name) => name === asked);
  let store: Store | undefined;
  try {
    store = window.sessionStorage;
    // Asking for a scenario restarts it; drop the parameter so that a reload
    // keeps what was done since.
    if (scenario) {
      window.sessionStorage.removeItem(SAMPLE_KEY);
      const url = new URL(window.location.href);
      url.searchParams.delete("sample");
      window.history.replaceState(window.history.state, "", url);
    }
  } catch {
    store = undefined;
  }
  return createFakeClient({ scenario, store });
}
