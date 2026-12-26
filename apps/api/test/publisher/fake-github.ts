// A fake GitHub REST API for the Publisher's commit client and daily check
// (design 57 §11, #799): real nested git trees, commits with ancestry, refs
// with GitHub's fast-forward rule, installation tokens with permissions,
// the commits list, compare and fault injection. Every request is logged so
// tests can assert what was (never) written. No network.

import { createHash } from "node:crypto";

type Mode = "100644" | "100755" | "120000" | "040000";
interface TreeEntry {
  name: string;
  mode: Mode;
  type: "blob" | "tree";
  sha: string;
}
interface CommitObj {
  sha: string;
  tree: string;
  parents: string[];
  message: string;
  login: string;
  date: string;
}
interface TokenInfo {
  permissions: Record<string, string>;
  login: string;
  revoked: boolean;
}

export interface LoggedRequest {
  method: string;
  path: string;
  body: unknown;
  auth: string | null;
}

export interface Fault {
  method?: string;
  path?: RegExp;
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  times?: number;
  /**
   * #958: apply the request first (the write lands), then answer with this
   * fault instead of the real answer (a lost or garbled answer).
   */
  apply?: boolean;
  /** #958: send this text as the body (e.g. not JSON) instead of `body`. */
  raw?: string;
}

const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");

export class FakeGitHub {
  readonly owner: string;
  readonly repo: string;

  /** #951: the real repository name can be used to pin the token request body. */
  constructor(opts: { owner?: string; repo?: string } = {}) {
    this.owner = opts.owner ?? "owner";
    this.repo = opts.repo ?? "repo";
  }
  readonly blobs = new Map<string, string>();
  readonly trees = new Map<string, TreeEntry[]>();
  readonly commits = new Map<string, CommitObj>();
  readonly refs = new Map<string, string>(); // "heads/develop" -> sha
  readonly tokens = new Map<string, TokenInfo>();
  readonly requests: LoggedRequest[] = [];
  faults: Fault[] = [];
  /** What the next token grant returns instead of the asked permissions (simulate an over-grant). */
  grantOverride: Record<string, unknown> | null = null;
  appLogin = "paperpilot-publisher[bot]";
  /** #961: answer recursive tree listings with `truncated: true`. */
  truncateTrees = false;
  private clock = Date.UTC(2026, 11, 20, 0, 0, 0);
  private tokenSeq = 0;

  tick(ms = 60_000): string {
    this.clock += ms;
    return new Date(this.clock).toISOString().replace(/\.\d{3}Z$/, "Z");
  }

  // ------------------------------------------------------------ git model

  /** #961: the real `git hash-object` id (the release manifest's `git_blob` is compared with it). */
  putBlob(content: string): string {
    const sha = createHash("sha1")
      .update(`blob ${Buffer.byteLength(content, "utf8")}\0`)
      .update(content, "utf8")
      .digest("hex");
    this.blobs.set(sha, content);
    return sha;
  }

  private putTree(entries: TreeEntry[]): string {
    const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : 1));
    const sha = sha1(`tree\0${JSON.stringify(sorted)}`);
    this.trees.set(sha, sorted);
    return sha;
  }

  /** Flat path → {mode, sha} of a tree. */
  flat(treeSha: string, prefix = ""): Map<string, { mode: Mode; sha: string }> {
    const out = new Map<string, { mode: Mode; sha: string }>();
    for (const e of this.trees.get(treeSha) ?? []) {
      const p = `${prefix}${e.name}`;
      if (e.type === "tree") for (const [k, v] of this.flat(e.sha, `${p}/`)) out.set(k, v);
      else out.set(p, { mode: e.mode, sha: e.sha });
    }
    return out;
  }

  /** Build nested trees from a flat map. */
  build(flat: Map<string, { mode: Mode; sha: string }>): string {
    const dirs = new Map<string, Map<string, { mode: Mode; sha: string }>>();
    const files: TreeEntry[] = [];
    for (const [p, v] of flat) {
      const slash = p.indexOf("/");
      if (slash < 0) files.push({ name: p, mode: v.mode, type: "blob", sha: v.sha });
      else {
        const d = p.slice(0, slash);
        const m = dirs.get(d) ?? new Map();
        m.set(p.slice(slash + 1), v);
        dirs.set(d, m);
      }
    }
    for (const [d, m] of dirs)
      files.push({ name: d, mode: "040000", type: "tree", sha: this.build(m) });
    return this.putTree(files);
  }

  /** Seed a commit directly (a human / GitHub-writer / App commit). `null` deletes a path. */
  seedCommit(
    parents: string[],
    changes: Record<string, string | null | { content: string; mode: Mode }>,
    opts: { login?: string; message?: string; base?: string; date?: string } = {},
  ): string {
    const baseSha = opts.base ?? parents[0];
    const flat = baseSha ? this.flat(this.commits.get(baseSha)!.tree) : new Map();
    for (const [p, c] of Object.entries(changes)) {
      if (c === null) flat.delete(p);
      else if (typeof c === "string") flat.set(p, { mode: "100644", sha: this.putBlob(c) });
      else flat.set(p, { mode: c.mode, sha: this.putBlob(c.content) });
    }
    return this.addCommit(
      this.build(flat),
      parents,
      opts.message ?? "seed",
      opts.login ?? "human",
      opts.date,
    );
  }

  private addCommit(
    tree: string,
    parents: string[],
    message: string,
    login: string,
    at?: string,
  ): string {
    // `at`: a committer date the writer chose (it can be in the past, #805).
    const date = at ?? this.tick();
    const sha = sha1(`commit\0${tree}\0${parents.join(",")}\0${message}\0${login}\0${date}`);
    this.commits.set(sha, { sha, tree, parents, message, login, date });
    return sha;
  }

  fileAt(commitSha: string, path: string): string | null {
    const e = this.flat(this.commits.get(commitSha)!.tree).get(path);
    return e ? this.blobs.get(e.sha)! : null;
  }

  ancestors(sha: string): Set<string> {
    const seen = new Set<string>();
    const stack = [sha];
    while (stack.length > 0) {
      const s = stack.pop()!;
      if (seen.has(s)) continue;
      seen.add(s);
      stack.push(...(this.commits.get(s)?.parents ?? []));
    }
    return seen;
  }

  isAncestor(a: string, b: string): boolean {
    return this.ancestors(b).has(a);
  }

  /** Writes (anything but GET) the client sent. */
  writes(): LoggedRequest[] {
    return this.requests.filter((r) => r.method !== "GET");
  }

  // ------------------------------------------------------------- HTTP

  readonly fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    if (url.origin !== "https://api.github.com") throw new Error(`unexpected host ${url.origin}`);
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    const path = `${url.pathname}${url.search}`;
    this.requests.push({ method, path, body, auth: headers.get("authorization") });
    const fault = this.faults.find(
      (f) => (f.method === undefined || f.method === method) && (f.path?.test(path) ?? true),
    );
    if (fault) {
      fault.times = (fault.times ?? 1) - 1;
      if (fault.times <= 0) this.faults = this.faults.filter((f) => f !== fault);
      if (fault.apply) this.route(method, url, body, headers.get("authorization"));
      if (fault.raw !== undefined) {
        return new Response(fault.raw, { status: fault.status, headers: fault.headers ?? {} });
      }
      return json(fault.status, fault.body ?? { message: "injected" }, fault.headers);
    }
    return this.route(method, url, body, headers.get("authorization"));
  };

  private auth(header: string | null, need: "read" | "write"): TokenInfo | Response {
    const m = header === null ? null : /^token (.+)$/.exec(header);
    const info = m ? this.tokens.get(m[1]!) : undefined;
    if (!info || info.revoked) return json(401, { message: "Bad credentials" });
    const level = info.permissions.contents;
    if (need === "write" && level !== "write") {
      return json(403, { message: "Resource not accessible by integration" });
    }
    if (level !== "read" && level !== "write") {
      return json(403, { message: "Resource not accessible by integration" });
    }
    return info;
  }

  private route(method: string, url: URL, body: any, authHeader: string | null): Response {
    const p = url.pathname;
    let m: RegExpExecArray | null;
    m = method === "POST" ? /^\/app\/installations\/(\d+)\/access_tokens$/.exec(p) : null;
    if (m) {
      if (!/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(authHeader ?? "")) {
        return json(401, { message: "A JSON web token could not be decoded" });
      }
      this.tokenSeq += 1;
      const token = `ghs_fake${this.tokenSeq}`;
      const grant = this.grantOverride ?? {
        permissions: { ...body.permissions, metadata: "read" },
        repository_selection: "selected",
        repositories: (body.repositories as string[]).map((r) => ({
          full_name: `${this.owner}/${r}`,
        })),
      };
      this.tokens.set(token, {
        permissions: (grant.permissions as Record<string, string>) ?? {},
        login: this.appLogin,
        revoked: false,
      });
      return json(201, { token, expires_at: "2026-12-20T01:00:00Z", ...grant });
    }
    if (p === "/installation/token" && method === "DELETE") {
      const t = /^token (.+)$/.exec(authHeader ?? "")?.[1];
      const info = t ? this.tokens.get(t) : undefined;
      if (info) info.revoked = true;
      return new Response(null, { status: 204 });
    }
    const prefix = `/repos/${this.owner}/${this.repo}`;
    if (!p.startsWith(prefix)) return json(404, { message: "Not Found" });
    const rest = p.slice(prefix.length);
    const need = method === "GET" ? "read" : "write";
    const who = this.auth(authHeader, need);
    if (who instanceof Response) return who;

    m = method === "GET" ? /^\/git\/ref\/heads\/(.+)$/.exec(rest) : null;
    if (m) {
      const sha = this.refs.get(`heads/${m[1]}`);
      if (!sha) return json(404, { message: "Not Found" });
      return json(200, { ref: `refs/heads/${m[1]}`, object: { sha, type: "commit" } });
    }
    m = method === "GET" ? /^\/git\/commits\/([0-9a-f]{40})$/.exec(rest) : null;
    if (m) {
      const c = this.commits.get(m[1]!);
      if (!c) return json(404, { message: "Not Found" });
      return json(200, {
        sha: c.sha,
        tree: { sha: c.tree },
        parents: c.parents.map((sha) => ({ sha })),
        message: c.message,
      });
    }
    m = method === "GET" ? /^\/git\/trees\/([0-9a-f]{40})$/.exec(rest) : null;
    if (m) {
      const t = this.trees.get(m[1]!);
      if (!t) return json(404, { message: "Not Found" });
      if (url.searchParams.get("recursive") === "1") {
        // #961: GitHub's recursive listing (trees and blobs, full paths).
        const items: Record<string, string>[] = [];
        const walk = (sha: string, prefix: string) => {
          for (const e of this.trees.get(sha) ?? []) {
            items.push({ path: `${prefix}${e.name}`, mode: e.mode, type: e.type, sha: e.sha });
            if (e.type === "tree") walk(e.sha, `${prefix}${e.name}/`);
          }
        };
        walk(m[1]!, "");
        return json(200, { sha: m[1], tree: items, truncated: this.truncateTrees });
      }
      return json(200, {
        sha: m[1],
        tree: t.map((e) => ({ path: e.name, mode: e.mode, type: e.type, sha: e.sha })),
        truncated: false,
      });
    }
    // #992: a blob's bytes (GitHub answers base64, line-wrapped).
    m = method === "GET" ? /^\/git\/blobs\/([0-9a-f]{40})$/.exec(rest) : null;
    if (m) {
      const content = this.blobs.get(m[1]!);
      if (content === undefined) return json(404, { message: "Not Found" });
      const b64 = Buffer.from(content, "utf-8").toString("base64");
      return json(200, {
        sha: m[1],
        size: Buffer.byteLength(content, "utf-8"),
        encoding: "base64",
        content: (b64.match(/.{1,60}/g) ?? []).join("\n"),
      });
    }
    if (rest === "/git/blobs" && method === "POST") {
      if (body.encoding !== "base64") return json(422, { message: "bad encoding" });
      return json(201, {
        sha: this.putBlob(Buffer.from(body.content, "base64").toString("utf-8")),
      });
    }
    if (rest === "/git/trees" && method === "POST") {
      const base = body.base_tree ? this.trees.get(body.base_tree) : [];
      if (body.base_tree && !base) return json(422, { message: "base_tree not found" });
      const flat = body.base_tree ? this.flat(body.base_tree) : new Map();
      for (const it of body.tree as Record<string, any>[]) {
        if (it.sha === null) flat.delete(it.path);
        else if (typeof it.content === "string") {
          flat.set(it.path, { mode: it.mode, sha: this.putBlob(it.content) });
        } else if (typeof it.sha === "string") {
          if (!this.blobs.has(it.sha)) return json(422, { message: "blob not found" });
          flat.set(it.path, { mode: it.mode, sha: it.sha });
        } else return json(422, { message: "bad tree item" });
      }
      return json(201, { sha: this.build(flat) });
    }
    if (rest === "/git/commits" && method === "POST") {
      if (!this.trees.has(body.tree)) return json(422, { message: "tree not found" });
      for (const par of body.parents as string[]) {
        if (!this.commits.has(par)) return json(422, { message: "parent not found" });
      }
      return json(201, { sha: this.addCommit(body.tree, body.parents, body.message, who.login) });
    }
    if (rest === "/git/refs" && method === "POST") {
      const name = String(body.ref).replace(/^refs\//, "");
      if (this.refs.has(name)) return json(422, { message: "Reference already exists" });
      if (!this.commits.has(body.sha)) return json(422, { message: "Object does not exist" });
      this.refs.set(name, body.sha);
      return json(201, { ref: body.ref, object: { sha: body.sha } });
    }
    m = method === "PATCH" ? /^\/git\/refs\/heads\/(.+)$/.exec(rest) : null;
    if (m) {
      const name = `heads/${m[1]}`;
      const cur = this.refs.get(name);
      if (!cur) return json(422, { message: "Reference does not exist" });
      if (!this.commits.has(body.sha)) return json(422, { message: "Object does not exist" });
      if (!body.force && !this.isAncestor(cur, body.sha)) {
        return json(422, { message: "Update is not a fast forward" });
      }
      this.refs.set(name, body.sha);
      return json(200, { ref: `refs/${name}`, object: { sha: body.sha } });
    }
    if (rest === "/commits" && method === "GET") {
      const branch = url.searchParams.get("sha") ?? "develop";
      // #968: `sha` may also be a commit id, and `path` keeps the commits that
      // changed it (GitHub's default history simplification: a commit is kept
      // when its entry differs from EVERY parent's; a root commit that has it).
      const tip = /^[0-9a-f]{40}$/.test(branch)
        ? this.commits.has(branch)
          ? branch
          : undefined
        : this.refs.get(`heads/${branch}`);
      if (!tip) return json(404, { message: "No commit found for SHA" });
      const pathFilter = url.searchParams.get("path");
      const entry = (sha: string) =>
        pathFilter === null
          ? undefined
          : this.flat(this.commits.get(sha)!.tree).get(pathFilter)?.sha;
      const touches = (c: CommitObj) =>
        pathFilter === null ||
        (c.parents.length === 0
          ? entry(c.sha) !== undefined
          : c.parents.every((par) => entry(par) !== entry(c.sha)));
      const since = url.searchParams.get("since");
      const per = Number(url.searchParams.get("per_page") ?? "30");
      const page = Number(url.searchParams.get("page") ?? "1");
      const all = [...this.ancestors(tip)]
        .map((s) => this.commits.get(s)!)
        .filter((c) => since === null || c.date >= since)
        .filter(touches)
        .sort((a, b) => (a.date < b.date ? 1 : -1));
      const items = all.slice((page - 1) * per, page * per).map((c) => ({
        sha: c.sha,
        parents: c.parents.map((sha) => ({ sha })),
        author: { login: c.login },
        committer: { login: c.login === "human" ? "web-flow" : c.login },
        commit: {
          author: {
            name: c.login,
            email: c.login.endsWith("[bot]")
              ? `1+${c.login}@users.noreply.github.com`
              : `${c.login}@example.com`,
          },
          committer: { date: c.date },
        },
      }));
      return json(200, items);
    }
    m = method === "GET" ? /^\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(rest) : null;
    if (m) {
      const [base, head] = [m[1]!, m[2]!];
      if (!this.commits.has(base) || !this.commits.has(head))
        return json(404, { message: "Not Found" });
      const status =
        base === head
          ? "identical"
          : this.isAncestor(base, head)
            ? "ahead"
            : this.isAncestor(head, base)
              ? "behind"
              : "diverged";
      // Three-dot: diff from the merge base (base when it is an ancestor).
      const hAnc = this.ancestors(head);
      const mergeBase = [...this.ancestors(base)].find((s) => hAnc.has(s)) ?? base;
      const a = this.flat(this.commits.get(mergeBase)!.tree);
      const b = this.flat(this.commits.get(head)!.tree);
      const files: Record<string, string>[] = [];
      for (const path of [...new Set([...a.keys(), ...b.keys()])].sort()) {
        const x = a.get(path);
        const y = b.get(path);
        if (!x) files.push({ filename: path, status: "added" });
        else if (!y) files.push({ filename: path, status: "removed" });
        else if (x.sha !== y.sha || x.mode !== y.mode)
          files.push({ filename: path, status: "modified" });
      }
      // Commits in head but not in base, oldest first; paginated like GitHub
      // (default 250 without page params). GitHub lists at most 300 files.
      const bAnc = this.ancestors(base);
      const all = [...hAnc]
        .filter((s) => !bAnc.has(s))
        .map((s) => this.commits.get(s)!)
        .sort((x, y) => (x.date < y.date ? -1 : 1));
      const per = Number(url.searchParams.get("per_page") ?? "250");
      const page = Number(url.searchParams.get("page") ?? "1");
      const commits = all.slice((page - 1) * per, page * per).map((c) => ({
        sha: c.sha,
        parents: c.parents.map((sha) => ({ sha })),
        author: { login: c.login },
        committer: { login: c.login === "human" ? "web-flow" : c.login },
        commit: { committer: { date: c.date } },
      }));
      const bc = this.commits.get(base)!;
      return json(200, {
        status,
        // #963 3: GitHub's compare names the base commit with its committer date.
        base_commit: { sha: base, commit: { committer: { date: bc.date } } },
        total_commits: all.length,
        commits,
        files: files.slice(0, 300),
      });
    }
    return json(404, { message: `fake: no route ${method} ${rest}` });
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}
