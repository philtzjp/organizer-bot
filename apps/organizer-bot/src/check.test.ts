import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vite-plus/test";

import {
  checkConventions,
  legacy_status_context,
  status_context,
  type CheckTarget,
} from "./check.ts";
import type { GitHubRequest, GitHubResponse } from "./github.ts";
import { readCheckTarget, type WebhookEvent } from "./index.ts";

const conventions_yml = readFileSync(
  new URL("../../../packages/conventions/fixtures/conventions.yml", import.meta.url),
  "utf8",
);
const repo = "/repos/example-org/app";
const marker = "<!-- example-bot:conventions -->";

type Call = { method: string; path: string; body: unknown };

const valid_body = [
  "✳︎ Anthropic Claude Opus 5.5",
  "",
  "## 背景",
  "",
  "- 名前の付け方が場所ごとに違う",
  "",
  "## 作業範囲",
  "",
  "- 命名規則を書いた",
].join("\n");

const createFakeGitHub = (comments: unknown[] = []): { request: GitHubRequest; calls: Call[] } => {
  const calls: Call[] = [];
  const request: GitHubRequest = async (method, path, body) => {
    calls.push({ method, path, body });
    if (method === "GET" && path === `${repo}/contents/.github/conventions.yml`) {
      return { status: 200, body: conventions_yml } satisfies GitHubResponse;
    }
    if (method === "GET" && path.startsWith(`${repo}/issues/7/comments`)) {
      return { status: 200, body: comments };
    }
    return { status: method === "DELETE" ? 204 : method === "POST" ? 201 : 200, body: {} };
  };
  return { request, calls };
};

const pull_request: CheckTarget = {
  owner: "example-org",
  repository: "app",
  kind: "pull_request",
  number: 7,
  title: "docs(docs): 命名規則を追加する",
  body: valid_body,
  head_sha: "head-sha",
};

const statusOf = (calls: Call[]): unknown =>
  calls.find((call) => call.path === `${repo}/statuses/head-sha`)?.body;

describe("checkConventions", () => {
  it("規約に合った PR には成功のステータスを付け、コメントしない", async () => {
    const fake = createFakeGitHub();
    const violations = await checkConventions(fake.request, pull_request);
    expect(violations).toEqual([]);
    expect((statusOf(fake.calls) as { state: string; context: string }).state).toBe("success");
    expect((statusOf(fake.calls) as { context: string }).context).toBe(status_context);
    expect(
      fake.calls.some((call) => call.path.endsWith("/comments") && call.method === "POST"),
    ).toBe(false);
  });

  it("移行のあいだは、同じ状態を旧い名前のステータスにも付ける", async () => {
    const fake = createFakeGitHub();
    await checkConventions(fake.request, { ...pull_request, title: "規約に合わないタイトル" });
    const statuses = fake.calls
      .filter((call) => call.path === `${repo}/statuses/head-sha`)
      .map((call) => call.body as { state: string; context: string });
    expect(statuses).toEqual([
      expect.objectContaining({ state: "failure", context: status_context }),
      expect.objectContaining({ state: "failure", context: legacy_status_context }),
    ]);
  });

  it("違反のある PR には失敗のステータスを付け、違反をコメントする", async () => {
    const fake = createFakeGitHub();
    const violations = await checkConventions(fake.request, { ...pull_request, title: "命名規則" });
    expect(violations.length).toBeGreaterThan(0);
    expect((statusOf(fake.calls) as { state: string }).state).toBe("failure");
    const comment = fake.calls.find(
      (call) => call.method === "POST" && call.path === `${repo}/issues/7/comments`,
    );
    const body = (comment?.body as { body: string }).body;
    expect(body.startsWith("✳︎ example-bot\n\n")).toBe(true);
    expect(body).toContain(marker);
  });

  it("フッターは取り除いたものとして検査する", async () => {
    const fake = createFakeGitHub();
    const violations = await checkConventions(fake.request, {
      ...pull_request,
      body: `${valid_body}\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)`,
    });
    expect(violations).toEqual([]);
  });

  it("前の違反のコメントがあれば、新しく作らずに書き直す", async () => {
    const fake = createFakeGitHub([
      { id: 11, body: `${marker}\n古い内容`, user: { login: "example-bot[bot]" } },
    ]);
    await checkConventions(fake.request, { ...pull_request, title: "命名規則" });
    expect(
      fake.calls.some(
        (call) => call.method === "PATCH" && call.path === `${repo}/issues/comments/11`,
      ),
    ).toBe(true);
    expect(
      fake.calls.some((call) => call.method === "POST" && call.path.endsWith("/comments")),
    ).toBe(false);
  });

  it("署名の付いた違反のコメントも書き直す", async () => {
    const fake = createFakeGitHub([
      { id: 13, body: `✳︎ example-bot\n\n${marker}\n古い内容`, user: { login: "example-bot[bot]" } },
    ]);
    await checkConventions(fake.request, { ...pull_request, title: "命名規則" });
    expect(
      fake.calls.some(
        (call) => call.method === "PATCH" && call.path === `${repo}/issues/comments/13`,
      ),
    ).toBe(true);
  });

  it("直ったら違反のコメントを消す", async () => {
    const fake = createFakeGitHub([
      { id: 11, body: `${marker}\n古い内容`, user: { login: "example-bot[bot]" } },
    ]);
    await checkConventions(fake.request, pull_request);
    expect(
      fake.calls.some(
        (call) => call.method === "DELETE" && call.path === `${repo}/issues/comments/11`,
      ),
    ).toBe(true);
  });

  it("人が書いた同じ目印のコメントには触らない", async () => {
    const fake = createFakeGitHub([
      { id: 12, body: `${marker}\n人のコメント`, user: { login: "alice" } },
    ]);
    await checkConventions(fake.request, pull_request);
    expect(fake.calls.some((call) => call.method === "DELETE")).toBe(false);
  });

  it("Issue にはステータスを付けない", async () => {
    const fake = createFakeGitHub();
    const { head_sha: _, ...issue } = pull_request;
    await checkConventions(fake.request, { ...issue, kind: "issue", title: "命名規則" });
    expect(fake.calls.some((call) => call.path.includes("/statuses/"))).toBe(false);
    expect(
      fake.calls.some(
        (call) => call.method === "POST" && call.path === `${repo}/issues/7/comments`,
      ),
    ).toBe(true);
  });
});

describe("readCheckTarget", () => {
  const common = {
    installation: { id: 1 },
    sender: { login: "alice" },
    repository: { name: "app", owner: { login: "example-org" } },
  };
  const pull = {
    number: 7,
    state: "open",
    title: "docs(docs): x を書く",
    body: "b",
    user: { login: "alice" },
    head: { sha: "head-sha" },
    base: { ref: "main" },
    labels: [],
  };

  it("PR の push では先頭のコミットを対象にする", () => {
    const event: WebhookEvent = { ...common, action: "synchronize", pull_request: pull };
    expect(readCheckTarget("pull_request", event)?.head_sha).toBe("head-sha");
  });

  it("閉じた PR は検査しない", () => {
    const event: WebhookEvent = {
      ...common,
      action: "edited",
      pull_request: { ...pull, state: "closed" },
    };
    expect(readCheckTarget("pull_request", event)).toBeUndefined();
  });

  it("ラベルのイベントは検査しない", () => {
    const event: WebhookEvent = { ...common, action: "labeled", pull_request: pull };
    expect(readCheckTarget("pull_request", event)).toBeUndefined();
  });

  it("Issue の作成と編集を検査する", () => {
    const event: WebhookEvent = {
      ...common,
      action: "opened",
      issue: { number: 3, state: "open", title: "t", body: null, user: { login: "alice" } },
    };
    expect(readCheckTarget("issues", event)?.kind).toBe("issue");
  });
});

describe("規約を読めないとき", () => {
  it("PR を止めないよう成功のステータスを付けて、違反を報告しない", async () => {
    const calls: Call[] = [];
    const request: GitHubRequest = async (method, path, body) => {
      calls.push({ method, path, body });
      return method === "GET" ? { status: 500, body: {} } : { status: 201, body: {} };
    };
    vi.resetModules();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fresh = await import("./check.ts");
    expect(await fresh.checkConventions(request, pull_request)).toEqual([]);
    expect(statusOf(calls)).toMatchObject({ state: "success", context: status_context });
    expect(calls.some((call) => call.path.endsWith("/comments"))).toBe(false);
  });
});
