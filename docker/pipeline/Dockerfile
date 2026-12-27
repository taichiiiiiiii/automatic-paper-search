# PaperPilot pipeline image — design 56 §1.3 (Cloudflare stage 2, #758 PR2).
#
# The theme CLI and its checks exactly as the GitHub runner runs them: Node 24,
# the frozen pnpm lockfile (dev dependencies included: tsx runs the sources,
# and the later stages run the data tests in the same image), and the pinned
# q8 topic-embedding model baked in, so a Container never downloads a model.
#
# No secrets: no ARG/ENV carries a key, `.dockerignore` keeps every `.env*`
# and all data except `data/config` out of the context, and the CI job
# (.github/workflows/container-image.yml) fails when the image holds one.
# Keys are added outside the Container by the outbound-intercept Worker
# (design 56 §1.4). Data and caches come from R2 at run time, not git.
#
# Built on GitHub runners only (container-image.yml); never pushed yet.
#
# No `# syntax=` line on purpose (#758 hardening): it would pull a floating
# BuildKit frontend image at build time; nothing here needs more than the
# frontend built into the builder.

ARG NODE_IMAGE=node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
FROM ${NODE_IMAGE}

ARG GIT_SHA=unknown
LABEL org.opencontainers.image.source="https://github.com/taichiiiiiiii/automatic-paper-search" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.description="PaperPilot pipeline (theme lineage CLI), design 56 stage 2"

ENV CI=1 \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    PAPERPILOT_IMAGE_REVISION=${GIT_SHA}

WORKDIR /app
RUN corepack enable

# #884: the Container gate restores T's tree from its source tarball into a
# fresh git repository (git write-tree must equal the start body's tree) and
# runs release/gate there, which needs git (worktree, ls-tree, diff).
# #892: tini becomes PID 1 (the entrypoint execs it) so orphaned grandchildren
# (a gate command killed by process group, a double fork) are reaped instead
# of staying zombies, and signals reach the run wrapper.
RUN apt-get update \
    && apt-get install -y --no-install-recommends git tini \
    && rm -rf /var/lib/apt/lists/* \
    && git --version \
    && tini --version

# Sources and workspace manifests (see .dockerignore for what stays out).
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json biome.json ./
COPY packages packages
COPY apps apps
COPY schemas schemas
COPY data/config data/config
COPY docker/pipeline/entrypoint.sh /usr/local/bin/paperpilot-entrypoint

# Dev dependencies included (tsx runs the sources; later stages run tests).
RUN pnpm install --frozen-lockfile \
    && rm -rf "$(pnpm store path)" /root/.cache \
    && chmod 0755 /usr/local/bin/paperpilot-entrypoint

# The pinned q8 model (TOPIC_EMBEDDING_MODEL) into the lineage cache's
# models/ dir, then proven loadable with remote downloads disabled.
RUN pnpm exec tsx apps/pipeline/src/lineage/theme/bakeTopicModelCli.ts data/state/lineage-cache/models \
    && pnpm exec tsx apps/pipeline/src/lineage/theme/bakeTopicModelCli.ts data/state/lineage-cache/models --offline

# #1027 (design 57 §19.6 PR-a, D-57-31): the image's record of its own gate
# code — this build's revision and the sha256 of every file of its drift set
# (release/gate driftSet.ts). The Container gate's image form (start body
# `gate.code: "image"`) runs the gate commands from a copy of THIS code and
# refuses (`code_drift`) a tree T whose drift set differs from the record.
# Root-owned like the code. A build that passes no GIT_SHA records `unknown`;
# pipeline-deploy.yml passes the deployed commit (#1036, wrangler build_vars).
# The revision is NOT part of the drift check (the file hashes are), but it is
# in the record, so the record's digest now differs per commit.
RUN pnpm exec tsx apps/pipeline/src/lineage/theme/imageCodeCli.ts --revision "${GIT_SHA}" \
    && test -s /app/.paperpilot-image-code.json

# Code stays root-owned (read-only to the run); only data/ is writable.
RUN mkdir -p data/published data/state/lineage-cache \
    && chown -R node:node data
USER node

# The Container's start() passes this command plus the run's arguments
# (apps/api container-env.ts pipelineEntrypoint). #841: it is the run
# wrapper, which runs the theme CLI with --result-json and prints/hands over
# a one-line summary. The bare default loads the theme CLI and exits 2 (no
# --theme), which the CI smoke checks.
ENTRYPOINT ["/usr/local/bin/paperpilot-entrypoint"]
CMD ["node", "--import", "tsx", "apps/pipeline/src/lineage/theme/containerRunCli.ts"]
