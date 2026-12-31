# Known / accepted dependency vulnerabilities

## sprintf-js <= 1.1.3 — GHSA-hp3w-g68c-fv3c (Dependabot #12, medium)

- Type: DoS via unbounded precision specifiers in `sprintf()` format strings.
- No patched version exists upstream.
- Path: `@paperpilot/pipeline` (optional dep) -> `@huggingface/transformers` ->
  `onnxruntime-node` -> `global-agent` -> `roarr` -> `sprintf-js@1.1.3`.
- Reachability: `roarr` only formats its own log messages with developer-written
  format strings; attacker-controlled precision specifiers never reach it. The
  pipeline runs offline in batch (no network-facing service), and the package is
  not in the web bundle or the Worker API.
- Assessment: not reachable. Recommend dismissing as `tolerable_risk`; revisit
  when upstream publishes a fix or `onnxruntime-node` drops `global-agent`.

## Fixed via `pnpm.overrides` (root package.json)

- `sharp >=0.35.5` (alerts #3, #9, #13) — previously 0.34.5 via `@huggingface/transformers`.
- `postcss >=8.5.23` (alerts #2, #4, #5, #6) — previously 8.4.31 nested in `next`.
  Remove the overrides once next / transformers ship patched ranges.
- `tar@>=7.0.0 <8.0.0 -> >=8.2.2 <9` (alert #53, GHSA-25mm-r35j-6hgm, issue #614) — previously
  `tar@7.5.22` via `@huggingface/transformers` -> `onnxruntime-node@1.21.0` (declares `tar ^7.0.1`).
  The 2026-12-02 advisories cover every 7.x (`< 8.0.0`), and GHSA-7c32-79xj-j3jp needs `>= 8.0.2`,
  so there is no safe 7.x pin.
  - The floor was raised from 8.0.2 to 8.2.2 (issue #1103): alerts #59 (GHSA-q6pp-gp3x-fc7h),
    #60 (GHSA-qxp6-2fh7-hvwj) and #61 (GHSA-4fq2-59rh-c7cw) cover tar 8 up to 8.1.8
    (patched in 8.1.4 / 8.1.5 / 8.1.9), and the lockfile had resolved 8.0.5.
  - Only consumer: `onnxruntime-node/script/install.js` (its `postinstall`). It requires `tar` at the
    top level and calls `tar.t()` only to download CUDA binaries (Linux x64, CUDA DLL missing).
  - tar 8 changed `tar.t()` from a stream to a Promise, so that CUDA download branch would throw
    under tar 8. It is unreachable here: pnpm 10 does not run the postinstall, and root
    `pnpm.ignoredBuiltDependencies` lists `onnxruntime-node` to make that explicit. The CPU
    binaries ship inside the package, and `require('onnxruntime-node')` works with tar 8.
  - Do not add `onnxruntime-node` to `onlyBuiltDependencies` while this override is in place.
    Remove the override once `onnxruntime-node` depends on tar 8.
- `ws@>=8.0.0 <8.23.4 -> 8.23.4` (alerts #62-#65: GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr,
  GHSA-25qv-j4h4-x525, GHSA-8862-65x6-997w; issue #1135) — previously pinned to 8.23.0 for alert #54
  (issue #634). Only path: `wrangler` (devDependency of `apps/api` and `apps/s2-probe`) -> `miniflare`
  -> `ws`, used by `wrangler dev` on a developer machine or a CI runner. Not in the web bundle or the
  Worker. The pin is exact, so Dependabot cannot update it: raise it by hand, or remove it once
  `miniflare` depends on a patched version.
