// @vitest-environment jsdom
//
// #1196 (design 58 §3, PR 6): the account screens on sample data.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountScreen } from "../../components/account/account";
import { AccountBar } from "../../components/account/account-bar";
import { AccountProvider } from "../../components/account/context";
import { LineageScreen } from "../../components/account/lineage";
import { LoginScreen } from "../../components/account/login";
import { MyScreen } from "../../components/account/my";
import { PrivateViewer } from "../../components/account/viewer";
import { WelcomeScreen } from "../../components/account/welcome";
import { LineageTree } from "../../components/themes/LineageTree";
import { createFakeClient, type Scenario } from "../../lib/account/fake";
import { sampleArtifact } from "../../lib/account/sample-artifact";
import { dailyResetJa, estimateText, rejectionText, resetJa } from "../../lib/account/text";
import { type AccountClient, AccountError } from "../../lib/account/types";

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams("") }));

const navigate = vi.fn();

beforeEach(() => {
  window.history.replaceState(null, "", "/my/");
  for (const method of ["pushState", "replaceState"] as const) {
    const real = window.history[method].bind(window.history);
    vi.spyOn(window.history, method).mockImplementation((state, unused, url) => {
      if (url) addresses.push(String(url));
      real(state, unused, url);
    });
  }
  localStorage.setItem("pp.theme.onboarded", "1");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  addresses.length = 0;
  navigate.mockReset();
  localStorage.clear();
  sessionStorage.clear();
});

function show(node: ReactNode, scenario: Scenario | AccountClient = "default") {
  const client = typeof scenario === "string" ? createFakeClient({ scenario }) : scenario;
  render(
    <AccountProvider client={client} navigate={navigate}>
      {node}
    </AccountProvider>,
  );
  return client;
}

const text = () => document.body.textContent ?? "";
const says = (part: string) => waitFor(() => expect(text()).toContain(part));
const button = (name: string | RegExp) => screen.getByRole("button", { name });

/** Known leak, left open on #1196 (L2): the reused viewer writes the search
 * text and the selected paper ids into the address bar. Only these query
 * parameters are let through; removing them needs a change to LineageTree. */
const VIEWER_URL_PARAMS = ["q", "focus", "to"];
/** The fake's own storage stands in for the server. */
const SERVER_KEY = "pp-account-sample";

const addresses: string[] = [];

/** No link on a private screen opens a public Issue, and the theme name is in
 * no external link, address, history entry, title or browser storage.
 * `draft`: the one place a theme is kept on purpose (to type it again). */
function expectNoLeak(themes: string[], { draft = false } = {}) {
  // The whole name, whatever joins its words (the repository's own URL
  // contains 「search」).
  const plainWords = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ");
  const words = themes.map(plainWords);
  const clean = (where: string, value: string) => {
    let plain = value.replace(/\+/g, " ");
    try {
      plain = decodeURIComponent(plain);
    } catch {
      /* not a URL: check it as it is */
    }
    for (const word of words) expect(plainWords(plain), where).not.toContain(word);
  };
  for (const a of document.querySelectorAll("a[href]")) {
    const url = a.getAttribute("href") ?? "";
    expect(url).not.toMatch(/\/issues/);
    if (/^[a-z]+:\/\//i.test(url)) clean("link", url);
  }
  for (const address of [window.location.href, ...addresses]) {
    const url = new URL(address, window.location.href);
    for (const name of VIEWER_URL_PARAMS) url.searchParams.delete(name);
    clean("address", url.href);
  }
  clean("history.state", JSON.stringify(window.history.state) ?? "");
  clean("title", document.title);
  for (const store of [localStorage, sessionStorage]) {
    for (const key of Object.keys(store)) {
      if (key === SERVER_KEY || (draft && key === "pp-account-draft")) continue;
      clean(`storage ${key}`, `${key} ${store.getItem(key)}`);
    }
  }
}
const THEMES = ["Neural Architecture Search", "Speech Enhancement"];

describe("sign-in and welcome", () => {
  it("offers one entrance and says what is needed", async () => {
    show(<LoginScreen />, "signed-out");
    await says("ログイン・アカウント作成");
    expect(text()).toContain("自分だけの家系図を作って、残しておけます。");
    expect(text()).toContain("パスワードは要りません。");
    expect(text()).toContain("公開中の 22 テーマは、ログインなしで見られます。");
    expect(text()).toContain("テーマ名を OpenAlex・Semantic Scholar・arXiv などに送ります。");
    fireEvent.click(button("Google で続ける"));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/welcome/"));
    expectNoLeak(THEMES);
  });

  it.each<[Scenario, string]>([
    ["login-cancelled", "ログインをやめました。"],
    ["login-failed", "ログインを確かめられませんでした。もう一度お試しください。"],
    [
      "cookie-blocked",
      "ログインには cookie（ブラウザに保存する小さな記録）が必要です。ブラウザの設定で許可してから、もう一度お試しください。",
    ],
  ])("%s", async (scenario, message) => {
    show(<LoginScreen />, scenario);
    await says("Google で続ける");
    fireEvent.click(button("Google で続ける"));
    expect((await screen.findByRole("alert")).textContent).toBe(message);
    expect(button("Google で続ける")).toBeTruthy();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("creates an account only after consent, with a 20 character name", async () => {
    const client = createFakeClient({ scenario: "welcome" });
    const create = vi.spyOn(client, "createAccount");
    show(<WelcomeScreen />, client);
    await says("アカウントを作ります");
    const name = screen.getByLabelText("表示名") as HTMLInputElement;
    expect(name.value).toBe("利用者");
    expect(name.maxLength).toBe(20);
    for (const fact of [
      "ほかの利用者には見えません。",
      "Google から受け取る利用者の番号（元に戻せない形に変えます）",
      "表示名",
      "作った家系図",
      "何件作ったかの記録",
      "利用を止めることになった場合は、その記録",
      "保存しないもの: メールアドレス、Google に登録した名前と写真、パスワード",
    ]) {
      expect(text()).toContain(fact);
    }
    fireEvent.click(button("アカウントを作る"));
    expect(screen.getByRole("alert").textContent).toBe("同意の欄に印を付けてください。");
    expect(create).not.toHaveBeenCalled();
    fireEvent.change(name, { target: { value: "  " } });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(button("アカウントを作る"));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/my/"));
    expect(create).toHaveBeenCalledWith({ displayName: "利用者", consent: true });
  });

  it("says when the ten minutes have passed", async () => {
    const client = createFakeClient({ scenario: "welcome" });
    vi.spyOn(client, "createAccount").mockResolvedValue("expired");
    show(<WelcomeScreen />, client);
    await says("アカウントを作ります");
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(button("アカウントを作る"));
    await says("ログインを確かめられませんでした。もう一度お試しください。");
  });
});

describe("signed-out and error states", () => {
  const screens = { my: <MyScreen />, lineage: <LineageScreen />, account: <AccountScreen /> };
  it.each(Object.entries(screens))("%s asks to sign in", async (_, node) => {
    show(node, "signed-out");
    await says("この画面を見るには、ログインが必要です。");
    expect(text()).not.toContain("Neural Architecture Search");
    expectNoLeak(THEMES);
  });

  it.each(Object.entries(screens))("%s says the session ended", async (_, node) => {
    show(node, "expired");
    await says("ログインの期限が切れました。もう一度ログインしてください。");
  });

  it.each(Object.entries(screens))("%s keeps a read failure apart from empty", async (_, node) => {
    show(node, "network");
    await says("読み込めませんでした。時間をおいてお試しください。家系図は消えていません。");
    expect(text()).not.toContain("まだ家系図はありません");
    expect(button("もう一度")).toBeTruthy();
  });

  it("shows loading first", () => {
    const client = createFakeClient();
    vi.spyOn(client, "session").mockReturnValue(new Promise(() => {}));
    show(<MyScreen />, client);
    expect(text()).toContain("読み込んでいます…");
  });

  it("blanks and re-checks a page restored from the back/forward cache", async () => {
    const client = show(<MyScreen />);
    await says("Neural Architecture Search");
    await client.logout();
    act(() => {
      window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    });
    expect(text()).not.toContain("Neural Architecture Search");
    await says("この画面を見るには、ログインが必要です。");
  });
});

describe("my lineages", () => {
  it("lists them with the remaining count", async () => {
    show(<MyScreen />);
    await says("今月はあと 2 件作れます");
    expect(text()).toContain("2027/2/3 作成");
    expect(text()).toContain("7 論文");
    expect(text()).toContain("できました");
    const link = screen.getByRole("link", { name: "「Neural Architecture Search」を見る" });
    expect(link.getAttribute("href")).toBe("/my/lineage/?id=s-nas");
    expect(screen.getAllByRole("row")).toHaveLength(3);
    expectNoLeak(THEMES);
  });

  it("says how to start when there is none", async () => {
    show(<MyScreen />, "empty");
    await says("まだ家系図はありません。");
    expect(text()).toContain("別の Google アカウントでログインしているかもしれません。");
    expect(button("新しく作る")).toBeTruthy();
    expect(screen.getByRole("link", { name: "見本を見る" }).getAttribute("href")).toBe("/themes/");
  });

  it.each<[Scenario, string]>([
    ["building", "作成中（検査しています）"],
    ["queued", "順番待ちです"],
    [
      "failed",
      "家系図を作れませんでした。今月の件数には数えていません。理由: 論文が十分に見つかりませんでした。もう少し広いテーマ名でお試しください。",
    ],
    ["failed-counted", "家系図を作れませんでした。今月の件数に数えました。"],
    ["rights", "表示を止めています"],
  ])("shows the %s row", async (scenario, message) => {
    show(<MyScreen />, scenario);
    await says(message);
    expectNoLeak(THEMES);
  });

  it("asks before deleting, with 「やめる」 focused, and can be dismissed", async () => {
    show(<MyScreen />);
    await says("Speech Enhancement");
    const [remove] = screen.getAllByRole("button", { name: "「Speech Enhancement」を消す" });
    if (!remove) throw new Error("no delete button");
    remove.focus();
    fireEvent.click(remove);
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("「Speech Enhancement」を消しますか？");
    expect(dialog.textContent).toContain("元に戻せません。今月の件数は戻りません。");
    expect(document.activeElement).toBe(button("やめる"));
    fireEvent.click(button("やめる"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(remove);
    fireEvent.click(remove);
    fireEvent.click(screen.getByRole("button", { name: "消す" }));
    await waitFor(() => expect(text()).not.toContain("Speech Enhancement2027"));
    await says("家系図を消しました。");
    expect(screen.getAllByRole("row")).toHaveLength(2);
    await waitFor(() => expect(document.activeElement?.textContent).toBe("自分の家系図"));
  });

  it.each<[Scenario, string]>([
    ["queued", "まだ始まっていないので、今月の件数は戻ります。"],
    ["building", "作成は始まっているので、今月の件数は戻りません。"],
  ])("cancelling a %s request says what happens to the count", async (scenario, message) => {
    show(<MyScreen />, scenario);
    await says("Speech Enhancement");
    const [stop] = screen.getAllByRole("button", { name: /を取り消す$/ });
    fireEvent.click(stop as HTMLElement);
    expect(screen.getByRole("dialog").textContent).toContain(message);
  });

  it.each<[Scenario, string]>([
    ["paused", "今は新しい家系図の受付を止めています。作った家系図は見られます。"],
    ["broken", "今は新しい家系図を作れません。直しています。"],
    ["suspended", "このアカウントでは、新しい家系図を作れません。"],
  ])("%s hides the request and keeps the list", async (scenario, message) => {
    show(<MyScreen />, scenario);
    await says(message);
    expect(screen.queryByRole("button", { name: "新しく作る" })).toBeNull();
    expect(text()).toContain("Neural Architecture Search");
    expectNoLeak(THEMES);
  });
});

async function ask(scenario: Scenario, theme: string, client?: AccountClient) {
  show(<MyScreen />, client ?? scenario);
  await says("自分の家系図");
  await waitFor(() => button("新しく作る"));
  fireEvent.click(button("新しく作る"));
  fireEvent.change(screen.getByLabelText("テーマ名"), { target: { value: theme } });
  fireEvent.click(button("作る"));
}

describe("request", () => {
  it("states the rules before sending and opens the waiting screen", async () => {
    await ask("default", "Graph Rewiring");
    expect(text()).toContain("今月はあと 2 件作れます（1 人 3 件まで）。");
    expect(text()).toContain("次に増えるのは 3月1日 午前9時です。");
    expect(text()).toContain("あなただけが見られます。できるまで 4〜6 分ほどかかります。");
    expect(text()).toContain("英語で入れてください（例: Neural Architecture Search）");
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/my/lineage/?id=s-new-1"));
  });

  it.each(["a", "ひらがな", "x".repeat(81), "C++"])("refuses %j", async (theme) => {
    const client = createFakeClient();
    const send = vi.spyOn(client, "requestLineage");
    await ask("default", theme, client);
    await says("テーマ名は、英字・数字・空白・_・- で、2〜80 文字にしてください。");
    expect(screen.getByLabelText("テーマ名").getAttribute("aria-invalid")).toBe("true");
    expect(send).not.toHaveBeenCalled();
  });

  it.each<[Scenario, string]>([
    [
      "global-limit",
      "今月は、全員分の受付がいっぱいになりました。3月1日 午前9時（日本時間）に再開します。",
    ],
    ["cost-limit", "今月は、全員分の受付がいっぱいになりました。"],
    ["daily-limit", "今日の受付はいっぱいになりました。"],
    [
      "unverifiable",
      "今は受付を確かめられません。時間をおいてお試しください。あなたの件数は減っていません。",
    ],
  ])("%s", async (scenario, message) => {
    await ask(scenario, "Graph Rewiring");
    await waitFor(() =>
      expect(document.querySelector('[data-answer="rejected"]')?.textContent).toContain(message),
    );
    expect(navigate).not.toHaveBeenCalled();
    expect((screen.getByLabelText("テーマ名") as HTMLInputElement).value).toBe("Graph Rewiring");
    expect(text()).not.toContain("費用");
    expect(screen.getByRole("link", { name: "見本を見る" })).toBeTruthy();
    expectNoLeak([...THEMES, "Graph Rewiring"]);
  });

  it.each([
    ["Knowledge Distillation", "このテーマは公開中です。", "/themes/?theme=knowledge-distillation"],
    ["Neural Architecture Search", "すでに作っています。", "/my/lineage/?id=s-nas"],
    [
      "Graph Transformers",
      "すぐに見られる結果がありました。今月の件数は減っていません。",
      "/my/lineage/?id=s-new-1",
    ],
  ])("%s costs nothing", async (theme, message, to) => {
    // Even when the service's limit is reached (§7.2).
    await ask("global-limit", theme);
    await says(message);
    expect(document.querySelector(`[data-answer] a[href="${to}"]`)).not.toBeNull();
  });

  it("keeps the typed theme when the session ended, and never puts it in a URL", async () => {
    const client = createFakeClient();
    vi.spyOn(client, "requestLineage").mockImplementation(async () => {
      throw new AccountError("session_expired");
    });
    await ask("default", "Graph Rewiring", client);
    await says("ログインの期限が切れました。");
    expect((screen.getByLabelText("テーマ名") as HTMLInputElement).value).toBe("Graph Rewiring");
    expect(sessionStorage.getItem("pp-account-draft")).toContain("Graph Rewiring");
    expectNoLeak(["Graph Rewiring"], { draft: true });
    for (const a of document.querySelectorAll("a")) {
      expect(a.getAttribute("href")).not.toContain("Graph");
    }
  });

  it("formats the reset instants in Japan time", () => {
    expect(resetJa("2027-03-01T00:00:00Z")).toBe("3月1日 午前9時");
    const midnightUtc = "2027-02-11T00:00:00Z";
    expect(dailyResetJa(midnightUtc, new Date("2027-02-10T03:00:00Z"))).toBe("明日の午前9時");
    expect(dailyResetJa(midnightUtc, new Date("2027-02-10T23:59:00Z"))).toBe("今日の午前9時");
    expect(rejectionText("user_limit", "2027-03-01T00:00:00Z", 5)).toContain("5 件を使い切り");
  });
});

describe("per-person limit", () => {
  const LIMIT = "今月の 3 件を使い切りました。";
  const count = () => text().split(LIMIT).length - 1;

  const uses = () => text().split("使い切").length - 1;
  const create = () => button("作る") as HTMLButtonElement;
  const type = (theme: string) => {
    fireEvent.change(screen.getByLabelText("テーマ名"), { target: { value: theme } });
    fireEvent.click(create());
  };
  const open = async (client: AccountClient) => {
    show(<MyScreen />, client);
    await says("使い切");
    fireEvent.click(button("新しく作る"));
  };
  const C =
    "このテーマは、今は作れません。今月の 3 件を使い切っています。3月1日 午前9時（日本時間）からまた作れます。作った家系図は、これまでどおり見られます。";

  it("keeps 作る usable and says it once: closed, open, sending and answered", async () => {
    const client = createFakeClient({ scenario: "user-limit" });
    const answer = await client.requestLineage("Graph Rewiring");
    let send: () => void = () => {};
    vi.spyOn(client, "requestLineage").mockImplementation(
      () => new Promise((resolve) => (send = () => resolve(answer))),
    );
    show(<MyScreen />, client);
    await says(LIMIT);
    expect(uses()).toBe(1);
    expect(text()).toContain("作った家系図は、これまでどおり見られます。");
    expect(text()).not.toContain("今月はあと");
    fireEvent.click(button("新しく作る"));
    expect(uses()).toBe(1);
    expect(text()).toContain(
      "今月の 3 件を使い切りました。新しく作れるのは 3月1日 午前9時（日本時間）からです。公開中のテーマや、すぐに見られる結果があるテーマは、今も［作る］から開けます。件数は減りません。",
    );
    expect(create().disabled).toBe(false);
    type("Graph Rewiring");
    expect(create().disabled).toBe(true); // busy
    expect(uses()).toBe(1);
    await act(async () => send());
    await says(C);
    expect(uses()).toBe(1);
    expect(create().disabled).toBe(false);
    type("C++");
    expect(text()).toContain("テーマ名は、英字・数字・空白");
    expect(text()).toContain("今も［作る］から開けます。");
    expect(uses()).toBe(1);
  });

  it.each([
    ["Knowledge Distillation", "このテーマは公開中です。", "見本を見る"],
    ["Neural Architecture Search", "すでに作っています。", "見る"],
    ["Graph Transformers", "すぐに見られる結果がありました。今月の件数は減っていません。", "見る"],
  ])("opens %s at the limit without counting", async (theme, message, link) => {
    const client = createFakeClient({ scenario: "user-limit" });
    await open(client);
    type(theme);
    await says(message);
    const answer = document.querySelector<HTMLElement>("[data-answer]");
    expect(answer?.querySelector("a")?.textContent).toBe(link);
    expect((await client.overview()).quota.used).toBe(3);
  });

  it("answers a new theme once, keeps the text and creates nothing", async () => {
    const client = createFakeClient({ scenario: "user-limit" });
    const before = (await client.overview()).lineages.length;
    await open(client);
    type("Graph Rewiring");
    await says(C);
    expect(uses()).toBe(1);
    expect((screen.getByLabelText("テーマ名") as HTMLInputElement).value).toBe("Graph Rewiring");
    expect((await client.overview()).lineages).toHaveLength(before);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("says it once when the server knows first and the re-read fails", async () => {
    const client = createFakeClient();
    vi.spyOn(client, "requestLineage").mockImplementation(async () => {
      vi.spyOn(client, "overview").mockRejectedValue(new AccountError("network"));
      return { kind: "rejected", reason: "user_limit", resetsAt: "2027-03-01T00:00:00Z" };
    });
    await ask("default", "Graph Rewiring", client);
    await says(C);
    await says("読み込めませんでした。");
    expect(uses()).toBe(1);
    expect(text()).not.toContain("今月はあと");
  });

  it("keeps 作る disabled at 50 held", async () => {
    const client = createFakeClient();
    const data = await client.overview();
    const read = vi.spyOn(client, "overview").mockResolvedValue(data);
    show(<MyScreen />, client);
    await says("Speech Enhancement");
    read.mockResolvedValue({ ...data, quota: { ...data.quota, held: 50 } });
    fireEvent.click(button("新しく作る"));
    type("Knowledge Distillation");
    await says("このテーマは公開中です。");
    vi.spyOn(client, "requestLineage").mockResolvedValue({
      kind: "rejected",
      reason: "open_request",
    });
    type("Graph Rewiring");
    await says("持てる家系図は 50 件までです。");
    expect(create().disabled).toBe(true);
  });

  it("refuses a second build while one runs", async () => {
    await ask("building", "Graph Rewiring");
    await says("今、1 件作っています。できあがってから、次を作れます。");
  });

  it("stops at 50 held, above the list", async () => {
    const client = createFakeClient();
    const data = await client.overview();
    vi.spyOn(client, "overview").mockResolvedValue({
      ...data,
      quota: { ...data.quota, held: 50 },
    });
    show(<MyScreen />, client);
    await says("持てる家系図は 50 件までです。");
    expect((button("新しく作る") as HTMLButtonElement).disabled).toBe(true);
    expect(text().indexOf("50 件までです")).toBeLessThan(text().indexOf("Speech Enhancement"));
  });
});

const ACTION = "完了したか確かめられませんでした。画面を読み込み直して、結果を確かめてください。";
const EXPIRED = "ログインの期限が切れました。もう一度ログインしてください。";

describe.each(["network", "session_expired"] as const)("an action failing with %s", (kind) => {
  const fail = async () => {
    throw new AccountError(kind);
  };
  const check = async () => {
    await says(kind === "network" ? ACTION : EXPIRED);
    expect(text()).not.toContain("家系図は消えていません");
    expect(screen.queryByRole("link", { name: "ログイン", hidden: true }) !== null).toBe(
      kind === "session_expired",
    );
    expect(navigate).not.toHaveBeenCalled();
  };
  const client = (method: keyof AccountClient, scenario: Scenario = "default") => {
    const made = createFakeClient({ scenario });
    vi.spyOn(made, method).mockImplementation(fail as never);
    return made;
  };

  it("delete, then reads the list again", async () => {
    const made = client("deleteLineage");
    const read = vi.spyOn(made, "overview");
    show(<MyScreen />, made);
    await says("Speech Enhancement");
    fireEvent.click(screen.getAllByRole("button", { name: /Speech Enhancement」を消す/ })[0]!);
    const before = read.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "消す" }));
    await check();
    expect(screen.queryByRole("button", { name: "消す" }) === null).toBe(
      kind === "session_expired",
    );
    expect(button("やめる")).toBeTruthy();
    if (kind === "session_expired") expect(document.activeElement).toBe(button("やめる"));
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(before));
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("cancel", async () => {
    show(<MyScreen />, client("cancelRequest", "building"));
    await says("Speech Enhancement");
    fireEvent.click(screen.getAllByRole("button", { name: /を取り消す$/ })[0]!);
    fireEvent.click(screen.getByRole("button", { name: "取り消す" }));
    await check();
  });

  it("request, keeping the typed theme", async () => {
    await ask("default", "Graph Rewiring", client("requestLineage"));
    await check();
    expect((screen.getByLabelText("テーマ名") as HTMLInputElement).value).toBe("Graph Rewiring");
  });

  it("rename", async () => {
    show(<AccountScreen />, client("rename"));
    await says("アカウント番号");
    fireEvent.click(button("変更"));
    fireEvent.click(button("保存"));
    await check();
  });

  it("export", async () => {
    show(<AccountScreen />, client("exportData"));
    await says("アカウント番号");
    fireEvent.click(button("自分のデータを書き出す"));
    await check();
  });

  it.each(["reauthenticate", "deleteAccount"] as const)("%s", async (method) => {
    show(<AccountScreen />, client(method));
    await says("アカウント番号");
    fireEvent.click(button("アカウントを消す…"));
    fireEvent.click(button("Google で確かめて進む"));
    if (method === "deleteAccount") {
      await says("Google で確かめました");
      fireEvent.click(await screen.findByRole("button", { name: "アカウントを消す" }));
    }
    await check();
  });

  it.each(["logout", "logoutAll"] as const)("%s", async (method) => {
    const made = client(method);
    show(method === "logout" ? <AccountBar /> : <AccountScreen />, made);
    if (method === "logout") {
      fireEvent.click(await screen.findByRole("button", { name: "利用者" }));
      fireEvent.click(button("ログアウト"));
    } else {
      await says("アカウント番号");
      fireEvent.click(button("この端末も含めて、全部の端末でログアウト"));
    }
    if (kind === "network") {
      await says(method === "logout" ? "ログアウトできませんでした。" : ACTION);
      expect(navigate).not.toHaveBeenCalled();
    } else {
      // An ended session is signed out already.
      await waitFor(() => expect(navigate).toHaveBeenCalledWith("/login/"));
    }
  });

  it.each(["login", "createAccount"] as const)("%s", async (method) => {
    show(
      method === "login" ? <LoginScreen /> : <WelcomeScreen />,
      client(method, method === "login" ? "signed-out" : "welcome"),
    );
    await says(method === "login" ? "Google で続ける" : "アカウントを作ります");
    if (method === "createAccount") fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(button(method === "login" ? "Google で続ける" : "アカウントを作る"));
    await says(
      method === "createAccount" && kind === "session_expired"
        ? "ログインを確かめられませんでした。"
        : "通信できませんでした。電波の状態を確かめて、もう一度お試しください。",
    );
    expect(text()).not.toContain("家系図は消えていません");
  });
});

describe("a failed poll", () => {
  const READ = "最新の状態を読み込めませんでした。自動でもう一度試します。";
  const tick = () => act(() => vi.advanceTimersByTimeAsync(5_000));

  it("keeps the list and the typed theme, and recovers", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const client = createFakeClient({ scenario: "building" });
    const good = await client.overview();
    const read = vi.spyOn(client, "overview").mockResolvedValue(good);
    show(<MyScreen />, client);
    await says("Speech Enhancement");
    fireEvent.click(button("新しく作る"));
    fireEvent.change(screen.getByLabelText("テーマ名"), { target: { value: "Graph Rew" } });
    read.mockRejectedValueOnce(new AccountError("network"));
    await tick();
    await says(READ);
    expect(text()).toContain("Speech Enhancement");
    await tick();
    await waitFor(() => expect(text()).not.toContain(READ));
    expect((screen.getByLabelText("テーマ名") as HTMLInputElement).value).toBe("Graph Rew");
  });

  it("keeps the waiting screen and goes on polling", async () => {
    window.history.replaceState(null, "", "/my/lineage/?id=s-speech");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const client = createFakeClient({ scenario: "building" });
    const good = await client.lineage("s-speech");
    const read = vi.spyOn(client, "lineage").mockResolvedValue(good);
    show(<LineageScreen />, client);
    await says("このページを閉じても、作成は続きます。");
    read.mockRejectedValueOnce(new AccountError("network"));
    await tick();
    await says(READ);
    expect(document.querySelector('[aria-current="step"]')).not.toBeNull();
    const calls = read.mock.calls.length;
    await tick();
    expect(read.mock.calls.length).toBeGreaterThan(calls);
    await waitFor(() => expect(text()).not.toContain(READ));
    read.mockRejectedValue(new AccountError("session_expired"));
    await tick();
    await says(EXPIRED);
    expect(screen.getByRole("link", { name: "ログイン" })).toBeTruthy();
  });

  it("offers もう一度 when nothing is being built, and hides behind an action error", async () => {
    const STILL = "読み込めませんでした。時間をおいてお試しください。家系図は消えていません。";
    const client = createFakeClient();
    const good = await client.overview();
    const read = vi.spyOn(client, "overview").mockResolvedValue(good);
    show(<MyScreen />, client);
    await says("Speech Enhancement");
    read.mockRejectedValueOnce(new AccountError("network"));
    const remove = async () => {
      fireEvent.click(
        screen.getAllByRole("button", { name: /Speech Enhancement」を消す/ })[0] as HTMLElement,
      );
      fireEvent.click(screen.getByRole("button", { name: "消す" }));
    };
    await remove();
    await says(STILL);
    expect(text()).not.toContain("自動でもう一度試します。");
    fireEvent.click(button("もう一度"));
    await waitFor(() => expect(text()).not.toContain(STILL));

    vi.spyOn(client, "deleteLineage").mockRejectedValue(new AccountError("network"));
    read.mockRejectedValue(new AccountError("network"));
    const calls = read.mock.calls.length;
    await remove();
    await says("完了したか確かめられませんでした。");
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(calls));
    await act(async () => {});
    expect(text()).not.toContain(STILL);
    fireEvent.click(button("やめる"));
    await says(STILL);
  });

  it.each([
    ["/my/", "overview", <MyScreen key="my" />],
    ["/my/lineage/?id=s-speech", "lineage", <LineageScreen key="lineage" />],
  ] as const)("does not poll %s while hidden", async (path, method, node) => {
    window.history.replaceState(null, "", path);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const client = createFakeClient({ scenario: "building" });
    const read = vi.spyOn(client, method);
    const removed = vi.spyOn(document, "removeEventListener");
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const turn = (value: boolean) => {
      hidden.mockReturnValue(value);
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    };
    show(node, client);
    await says("Speech Enhancement");
    turn(true);
    const calls = read.mock.calls.length;
    await tick();
    await tick();
    expect(read.mock.calls.length).toBe(calls);
    turn(false);
    await waitFor(() => expect(read.mock.calls.length).toBe(calls + 1));
    cleanup();
    expect(removed.mock.calls.some(([type]) => type === "visibilitychange")).toBe(true);
    turn(false);
    expect(read.mock.calls.length).toBe(calls + 1);
  });

  it("does not start a poll before the last one answered", async () => {
    window.history.replaceState(null, "", "/my/lineage/?id=s-speech");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const client = createFakeClient({ scenario: "building" });
    const good = await client.lineage("s-speech");
    const read = vi.spyOn(client, "lineage").mockResolvedValue(good);
    show(<LineageScreen />, client);
    await says("作成は続きます。");
    let answer: (v: typeof good) => void = () => {};
    read.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const calls = read.mock.calls.length;
    await tick();
    await tick();
    await tick();
    expect(read.mock.calls.length).toBe(calls + 1);
    await act(async () => answer(good));
  });
});

describe("the estimate while waiting", () => {
  const now = Date.parse("2027-02-10T03:00:00Z");
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

  it.each<[number, string]>([
    [-3, "あと約 6 分（目安）"],
    [0, "あと約 6 分（目安）"],
    [4, "あと約 2 分（目安）"],
    [5.9, "あと約 1 分（目安）"],
    [6, "もう少しかかっています。"],
    [90, "もう少しかかっています。"],
  ])("after %s minutes", (minutes, expected) => {
    expect(estimateText(ago(minutes), now)).toBe(expected);
  });

  it("says nothing without a start time", async () => {
    expect(estimateText("", now)).toBeNull();
    window.history.replaceState(null, "", "/my/lineage/?id=s-speech");
    const client = createFakeClient({ scenario: "building" });
    const found = await client.lineage("s-speech");
    if (!("id" in found) || found.status.kind !== "building") throw new Error("not building");
    vi.spyOn(client, "lineage").mockResolvedValue({
      ...found,
      status: { kind: "building", stage: "check" },
    });
    show(<LineageScreen />, client);
    await says("ふつうは 4〜6 分ほどでできあがります。");
    expect(document.querySelector("[data-estimate]")).toBeNull();
  });

  it.each<[Scenario, boolean]>([
    ["building", true],
    ["queued", false],
  ])("%s", async (scenario, shown) => {
    window.history.replaceState(null, "", "/my/lineage/?id=s-speech");
    show(<LineageScreen />, scenario);
    await says("ふつうは 4〜6 分ほどでできあがります。");
    expect(document.querySelector("[data-estimate]") !== null).toBe(shown);
    if (shown) expect(text()).toContain("あと約 2 分（目安）");
  });
});

describe("what stays after signing out", () => {
  it("drops the draft on sign-out", async () => {
    sessionStorage.setItem("pp-account-draft", "x");
    show(<AccountBar />);
    fireEvent.click(await screen.findByRole("button", { name: "利用者" }));
    fireEvent.click(button("ログアウト"));
    await waitFor(() => expect(navigate).toHaveBeenCalled());
    expect(sessionStorage.getItem("pp-account-draft")).toBeNull();
  });

  it("never gives one account's draft to another", async () => {
    sessionStorage.setItem(
      "pp-account-draft",
      JSON.stringify({ accountNumber: "SOMEONE", theme: "Secret Topic" }),
    );
    show(<MyScreen />);
    await says("Speech Enhancement");
    expect(screen.queryByLabelText("テーマ名")).toBeNull();
    expect(sessionStorage.getItem("pp-account-draft")).toBeNull();
  });

  it("hides the page while it sits in the back/forward cache", async () => {
    show(<MyScreen />);
    await says("Speech Enhancement");
    const wrapper = () => document.querySelector<HTMLElement>("body > div > div");
    const shell = wrapper();
    act(() => {
      window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
    });
    expect(shell?.style.visibility).toBe("hidden");
    act(() => {
      window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    });
    await says("Speech Enhancement");
    expect(wrapper()?.style.visibility).toBe("");
  });

  it("clears the other tabs", async () => {
    const client = show(<MyScreen />);
    await says("Speech Enhancement");
    await client.logout();
    const other = new BroadcastChannel("pp-account");
    other.postMessage("signed_out");
    await says("この画面を見るには、ログインが必要です。");
    expect(text()).not.toContain("Speech Enhancement");
    other.close();
  });
});

describe("account actions run once", () => {
  it("ignores a double tap and shows the export inside the dialog", async () => {
    const client = createFakeClient();
    const send = vi.spyOn(client, "exportData");
    Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    show(<AccountScreen />, client);
    await says("アカウント番号");
    fireEvent.click(button("アカウントを消す…"));
    const first = button("先にデータを書き出す");
    fireEvent.click(first);
    fireEvent.click(first);
    await waitFor(() =>
      expect(screen.getByRole("dialog").textContent).toContain("データを書き出しました。"),
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("says why an administrator was refused", async () => {
    const client = createFakeClient();
    vi.spyOn(client, "deleteAccount").mockResolvedValue("admin_refused");
    show(<AccountScreen />, client);
    await says("アカウント番号");
    fireEvent.click(button("アカウントを消す…"));
    fireEvent.click(button("Google で確かめて進む"));
    await says("Google で確かめました");
    fireEvent.click(await screen.findByRole("button", { name: "アカウントを消す" }));
    await says("管理者のアカウントは、ここからは消せません。");
  });
});

describe("one lineage", () => {
  const at = (id: string) => window.history.replaceState(null, "", `/my/lineage/?id=${id}`);

  it("waits with the stages and finishes", async () => {
    at("s-speech");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const client = createFakeClient({ scenario: "building" });
    show(<LineageScreen />, client);
    await says("このページを閉じても、作成は続きます。");
    expect(document.querySelector('[aria-current="step"]')?.textContent).toContain("自動検査");
    expect(text()).toContain("あなただけに表示しています");
    const done = await createFakeClient({ scenario: "default" }).lineage("s-speech");
    vi.spyOn(client, "lineage").mockResolvedValue(done);
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    await says("完成しました");
    vi.useRealTimers();
  });

  it("says it waits for another build", async () => {
    at("s-speech");
    show(<LineageScreen />, "queued");
    await says("ほかの家系図を作っています。終わりしだい始めます。");
    expect(button("取り消す")).toBeTruthy();
    expectNoLeak(THEMES);
  });

  it("asks again without putting the theme in a URL", async () => {
    at("s-speech");
    show(<LineageScreen />, "failed");
    await says("理由: 論文が十分に見つかりませんでした。もう少し広いテーマ名でお試しください。");
    fireEvent.click(button("もう一度作る"));
    expect(navigate).toHaveBeenCalledWith("/my/");
    expect(sessionStorage.getItem("pp-account-draft")).toContain("Speech Enhancement");
    expectNoLeak(THEMES, { draft: true });
  });

  it("shows a rights stop with a private contact", async () => {
    at("s-speech");
    show(<LineageScreen />, "rights");
    await says("権利者からの依頼により、表示を止めています。");
    expectNoLeak(THEMES);
  });

  it("does not tell a missing id from another person's", async () => {
    at("someone-else");
    show(<LineageScreen />);
    await says("この家系図は見つかりません。すでに消したか、リンクが正しくない可能性があります。");
    expectNoLeak(THEMES);
  });

  it("deletes from the lineage and goes back to the list", async () => {
    at("s-nas");
    show(<LineageScreen />);
    await says("あなただけに表示しています");
    fireEvent.click(button("この家系図を消す"));
    fireEvent.click(screen.getByRole("button", { name: "消す" }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/my/"));
  });
});

describe("the reused viewer", () => {
  const theme = "Neural Architecture Search";
  const openEvidence = () => {
    const opener = document.querySelector<HTMLButtonElement>("details li button");
    if (!opener) throw new Error("no relation to open");
    fireEvent.click(opener);
  };
  const searches = () => document.querySelectorAll('a[href*="semanticscholar.org/search"]');

  it("would leak without the private wrapper", () => {
    render(<LineageTree artifact={sampleArtifact(theme)} slug="nas" themeName={theme} />);
    openEvidence();
    expect(searches().length).toBeGreaterThan(0);
    expect(document.querySelector("[data-report-edge]")).not.toBeNull();
  });

  it("has no report link and no title search in it", async () => {
    render(<PrivateViewer artifact={sampleArtifact(theme)} />);
    openEvidence();
    await waitFor(() => expect(screen.getByTestId("edge-evidence-panel")).toBeTruthy());
    await waitFor(() => expect(searches()).toHaveLength(0));
    // The titles stay, as text without a link.
    expect(document.querySelectorAll("[data-private-viewer] a:not([href])").length).toBeGreaterThan(
      0,
    );
    expect(document.querySelector("[data-report-edge]")).toBeNull();
    expect(text()).not.toContain("誤りを報告");
    expectNoLeak([theme]);
  });
});

describe("L2, known and still open (#1196)", () => {
  it("the viewer puts the search text into the address", async () => {
    render(<PrivateViewer artifact={sampleArtifact("Speech Enhancement")} />);
    const search = document.querySelector<HTMLInputElement>(
      '[data-private-viewer] input[type="search"], [data-private-viewer] input[type="text"]',
    );
    if (!search) throw new Error("no search field in the viewer");
    fireEvent.change(search, { target: { value: "Speech" } });
    // When this fails, the leak is fixed: drop VIEWER_URL_PARAMS too.
    await waitFor(() => expect(window.location.search).toContain("q=Speech"));
  });
});

describe("account and sign-out", () => {
  it("shows the account, renames and exports", async () => {
    show(<AccountScreen />);
    await says("アカウント番号");
    expect(text()).toContain("Google（2027年2月から）");
    expect(text()).toContain("メールアドレスは保存していないため、表示できません。");
    expect(text()).toContain("新しく作った家系図 1 / 3 件");
    expect(text()).toContain("次に増える日 3月1日 午前9時");
    expect(text()).toContain("2 / 50 件");
    expect(text()).toContain("7K3M-92QD");
    fireEvent.click(button("変更"));
    const input = screen.getByLabelText("表示名（20 文字まで）");
    fireEvent.change(input, { target: { value: "研究者" } });
    fireEvent.click(button("保存"));
    await says("表示名を変えました。");
    expect(document.querySelector("[data-display-name]")?.textContent).toBe("研究者");
    const create = vi.fn(() => "blob:x");
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: vi.fn() });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    fireEvent.click(button("自分のデータを書き出す"));
    await says("データを書き出しました。");
    expect(create).toHaveBeenCalled();
    vi.restoreAllMocks();
    expectNoLeak(THEMES);
  });

  it("deletes the account in two steps", async () => {
    const client = createFakeClient();
    const destroy = vi.spyOn(client, "deleteAccount");
    show(<AccountScreen />, client);
    await says("アカウント番号");
    fireEvent.click(button("アカウントを消す…"));
    expect(screen.getByRole("dialog").textContent).toContain(
      "家系図 2 件と、アカウントが消えます。",
    );
    expect(screen.getByRole("dialog").textContent).toContain("およそ 31 日で消えます。");
    expect(document.activeElement).toBe(button("やめる"));
    expect(screen.queryByRole("button", { name: "アカウントを消す" })).toBeNull();
    fireEvent.click(button("Google で確かめて進む"));
    await says("Google で確かめました");
    expect(destroy).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "アカウントを消す" }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/login/"));
    expect(sessionStorage.getItem("pp-account-notice")).toBe("account_deleted");
  });

  it("does not delete an administrator", async () => {
    show(<AccountScreen />, "admin");
    await says("管理者のアカウントは、ここからは消せません。");
    expect(screen.queryByRole("button", { name: "アカウントを消す…" })).toBeNull();
  });

  it("signs out from the menu, which Esc closes", async () => {
    show(<AccountBar />);
    const toggle = await screen.findByRole("button", { name: "利用者" });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
    fireEvent.click(toggle);
    fireEvent.click(button("ログアウト"));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/login/"));
    expect(sessionStorage.getItem("pp-account-notice")).toBe("signed_out");
  });

  it("says on the sign-in page that Google stays signed in", async () => {
    sessionStorage.setItem("pp-account-notice", "signed_out");
    const { AccountShell } = await import("../../components/account/shell");
    render(<AccountShell>{null}</AccountShell>);
    await says("共用の端末では、Google からもログアウトしてください。");
  });
});
