// #958 (D-57-15): the Publisher App's identity, shared by the daily check
// (apps/api) and the gate's removed_by (apps/pipeline).
import { describe, expect, it } from "vitest";
import {
  isPublisherAppIdentity,
  PUBLISHER_APP_BOT_LOGIN,
  PUBLISHER_APP_SLUG,
} from "../../src/publisher-app/index.js";

describe("publisher-app", () => {
  it("the bot login is <slug>[bot]", () => {
    expect(PUBLISHER_APP_SLUG).toBe("paperpilot-publisher-taichiiiiiiii");
    expect(PUBLISHER_APP_BOT_LOGIN).toBe("paperpilot-publisher-taichiiiiiiii[bot]");
  });

  it.each([
    [PUBLISHER_APP_BOT_LOGIN, "x@example.com", true],
    ["someone", `123+${PUBLISHER_APP_BOT_LOGIN}@users.noreply.github.com`, true],
    ["someone", `${PUBLISHER_APP_BOT_LOGIN}@users.noreply.github.com`, true],
    ["someone", `123+${PUBLISHER_APP_BOT_LOGIN.toUpperCase()}@USERS.NOREPLY.GITHUB.COM`, true],
    ["paperpilot-publisher[bot]", "1+paperpilot-publisher[bot]@users.noreply.github.com", false],
    [`${PUBLISHER_APP_BOT_LOGIN} `, "x@example.com", false],
    ["human", `${PUBLISHER_APP_BOT_LOGIN}@users.noreply.github.com.evil`, false],
    ["human", `x+${PUBLISHER_APP_BOT_LOGIN}@users.noreply.github.com`, false],
    [null, null, false],
  ])("(%j, %j) → %s", (name, email, want) => {
    expect(isPublisherAppIdentity(name, email)).toBe(want);
  });
});
