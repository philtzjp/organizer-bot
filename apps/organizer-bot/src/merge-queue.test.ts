import { readFileSync } from "node:fs";

import { describe, expect, it } from "vite-plus/test";

import type { GitHubRequest, GitHubResponse } from "./github.ts";
import { advanceMergeQueue, handleEvent } from "./index.ts";
import type { WebhookEvent } from "./index.ts";
import { listQueuedPullRequests, updatePullRequestBranch } from "./merge-queue.ts";

const conventions_yml = readFileSync(
  new URL("../../../packages/conventions/fixtures/conventions.yml", import.meta.url),
  "utf8",
);
const repo = "/repos/example-org/app";

const valid_body = [
  "✳︎ Anthropic Claude Opus 5.5",
  "",
  "## 背景",
  "",
  "- 複数 PR を順番にマージする",
  "",
  "## 作業範囲",
  "",
  "- キューのテスト",
].join("\n");

type Call = { method: string; path: string; body: unknown };

const makePr = (number: number, sha: string, labels: string[] = ["merge"]) => ({
  number,
  state: "open",
  draft: false,
  title: `docs(docs): 変更 ${number} を追加する`,
  body: valid_body,
  user: { login: "alice" },
  head: { ref: `docs/${number}-change`, sha, repo: { full_name: "example-org/app" } },
  base: { ref: "main", repo: { full_name: "example-org/app", default_branch: "main" } },
  labels: labels.map((name) => ({ name })),
});

describe("merge-queue", () => {
  it("merge ラベル付きのオープン PR だけを PR 番号昇順で返す", async () => {
    const request: GitHubRequest = async (method, path) => {
      if (
        method === "GET" &&
        path === `${repo}/pulls?state=open&sort=created&direction=asc&per_page=100&page=1`
      ) {
        return {
          status: 200,
          body: [
            makePr(12, "sha-12", ["merge"]),
            makePr(8, "sha-8", ["urgent"]),
            makePr(9, "sha-9", ["merge", "urgent"]),
          ],
        };
      }
      throw new Error(`想定していない呼び出し: ${method} ${path}`);
    };
    const queue = await listQueuedPullRequests(request, {
      owner: "example-org",
      repository: "app",
    });
    expect(queue.map((entry) => entry.number)).toEqual([9, 12]);
  });

  it("updatePullRequestBranch は 202 で updated、失敗で failed を返す", async () => {
    const ok_request: GitHubRequest = async () => ({ status: 202, body: {} });
    expect(
      await updatePullRequestBranch(
        ok_request,
        { owner: "example-org", repository: "app", number: 7 },
        "head-sha",
      ),
    ).toEqual({ status: "updated" });

    const fail_request: GitHubRequest = async () => ({
      status: 422,
      body: { message: "conflict" },
    });
    expect(
      await updatePullRequestBranch(
        fail_request,
        { owner: "example-org", repository: "app", number: 7 },
        "head-sha",
      ),
    ).toEqual({ status: "failed", message: "conflict" });
  });
});

describe("advanceMergeQueue", () => {
  const createQueueFake = (options: {
    pulls: ReturnType<typeof makePr>[];
    check_status?: Record<number, "success" | "in_progress" | "failure">;
    behind?: Record<number, number>;
    update_status?: Record<number, GitHubResponse>;
  }) => {
    const calls: Call[] = [];
    const active = new Map(options.pulls.map((pull) => [pull.number, pull]));

    const request: GitHubRequest = async (method, path, body) => {
      calls.push({ method, path, body });
      if (
        method === "GET" &&
        path === `${repo}/pulls?state=open&sort=created&direction=asc&per_page=100&page=1`
      ) {
        return { status: 200, body: [...active.values()] };
      }
      if (method === "GET" && path === `${repo}/contents/.github/conventions.yml`) {
        return { status: 200, body: conventions_yml };
      }
      if (method === "GET" && path === `${repo}/git/ref/heads/main`) {
        return { status: 200, body: { object: { sha: "base-sha" } } };
      }
      if (method === "GET" && path === `${repo}/rules/branches/main`) {
        return {
          status: 200,
          body: [
            {
              type: "required_status_checks",
              parameters: {
                required_status_checks: [{ context: "verify", integration_id: 15368 }],
              },
            },
          ],
        };
      }
      if (
        method === "GET" &&
        (path === `${repo}/branches/main/protection/required_status_checks` ||
          path === `${repo}/branches/main/protection/required_pull_request_reviews`)
      ) {
        return { status: 404, body: {} };
      }
      if (method === "GET" && path === "/orgs/example-org/memberships/bob") {
        return { status: 200, body: { role: "member", state: "active" } };
      }

      const pr_match = path.match(/^\/repos\/example-org\/app\/pulls\/(\d+)$/);
      if (method === "GET" && pr_match !== null) {
        const pr = active.get(Number(pr_match[1]));
        return pr === undefined ? { status: 404, body: {} } : { status: 200, body: pr };
      }
      const ref_match = path.match(
        /^\/repos\/example-org\/app\/git\/ref\/heads\/docs%2F(\d+)-change$/,
      );
      if (method === "GET" && ref_match !== null) {
        const pr = active.get(Number(ref_match[1]));
        return { status: 200, body: { object: { sha: pr?.head.sha ?? "" } } };
      }
      const compare_match = path.match(
        /^\/repos\/example-org\/app\/compare\/base-sha\.\.\.sha-(\d+)$/,
      );
      if (method === "GET" && compare_match !== null) {
        const number = Number(compare_match[1]);
        return {
          status: 200,
          body: { behind_by: options.behind?.[number] ?? 0, ahead_by: 1 },
        };
      }
      const checks_match = path.match(
        /^\/repos\/example-org\/app\/commits\/sha-(\d+)\/check-runs\?per_page=100&page=1$/,
      );
      if (method === "GET" && checks_match !== null) {
        const state = options.check_status?.[Number(checks_match[1])] ?? "success";
        return {
          status: 200,
          body: {
            check_runs: [
              {
                name: "verify",
                status: state === "in_progress" ? "in_progress" : "completed",
                conclusion: state === "in_progress" ? null : state,
                app: { id: 15368 },
              },
            ],
          },
        };
      }
      if (method === "GET" && path.endsWith("/status")) {
        return { status: 200, body: { statuses: [] } };
      }
      if (method === "GET" && path.endsWith("/files?per_page=100&page=1")) {
        return { status: 200, body: [{ filename: "docs/a.md" }] };
      }
      if (method === "GET" && path.endsWith("/events?per_page=100&page=1")) {
        return {
          status: 200,
          body: [{ event: "labeled", actor: { login: "bob" }, label: { name: "merge" } }],
        };
      }
      if (method === "GET" && path.endsWith("/comments?per_page=100&page=1")) {
        return { status: 200, body: [] };
      }
      if (method === "POST" && path.endsWith("/comments")) {
        return { status: 201, body: {} };
      }
      const update_match = path.match(/^\/repos\/example-org\/app\/pulls\/(\d+)\/update-branch$/);
      if (method === "PUT" && update_match !== null) {
        const number = Number(update_match[1]);
        return (
          options.update_status?.[number] ?? {
            status: 202,
            body: { message: "Updating pull request branch." },
          }
        );
      }
      const merge_match = path.match(/^\/repos\/example-org\/app\/pulls\/(\d+)\/merge-async$/);
      if (method === "PUT" && merge_match !== null) {
        return { status: 200, body: { status: "merged", sha: `merged-${merge_match[1]}` } };
      }
      const delete_label_match = path.match(
        /^\/repos\/example-org\/app\/issues\/(\d+)\/labels\/merge$/,
      );
      if (method === "DELETE" && delete_label_match !== null) {
        active.delete(Number(delete_label_match[1]));
        return { status: 200, body: [] };
      }
      throw new Error(`想定していない呼び出し: ${method} ${path}`);
    };

    return { request, calls, active };
  };

  it("先頭 PR が検査実行中のときは後続 PR に手を付けず待機する", async () => {
    const fake = createQueueFake({
      pulls: [makePr(10, "sha-10"), makePr(11, "sha-11")],
      check_status: { 10: "in_progress", 11: "success" },
    });
    await advanceMergeQueue(
      fake.request,
      { owner: "example-org", repository: "app" },
      { number: 11, login: "bob" },
    );
    expect(fake.calls.some((call) => call.path.endsWith("/pulls/11/merge-async"))).toBe(false);
    expect(fake.active.has(10)).toBe(true);
    expect(fake.active.has(11)).toBe(true);
  });

  it("先頭 PR をマージしたあと、後続 PR が behind なら自動で update-branch を呼ぶ", async () => {
    const fake = createQueueFake({
      pulls: [makePr(10, "sha-10"), makePr(11, "sha-11")],
      check_status: { 10: "success", 11: "success" },
      behind: { 10: 0, 11: 1 },
    });
    await advanceMergeQueue(fake.request, { owner: "example-org", repository: "app" });
    expect(
      fake.calls.some(
        (call) => call.method === "PUT" && call.path === `${repo}/pulls/10/merge-async`,
      ),
    ).toBe(true);
    expect(
      fake.calls.some(
        (call) => call.method === "PUT" && call.path === `${repo}/pulls/11/update-branch`,
      ),
    ).toBe(true);
    expect(fake.active.has(10)).toBe(false);
    expect(fake.active.has(11)).toBe(true);
  });

  it("先頭 PR が検査失敗で拒否されたらラベルを外し、次の PR を進める", async () => {
    const fake = createQueueFake({
      pulls: [makePr(10, "sha-10"), makePr(11, "sha-11")],
      check_status: { 10: "failure", 11: "success" },
    });
    await advanceMergeQueue(fake.request, { owner: "example-org", repository: "app" });
    expect(
      fake.calls.some(
        (call) => call.method === "DELETE" && call.path === `${repo}/issues/10/labels/merge`,
      ),
    ).toBe(true);
    expect(
      fake.calls.some(
        (call) => call.method === "PUT" && call.path === `${repo}/pulls/11/merge-async`,
      ),
    ).toBe(true);
    expect(fake.active.size).toBe(0);
  });

  it("pull_request の closed や unlabeled を受けたときも次の PR を進める", async () => {
    const closed_fake = createQueueFake({
      pulls: [makePr(11, "sha-11")],
      check_status: { 11: "success" },
    });
    const closed_event: WebhookEvent = {
      action: "closed",
      installation: { id: 1 },
      sender: { login: "example-bot[bot]" },
      repository: { name: "app", owner: { login: "example-org" } },
      pull_request: {
        number: 10,
        state: "closed",
        title: "docs(docs): 先行 PR を追加する",
        body: valid_body,
        user: { login: "alice" },
        head: { sha: "sha-10" },
        base: { ref: "main" },
        labels: [],
        merged: true,
      },
    };
    await handleEvent(closed_fake.request, "pull_request", closed_event);
    expect(
      closed_fake.calls.some(
        (call) => call.method === "PUT" && call.path === `${repo}/pulls/11/merge-async`,
      ),
    ).toBe(true);

    const unlabeled_fake = createQueueFake({
      pulls: [makePr(12, "sha-12")],
      check_status: { 12: "success" },
    });
    const unlabeled_event: WebhookEvent = {
      action: "unlabeled",
      installation: { id: 1 },
      sender: { login: "bob" },
      repository: { name: "app", owner: { login: "example-org" } },
      label: { name: "merge" },
      pull_request: {
        number: 10,
        state: "open",
        title: "docs(docs): 取り下げた PR を追加する",
        body: valid_body,
        user: { login: "alice" },
        head: { sha: "sha-10" },
        base: { ref: "main" },
        labels: [],
      },
    };
    await handleEvent(unlabeled_fake.request, "pull_request", unlabeled_event);
    expect(
      unlabeled_fake.calls.some(
        (call) => call.method === "PUT" && call.path === `${repo}/pulls/12/merge-async`,
      ),
    ).toBe(true);
  });
});
