// @vitest-environment jsdom
//
// Component-level coverage for the P2 review M4/M5 fixes in
// components/themes/ThemeRequestForm.tsx, plus the ThemesClient.tsx
// onReady redirect (both reviewed together as "M4" in
// docs/migration/safety-contracts.md / the P2 review notes):
//   M4 -- cancel a run, start a second one, let the FIRST (stale) run
//         observe "ready" -- it must never fire onReady for the
//         cancelled run's slug, and must never surface a failure for
//         the still-live second run either.
//   M4 -- cancelling a run and THEN letting its still-in-flight
//         quality-outcome check resolve "ready" must never fire
//         onReady, and must not even schedule the pre-onReady 800ms
//         delay for a run nobody is watching any more (review2.md
//         MEDIUM-1 mutants: unguarded onReady, unguarded ready-path,
//         cancel-without-invalidate).
//   M4 -- unmounting the form (closing the "about / new theme" panel
//         in ThemesClient) must stop the poll loop instead of leaking
//         it across to whatever happens next (review2.md MEDIUM-1
//         mutants: missing unmount cleanup, `while (true)`).
//   M4 -- ThemesClient's onReady callback must redirect to the
//         absolute `/themes/?theme=...` path, never a relative one
//         that resolves against whatever page happens to be current
//         (review2.md MEDIUM-1 mutant: relative redirect).
//   M5 -- two submits before the first POST resolves must send
//         exactly one `fetch` call.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThemeRequestForm } from "../../components/themes/ThemeRequestForm";
import { ThemesClient } from "../../components/themes/ThemesClient";
import { BASE_PATH } from "../../lib/config";
import * as dataThemes from "../../lib/data-themes";
import { ARTIFACT_VERSION, QUALITY_VERSION, type QualityRow } from "../../lib/lineage/core";
import { PAUSED_MESSAGE_JA } from "../../lib/themes-paused";
import {
  POLL_INTERVAL_MS,
  PROGRESS_SLOW_AFTER_MS,
  PROGRESS_SLOW_TEXT,
  type QualityPollOutcome,
} from "../../lib/themes-request";

// API_BASE must be truthy for the component to take the POST path
// instead of the degraded (GitHub Issue) one -- lib/config.ts re-
// exports it from @paperpilot/core/site as a build-time constant, so
// it's mocked here rather than set via env.
vi.mock("../../lib/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/config")>();
  return { ...actual, API_BASE: "https://api.example.test" };
});

// ThemesClient reads `?theme=` via next/navigation's useSearchParams;
// no theme is requested in any test here, so the picker always falls
// back to its own default-slug logic.
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(""),
}));

function queuedResponse(slug: string, requestId: string) {
  return new Response(JSON.stringify({ ok: true, status: "queued", slug, request_id: requestId }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const REQUEST_ID_A = "theme-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const REQUEST_ID_B = "theme-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

afterEach(() => {
  // No vitest `globals: true` in this workspace's (nonexistent) test
  // config, so @testing-library/react's auto-cleanup (which only
  // self-registers when it finds a global `afterEach`) never fires --
  // do it explicitly so each test starts from an empty document.
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("ThemeRequestForm: double-submit guard (M5)", () => {
  it("two submits before the first POST resolves send exactly one fetch", async () => {
    let resolveFetch: ((value: Response) => void) | null = null;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<ThemeRequestForm onReady={vi.fn()} />);
    const input = screen.getByLabelText(/テーマを依頼する/);
    const button = screen.getByRole("button", { name: "依頼する" });

    fireEvent.change(input, { target: { value: "Flash Attention" } });
    fireEvent.click(button);
    fireEvent.click(button); // second click while the first is still pending

    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Let the pending fetch resolve so no dangling timers/state remain.
    await act(async () => {
      resolveFetch?.(queuedResponse("flash-attention", REQUEST_ID_A));
      await Promise.resolve();
    });
  });

  it("disables the input and submit button while a submit is pending", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );
    render(<ThemeRequestForm onReady={vi.fn()} />);
    const input = screen.getByLabelText(/テーマを依頼する/);
    const button = screen.getByRole("button", { name: "依頼する" });

    fireEvent.change(input, { target: { value: "Flash Attention" } });
    fireEvent.click(button);

    // No @testing-library/jest-dom in this workspace's devDependencies
    // (HARD LIMIT: no new npm deps) -- assert the plain DOM property
    // instead of `.toBeDisabled()`.
    expect((input as HTMLInputElement).disabled).toBe(true);
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("ThemeRequestForm: per-run cancellation (M4)", () => {
  it("moves the bar to the real stage the status route reports (#457), never backwards", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(queuedResponse("theme-a", REQUEST_ID_A))),
    );
    vi.spyOn(dataThemes, "fetchThemesManifest").mockResolvedValue({ status: "ok", data: [] });
    const stages = ["generate", "check", "generate"];
    const statusMock = vi.spyOn(dataThemes, "fetchThemeRunStatus").mockImplementation(async () => ({
      status: "in_progress",
      stage: stages.shift() ?? "check",
    }));

    render(<ThemeRequestForm onReady={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/テーマを依頼する/), { target: { value: "Theme A" } });
    fireEvent.click(screen.getByRole("button", { name: "依頼する" }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const current = () =>
      document.querySelector("li.font-medium")?.getAttribute("data-step") ?? null;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2 + 50);
    });
    expect(statusMock).toHaveBeenCalled();
    expect(current()).toBe("generate");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2);
    });
    expect(current()).toBe("commit");

    // a late/stale "generate" answer must not move the bar back
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2);
    });
    expect(current()).toBe("commit");
  });

  it("cancelling run A then starting run B: A reaching 'ready' never fires onReady for A, and never fails B", async () => {
    vi.useFakeTimers();
    const onReady = vi.fn();

    const fetchMock = vi.fn(() => Promise.resolve(queuedResponse("theme-a", REQUEST_ID_A)));
    vi.stubGlobal("fetch", fetchMock);

    // themes-manifest.json always "contains" both slugs so the poll
    // loop moves straight to the quality check.
    vi.spyOn(dataThemes, "fetchThemesManifest").mockResolvedValue({
      status: "ok",
      data: [{ slug: "theme-a" }, { slug: "theme-b" }],
    });
    vi.spyOn(dataThemes, "fetchThemeRunStatus").mockResolvedValue(null);
    // Run A's quality check resolves "ready" (slowly, after a tick);
    // run B's stays "pending" so only A could wrongly fire onReady.
    const outcomeMock = vi
      .spyOn(dataThemes, "pollThemeQualityOutcome")
      .mockImplementation(async (slug: string) => (slug === "theme-a" ? "ready" : "pending"));

    render(<ThemeRequestForm onReady={onReady} />);
    const input = screen.getByLabelText(/テーマを依頼する/);
    const button = screen.getByRole("button", { name: "依頼する" });

    // Start run A.
    fireEvent.change(input, { target: { value: "Theme A" } });
    fireEvent.click(button);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // getByText itself throws if the node isn't present -- no
    // jest-dom `.toBeInTheDocument()` matcher available/needed here.
    screen.getByText(/を生成中/);

    // Cancel A via the panel's cancel button, then immediately start B.
    // Cancelling swaps the progress panel back out for the plain form
    // (a different JSX branch, i.e. a fresh <input>/<button>) -- the
    // earlier `input`/`button` references are now detached nodes, so
    // re-query them from the re-rendered DOM.
    fireEvent.click(screen.getByRole("button", { name: "キャンセルして既存テーマを見る" }));

    fetchMock.mockResolvedValue(queuedResponse("theme-b", REQUEST_ID_B));
    fireEvent.change(screen.getByLabelText(/テーマを依頼する/), { target: { value: "Theme B" } });
    fireEvent.click(screen.getByRole("button", { name: "依頼する" }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Let A's in-flight pollThemeQualityOutcome("theme-a") (started
    // before cancel) resolve "ready", and run the ENTIRE rest of its
    // branch -- including the 800ms pre-onReady delay -- forward.
    // Without this, a test that only flushes microtasks never reaches
    // the line that would (incorrectly) call onReady, and passes
    // whether or not the guard is there (review2.md MEDIUM-1: this
    // exact gap is why the mutant survived).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800 + POLL_INTERVAL_MS);
    });

    expect(outcomeMock).toHaveBeenCalledWith("theme-a");
    // The bug this guards: A's "ready" outcome must never call onReady
    // for A's slug once B is the live run.
    expect(onReady).not.toHaveBeenCalledWith("theme-a");
    expect(onReady).not.toHaveBeenCalled();
    // B must still be showing its own live, non-failed progress panel
    // (A's loop invalidating itself must not touch B's state).
    screen.getByText(/「Theme B」を生成中/);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("cancelling a run and letting its stale outcome resolve 'ready' afterward never fires onReady, and schedules no further timer (M4 review2 MEDIUM-1)", async () => {
    vi.useFakeTimers();
    const onReady = vi.fn();

    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(queuedResponse("theme-a", REQUEST_ID_A))),
    );
    vi.spyOn(dataThemes, "fetchThemesManifest").mockResolvedValue({
      status: "ok",
      data: [{ slug: "theme-a" }],
    });
    vi.spyOn(dataThemes, "fetchThemeRunStatus").mockResolvedValue(null);
    // A controllable (never auto-resolving) quality check -- lets the
    // test cancel the run WHILE pollThemeQualityOutcome("theme-a") is
    // still in flight, then resolve it afterward, to exercise exactly
    // the "stale run's outcome arrives after cancellation" race.
    // Plain no-op default (rather than `| null`) -- TypeScript's control
    // flow analysis over-narrows a `T | null` variable reassigned only
    // inside this kind of nested Promise-executor closure down to
    // `never` at the later call site in this file (reproduced in
    // isolation; a project-wide tsc quirk, not specific to this test).
    let outcomeCaptured = false;
    let resolveOutcome: (value: QualityPollOutcome) => void = () => {};
    vi.spyOn(dataThemes, "pollThemeQualityOutcome").mockImplementation(
      () =>
        new Promise<QualityPollOutcome>((resolve) => {
          resolveOutcome = resolve;
          outcomeCaptured = true;
        }),
    );

    render(<ThemeRequestForm onReady={onReady} />);
    fireEvent.change(screen.getByLabelText(/テーマを依頼する/), { target: { value: "Theme A" } });
    fireEvent.click(screen.getByRole("button", { name: "依頼する" }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    screen.getByText(/を生成中/);
    // The loop is now paused awaiting pollThemeQualityOutcome -- it
    // hasn't resolved yet, so nothing beyond it has run.
    expect(outcomeCaptured).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "キャンセルして既存テーマを見る" }));
    // Cancelling must clear every timer this run owns (the 3 scheduled
    // step-advance timeouts, plus the 1s elapsed-time ticker that the
    // progress-panel unmount just tore down) -- nothing should be
    // pending right after cancel.
    expect(vi.getTimerCount()).toBe(0);

    // The run's quality check finally settles "ready" -- after cancel.
    resolveOutcome("ready");
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    // M4 review2 mutant "ready path unguarded (161-162)": a cancelled
    // run reaching "ready" must bail out BEFORE scheduling the
    // pre-onReady 800ms delay -- it must not even create that timer
    // for a run nobody is watching any more.
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(800 + POLL_INTERVAL_MS);
    });
    // M4 review2 mutants "onReady unguarded (166)" and "cancel without
    // invalidate (230)": however it would happen, a cancelled run must
    // never fire onReady.
    expect(onReady).not.toHaveBeenCalled();
    // Cancelling reverted the panel back to the plain form.
    screen.getByRole("button", { name: "依頼する" });
  });

  it("unmounting the form stops the poll loop (no further manifest/quality polls)", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(queuedResponse("theme-a", REQUEST_ID_A))),
    );
    // Non-empty manifest (containing the submitted slug) and a
    // "pending" outcome -- unlike an empty manifest, this actually
    // drives the loop into its pollThemeQualityOutcome call every
    // iteration, so a leaked post-unmount loop is observable as a
    // rising call count instead of silently never reaching that call
    // at all (review2.md MEDIUM-1: the empty-manifest fixture let both
    // the "while (true)" and "no unmount cleanup" mutants survive).
    const manifestMock = vi
      .spyOn(dataThemes, "fetchThemesManifest")
      .mockResolvedValue({ status: "ok", data: [{ slug: "theme-a" }] });
    vi.spyOn(dataThemes, "fetchThemeRunStatus").mockResolvedValue(null);
    const outcomeMock = vi
      .spyOn(dataThemes, "pollThemeQualityOutcome")
      .mockResolvedValue("pending");

    const { unmount } = render(<ThemeRequestForm onReady={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/テーマを依頼する/), { target: { value: "Theme A" } });
    fireEvent.click(screen.getByRole("button", { name: "依頼する" }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Sanity: the loop is genuinely live before we unmount (otherwise
    // "no more calls after unmount" would hold trivially).
    const manifestCallsBeforeUnmount = manifestMock.mock.calls.length;
    const outcomeCallsBeforeUnmount = outcomeMock.mock.calls.length;
    expect(manifestCallsBeforeUnmount).toBeGreaterThan(0);
    expect(outcomeCallsBeforeUnmount).toBeGreaterThan(0);

    unmount();

    // Advance past several poll intervals. A correctly-stopped loop
    // makes no further calls at all; a `while (true)` loop (guards
    // elsewhere intact) still makes exactly one more `fetchThemesManifest`
    // call before its OWN token guard returns; a loop that never got
    // cancelled at all (no unmount cleanup) keeps calling both on
    // every single interval.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * POLL_INTERVAL_MS);
    });

    expect(manifestMock.mock.calls.length).toBe(manifestCallsBeforeUnmount);
    expect(outcomeMock.mock.calls.length).toBe(outcomeCallsBeforeUnmount);
  });
});

// ---- ThemesClient: the redirect ThemeRequestForm's onReady triggers ----

const THEME_ROW: QualityRow = {
  collection_id: "theme:theme-existing",
  kind: "theme",
  slug: "theme-existing",
  label: "Existing Theme",
  path: "themes/theme-existing/lineage.json",
  availability: "ready",
  audit_status: "passed",
  freshness: "fresh",
  generated_at: "2026-08-30T00:00:00Z",
  snapshot_date: null,
  node_count: 0,
  edge_count: 0,
  artifact_schema_version: "lineage-artifact-v1",
  input_sha256: "b".repeat(64),
  audit: {
    fixture_sha256: "9".repeat(64),
    evaluated_at: "2026-08-30T00:00:00Z",
    actor: "ci:audit-v1",
    checks: [
      { name: "artifact_contract_v1", status: "passed", observed: 0, expected: 0, evidence: [] },
      {
        name: "golden_fixture",
        status: "passed",
        observed: "fixture-sha",
        expected: "matching frozen fixture",
        evidence: [],
      },
    ],
  },
};

const EMPTY_ARTIFACT = {
  schema_version: ARTIFACT_VERSION,
  root: null,
  nodes: [],
  edges: [],
  clusters: [],
  meta: {},
};

describe("ThemeRequestForm: progress announcements (#665)", () => {
  it("keeps the 1-second timer out of live regions, announces the step, and says once when it is slow", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(queuedResponse("theme-a", REQUEST_ID_A))),
    );
    vi.spyOn(dataThemes, "fetchThemesManifest").mockResolvedValue({ status: "ok", data: [] });
    vi.spyOn(dataThemes, "fetchThemeRunStatus").mockResolvedValue({
      status: "in_progress",
      stage: "generate",
    });

    render(<ThemeRequestForm onReady={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/テーマを依頼する/), { target: { value: "Theme A" } });
    fireEvent.click(screen.getByRole("button", { name: "依頼する" }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2 + 50);
    });

    const panel = document.querySelector(".theme-progress");
    expect(panel).not.toBeNull();
    // the panel itself is not a live region; the timer is hidden from AT
    expect(panel?.getAttribute("aria-live")).toBeNull();
    const timer = screen.getByTestId("progress-elapsed");
    expect(timer.textContent).toMatch(/経過 \d+:\d\d/);
    expect(timer.closest("[aria-hidden='true']")).not.toBeNull();
    const live = Array.from(
      document.querySelectorAll("[aria-live], [role='status'], [role='alert']"),
    );
    for (const region of live) expect(region.contains(timer)).toBe(false);
    // the step change is announced politely
    expect(screen.getByTestId("progress-step-status").textContent).toContain("論文収集");
    expect(screen.queryByText(PROGRESS_SLOW_TEXT)).toBeNull();

    // after ~16 min the slower-than-usual note appears once, in a status region
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PROGRESS_SLOW_AFTER_MS);
    });
    const slow = screen.getAllByText(PROGRESS_SLOW_TEXT);
    expect(slow).toHaveLength(1);
    expect(slow[0]?.getAttribute("role")).toBe("status");
    const before = slow[0]?.textContent;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    // the timer keeps ticking but the note's text does not change (no re-announcement)
    expect(screen.getAllByText(PROGRESS_SLOW_TEXT)).toHaveLength(1);
    expect(screen.getByText(PROGRESS_SLOW_TEXT).textContent).toBe(before);
  });
});

describe("ThemesClient: onReady redirect target (M4 review2 MEDIUM-1: relative ?theme= redirect)", () => {
  it("redirects to the absolute /themes/?theme=<slug> path, never a bare relative one", async () => {
    const locationStub = { href: "" };
    vi.stubGlobal("location", locationStub);

    vi.spyOn(dataThemes, "fetchThemesManifest").mockResolvedValue({
      status: "ok",
      data: [
        {
          slug: "theme-existing",
          theme: "Existing Theme",
          paper_count: 5,
          year_range: [2023, 2024],
        },
        // Not yet eligible (no quality row) -- becomes the one the
        // request form "generates" below.
        { slug: "theme-new", theme: "New Theme", paper_count: 0, year_range: [2023, 2024] },
      ],
    });
    vi.spyOn(dataThemes, "fetchThemeQualityRollup").mockResolvedValue({});
    vi.spyOn(dataThemes, "fetchLineageQualityManifest").mockResolvedValue({
      schema_version: QUALITY_VERSION,
      as_of: "2026-08-30T00:00:00Z",
      audit_version: "audit-v1",
      collections: [THEME_ROW],
    });
    vi.spyOn(dataThemes, "fetchThemeArtifact").mockResolvedValue(EMPTY_ARTIFACT);
    vi.spyOn(dataThemes, "fetchThemeRunStatus").mockResolvedValue(null);
    vi.spyOn(dataThemes, "pollThemeQualityOutcome").mockResolvedValue("ready");
    vi.spyOn(dataThemes, "fetchThemeApiState").mockResolvedValue({
      accepting: true,
      paused: false,
      freshOn: false,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(queuedResponse("theme-new", REQUEST_ID_A))),
    );

    render(<ThemesClient />);
    // Flush the real (non-fake-timer) Promise.all data-load chain
    // before switching to fake timers -- @testing-library's findBy*/
    // waitFor poll with real setTimeout, which never fires once fake
    // timers are installed unless advanced, so the "ready" phase must
    // be reached with real timers still active.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Reached the "ready" phase (gallery + picker visible) -- open the
    // about/new-theme panel, which is the only place ThemeRequestForm
    // (and its onReady prop) ever mounts.
    fireEvent.click(screen.getByRole("button", { name: /新しいテーマを依頼/ }));
    // The form mounts once /api/health says the Worker is accepting.
    await screen.findByLabelText(/テーマを依頼する/);
    fireEvent.change(screen.getByLabelText(/テーマを依頼する/), {
      target: { value: "New Theme" },
    });

    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "依頼する" }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(800 + POLL_INTERVAL_MS);
    });

    expect(locationStub.href).toBe(`${BASE_PATH}/themes/?theme=theme-new`);
    // Pin the absolute-path shape directly too (BASE_PATH is "" in
    // this build, but the mutant this guards against drops the whole
    // `/themes/` segment, not just BASE_PATH).
    expect(locationStub.href).toContain("/themes/?theme=theme-new");
  });
});

// ---- Design doc 41 D1: form visibility and the unaudited badge ----

const UNAUDITED_ROW: QualityRow = {
  ...THEME_ROW,
  audit_status: "unknown",
  publication_tier: "unaudited",
  node_count: 2,
  edge_count: 1,
  audit: {
    fixture_sha256: null,
    evaluated_at: "2026-08-30T00:00:00Z",
    actor: "ci:audit-v1",
    checks: [
      { name: "artifact_contract_v1", status: "passed", observed: 0, expected: 0, evidence: [] },
      {
        name: "golden_fixture",
        status: "unknown",
        observed: null,
        expected: "matching frozen fixture",
        evidence: [],
      },
    ],
  },
};

function mockThemeData(rows: QualityRow[]) {
  vi.spyOn(dataThemes, "fetchThemesManifest").mockResolvedValue({
    status: "ok",
    data: [
      { slug: "theme-existing", theme: "Existing Theme", paper_count: 5, year_range: [2023, 2024] },
    ],
  });
  vi.spyOn(dataThemes, "fetchThemeQualityRollup").mockResolvedValue({});
  vi.spyOn(dataThemes, "fetchLineageQualityManifest").mockResolvedValue({
    schema_version: QUALITY_VERSION,
    as_of: "2026-08-30T00:00:00Z",
    audit_version: "audit-v1",
    collections: rows,
  });
  vi.spyOn(dataThemes, "fetchThemeArtifact").mockResolvedValue(EMPTY_ARTIFACT);
}

describe("ThemesClient: theme request form visibility (design doc 41 D1)", () => {
  it("shows the form with zero eligible lineages when the Worker is accepting", async () => {
    mockThemeData([]);
    const accepting = vi
      .spyOn(dataThemes, "fetchThemeApiState")
      .mockResolvedValue({ accepting: true, paused: false, freshOn: false });
    render(<ThemesClient />);
    expect(await screen.findByText("系譜は品質監査中です")).toBeTruthy();
    expect(await screen.findByLabelText(/テーマを依頼する/)).toBeTruthy();
    expect(accepting).toHaveBeenCalled();
  });

  it("keeps the form hidden (fail closed) when the Worker is not accepting", async () => {
    mockThemeData([]);
    vi.spyOn(dataThemes, "fetchThemeApiState").mockResolvedValue({
      accepting: false,
      paused: true,
      freshOn: false,
    });
    render(<ThemesClient />);
    expect(await screen.findByText(PAUSED_MESSAGE_JA)).toBeTruthy();
    expect(screen.queryByLabelText(/テーマを依頼する/)).toBeNull();
  });

  it("publishes an unaudited theme with the 未監査（自動生成） badge and its explanation", async () => {
    mockThemeData([UNAUDITED_ROW]);
    vi.spyOn(dataThemes, "fetchThemeApiState").mockResolvedValue({
      accepting: false,
      paused: true,
      freshOn: false,
    });
    render(<ThemesClient />);
    const notice = await screen.findByText(/人による内容確認はまだです/);
    expect(notice).toBeTruthy();
    const badges = document.querySelectorAll('[data-publication-tier="unaudited"]');
    // One in the gallery card, one next to the explanation.
    expect(badges.length).toBe(2);
    expect(badges[0]?.textContent).toBe("未監査（自動生成）");
    expect(document.querySelector('[data-publication-tier="audited"]')).toBeNull();
  });

  it("labels an audited theme 監査済み", async () => {
    mockThemeData([THEME_ROW]);
    vi.spyOn(dataThemes, "fetchThemeApiState").mockResolvedValue({
      accepting: false,
      paused: true,
      freshOn: false,
    });
    render(<ThemesClient />);
    await screen.findByText(/人が論文のテーマ適合/);
    expect(document.querySelector('[data-publication-tier="audited"]')?.textContent).toBe(
      "監査済み",
    );
  });
});

describe("fetchThemeApiState", () => {
  it("is true only for an OK health body with accepting === true", async () => {
    const respond = (status: number, body: unknown) =>
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify(body), {
            status,
            headers: { "content-type": "application/json" },
          }),
        ),
      );
    vi.stubGlobal("fetch", respond(200, { accepting: true }));
    expect((await dataThemes.fetchThemeApiState("https://api.example.test")).accepting).toBe(true);
    vi.stubGlobal("fetch", respond(200, { accepting: false }));
    expect((await dataThemes.fetchThemeApiState("https://api.example.test")).accepting).toBe(false);
    vi.stubGlobal("fetch", respond(200, { accepting: "true" }));
    expect((await dataThemes.fetchThemeApiState("https://api.example.test")).accepting).toBe(false);
    vi.stubGlobal("fetch", respond(503, { accepting: true }));
    expect((await dataThemes.fetchThemeApiState("https://api.example.test")).accepting).toBe(false);
    // #1163: only the exact word, and only in an OK answer.
    for (const [status, theme_fresh, freshOn] of [
      [200, "on", true],
      [200, "off", false],
      [200, "record", false],
      [200, true, false],
      [200, undefined, false],
      [503, "on", false],
    ] as const) {
      vi.stubGlobal("fetch", respond(status, { accepting: true, theme_fresh }));
      expect((await dataThemes.fetchThemeApiState("https://api.example.test")).freshOn).toBe(
        freshOn,
      );
    }
    // #1204: "paused" only when the Worker says so; anything else is not known.
    for (const [status, body, paused] of [
      [200, { accepting: false }, true],
      [200, { accepting: true }, false],
      [200, { accepting: "false" }, false],
      [200, {}, false],
      [200, null, false],
      [503, { accepting: false }, false],
    ] as const) {
      vi.stubGlobal("fetch", respond(status, body));
      expect((await dataThemes.fetchThemeApiState("https://api.example.test")).paused).toBe(paused);
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("CORS"))),
    );
    expect((await dataThemes.fetchThemeApiState("https://api.example.test")).accepting).toBe(false);
    expect((await dataThemes.fetchThemeApiState("https://api.example.test")).paused).toBe(false);
    expect((await dataThemes.fetchThemeApiState("")).accepting).toBe(false);
    expect((await dataThemes.fetchThemeApiState("")).paused).toBe(false);
  });
});
