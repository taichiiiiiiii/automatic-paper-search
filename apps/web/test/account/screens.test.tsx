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
import { dailyResetJa, rejectionText, resetJa } from "../../lib/account/text";
import type { AccountClient } from "../../lib/account/types";

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams("") }));

const navigate = vi.fn();

beforeEach(() => {
  window.history.replaceState(null, "", "/my/");
  localStorage.setItem("pp.theme.onboarded", "1");
});
afterEach(() => {
  cleanup();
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

/** No link on a private screen opens a public Issue, and no link that leaves
 * the site carries a theme name. */
function expectNoLeak(...themes: string[]) {
  // The whole name, whatever joins its words (the repository's own URL
  // contains 「search」).
  const plainWords = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ");
  const words = themes.map(plainWords);
  for (const a of document.querySelectorAll("a[href]")) {
    const url = a.getAttribute("href") ?? "";
    expect(url).not.toMatch(/\/issues/);
    if (!/^[a-z]+:\/\//i.test(url)) continue;
    const plain = plainWords(decodeURIComponent(url.replace(/\+/g, " ")));
    for (const word of words) expect(plain).not.toContain(word);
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
    expectNoLeak(...THEMES);
  });

  it.each<[Scenario, string]>([
    ["login-cancelled", "ログインをやめました。"],
    ["login-failed", "ログインを確かめられませんでした。もう一度お試しください。"],
    ["cookie-blocked", "ログインには cookie が要ります。ブラウザの設定を確かめてください。"],
  ])("%s", async (scenario, message) => {
    show(<LoginScreen />, scenario);
    await says("Google で続ける");
    fireEvent.click(button("Google で続ける"));
    expect((await screen.findByRole("alert")).textContent).toBe(message);
    expect(button("Google で続ける（もう一度）")).toBeTruthy();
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
    expect(text()).toContain("保存しないもの: メールアドレス、Google の名前と写真、パスワード。");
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
    expectNoLeak(...THEMES);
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
    expect(text()).toContain("84 論文");
    expect(text()).toContain("できました");
    const link = screen.getByRole("link", { name: "「Neural Architecture Search」を見る" });
    expect(link.getAttribute("href")).toBe("/my/lineage/?id=s-nas");
    expect(screen.getAllByRole("row")).toHaveLength(3);
    expectNoLeak(...THEMES);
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
    ["failed", "家系図を作れませんでした。今月の件数には数えていません。理由: 論文が足りない"],
    ["failed-counted", "家系図を作れませんでした。今月の件数に数えました。"],
    ["rights", "表示を止めています"],
  ])("shows the %s row", async (scenario, message) => {
    show(<MyScreen />, scenario);
    await says(message);
    expectNoLeak(...THEMES);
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
    expectNoLeak(...THEMES);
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
    ["user-limit", "今月の 3 件を使い切りました。3月1日 午前9時（日本時間）からまた作れます。"],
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
    expectNoLeak(...THEMES, "Graph Rewiring");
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
    // Even at the reader's own limit (§7.2).
    await ask("user-limit", theme);
    await says(message);
    expect(document.querySelector(`[data-answer] a[href="${to}"]`)).not.toBeNull();
  });

  it("keeps the typed theme when the session ended, and never puts it in a URL", async () => {
    const client = createFakeClient();
    vi.spyOn(client, "requestLineage").mockImplementation(async () => {
      const { AccountError } = await import("../../lib/account/types");
      throw new AccountError("session_expired");
    });
    await ask("default", "Graph Rewiring", client);
    await says("ログインの期限が切れました。");
    expect((screen.getByLabelText("テーマ名") as HTMLInputElement).value).toBe("Graph Rewiring");
    expect(sessionStorage.getItem("pp-account-draft")).toBe("Graph Rewiring");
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
    const done = await createFakeClient().lineage("s-speech");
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
    expectNoLeak(...THEMES);
  });

  it("asks again without putting the theme in a URL", async () => {
    at("s-speech");
    show(<LineageScreen />, "failed");
    await says("理由: 論文が足りない");
    fireEvent.click(button("もう一度頼む"));
    expect(navigate).toHaveBeenCalledWith("/my/");
    expect(sessionStorage.getItem("pp-account-draft")).toBe("Speech Enhancement");
    expectNoLeak(...THEMES);
  });

  it("shows a rights stop with a private contact", async () => {
    at("s-speech");
    show(<LineageScreen />, "rights");
    await says("権利者からの依頼により、表示を止めています。");
    expectNoLeak(...THEMES);
  });

  it("does not tell a missing id from another person's", async () => {
    at("someone-else");
    show(<LineageScreen />);
    await says("見つかりません。消されたか、リンクが違います。");
    expectNoLeak(...THEMES);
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
    expect(document.querySelector("[data-report-edge]")).toBeNull();
    expect(text()).not.toContain("誤りを報告");
    expectNoLeak(theme);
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
    expectNoLeak(...THEMES);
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
    fireEvent.click(screen.getByRole("button", { name: "アカウントを消す" }));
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
