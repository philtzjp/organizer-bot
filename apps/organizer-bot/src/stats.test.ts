import { describe, expect, it } from "vite-plus/test";

import type { GitHubRequest, GitHubResponse } from "./github.ts";
import { collectStats, firstWeek, modelsSince, parseModelSignature } from "./stats-collect.ts";
import { blobSha, publishFiles, stats_message } from "./stats-publish.ts";
import { renderStats } from "./stats-render.ts";
import type { Stats } from "./stats-render.ts";

type Call = { method: string; path: string; body: unknown };

const now = new Date("2026-10-07T12:00:00Z");

const repository = (
  name: string,
  options: {
    private?: boolean;
    archived?: boolean;
    fork?: boolean;
    commits?: number;
    pull_requests?: number;
    languages?: [string, number][];
  } = {},
) => ({
  id: `id-${name}`,
  name,
  isPrivate: options.private ?? true,
  isArchived: options.archived ?? false,
  isFork: options.fork ?? false,
  languages: {
    edges: (options.languages ?? []).map(([language, size]) => ({
      size,
      node: { name: language, color: "#123456" },
    })),
  },
  defaultBranchRef: { target: { history: { totalCount: options.commits ?? 0 } } },
  pullRequests: { totalCount: options.pull_requests ?? 0 },
});

const createFakeGraphQL = (
  repositories: ReturnType<typeof repository>[],
  dates: Record<string, string[]>,
  pull_requests: Record<
    string,
    { mergedAt: string | null; updatedAt: string; body: string | null }[]
  > = {},
): { request: GitHubRequest; calls: Call[] } => {
  const calls: Call[] = [];
  const request: GitHubRequest = async (method, path, body) => {
    calls.push({ method, path, body });
    const payload = body as { query: string; variables: Record<string, unknown> };
    const variables = payload.variables;
    if (variables["organization"] !== undefined) {
      return {
        status: 200,
        body: {
          data: {
            organization: {
              repositories: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: repositories,
              },
            },
          },
        },
      } satisfies GitHubResponse;
    }
    if (payload.query.includes("pullRequests(")) {
      const nodes = pull_requests[variables["id"] as string] ?? [];
      return {
        status: 200,
        body: {
          data: {
            node: {
              pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes },
            },
          },
        },
      };
    }
    const nodes = (dates[variables["id"] as string] ?? []).map((committedDate) => ({
      committedDate,
    }));
    return {
      status: 200,
      body: {
        data: {
          node: {
            defaultBranchRef: {
              target: { history: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } },
            },
          },
        },
      },
    };
  };
  return { request, calls };
};

describe("collectStats", () => {
  it("週を日曜で区切り、今週を含めて 52 週を見る", () => {
    expect(firstWeek(now).toISOString()).toBe("2025-10-12T00:00:00.000Z");
  });

  it("モデル集計の開始日を 6 か月前にする", () => {
    expect(modelsSince(now).toISOString()).toBe("2026-04-07T00:00:00.000Z");
  });

  it("PR の先頭行の署名からモデル名を取り出し、bot や署名なしを除く", () => {
    expect(parseModelSignature("✳︎ Anthropic Claude Opus 5.5\n\n## 背景")).toBe("Claude Opus 5.5");
    expect(parseModelSignature("✳︎ Google Gemini 4 Neon")).toBe("Gemini 4 Neon");
    expect(parseModelSignature("✳︎ philtz-automation-bot\n\n## 背景")).toBeNull();
    expect(parseModelSignature("## 背景")).toBeNull();
    expect(parseModelSignature(null)).toBeNull();
  });

  it("外すリポジトリと fork と archive 済みを、それぞれの決まりで数える", async () => {
    const fake = createFakeGraphQL(
      [
        repository("app", {
          private: false,
          commits: 2,
          pull_requests: 3,
          languages: [["TypeScript", 300]],
        }),
        repository("skrivt", {
          commits: 1,
          pull_requests: 1,
          languages: [
            ["Swift", 100],
            ["TypeScript", 100],
          ],
        }),
        repository("excluded-repository", {
          commits: 5,
          pull_requests: 1,
          languages: [["HTML", 9999]],
        }),
        repository("forked", { fork: true, commits: 9, pull_requests: 1, languages: [["C", 500]] }),
        repository("old", {
          archived: true,
          commits: 1,
          pull_requests: 1,
          languages: [["Perl", 50]],
        }),
      ],
      {
        "id-app": ["2026-10-06T00:00:00Z", "2025-10-12T01:00:00Z"],
        "id-skrivt": ["2026-10-04T00:00:00Z"],
        "id-old": ["2026-01-01T00:00:00Z"],
      },
      {
        "id-app": [
          {
            mergedAt: "2026-10-06T00:00:00Z",
            updatedAt: "2026-10-06T00:00:00Z",
            body: "✳︎ Anthropic Claude Opus 5.5\n\n## 背景",
          },
          {
            mergedAt: "2026-09-01T00:00:00Z",
            updatedAt: "2026-09-01T00:00:00Z",
            body: "✳︎ philtz-automation-bot\n\n## 背景",
          },
          {
            mergedAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            body: "✳︎ Google Gemini 4 Neon\n\n## 背景",
          },
        ],
        "id-skrivt": [
          {
            mergedAt: "2026-10-04T00:00:00Z",
            updatedAt: "2026-10-04T00:00:00Z",
            body: "✳︎ Google Gemini 4 Neon\n\n## 背景",
          },
        ],
        "id-old": [
          {
            mergedAt: "2026-09-01T00:00:00Z",
            updatedAt: "2026-09-01T00:00:00Z",
            body: "✳︎ OpenAI GPT-5\n\n## 背景",
          },
        ],
      },
    );
    const stats = await collectStats(fake.request, "example-org", now);

    expect(stats.repositories).toEqual({ public: 1, private: 2, archived: 1 });
    expect(
      fake.calls.some(
        (call) =>
          (call.body as { variables: { id?: string } }).variables.id === "id-excluded-repository",
      ),
    ).toBe(false);
    expect(
      fake.calls.some(
        (call) => (call.body as { variables: { id?: string } }).variables.id === "id-forked",
      ),
    ).toBe(false);

    expect(stats.weekly_commits.reduce((sum, week) => sum + week.count, 0)).toBe(4);

    expect(stats.weekly_commits[0]!.count).toBe(1);
    expect(stats.weekly_commits[51]!.count).toBe(2);
    expect(stats.languages.map((language) => [language.name, language.bytes])).toEqual([
      ["TypeScript", 400],
      ["Swift", 100],
    ]);
    expect(stats.models).toEqual([
      { name: "Claude Opus 5.5", count: 1 },
      { name: "Gemini 4 Neon", count: 1 },
    ]);
  });
});

const sample: Stats = {
  generated_at: now.toISOString(),
  repositories: { public: 4, private: 37, archived: 78 },
  weekly_commits: Array.from({ length: 52 }, (_, index) => ({
    week_start: new Date(firstWeek(now).getTime() + index * 7 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10),
    count: index,
  })),
  languages: [
    { name: "Rust", color: "#dea584", bytes: 70 },
    { name: "C++", color: "#f34b7d", bytes: 30 },
  ],
  models: [
    { name: "Claude Opus 5.5", count: 60 },
    { name: "Gemini 4 Neon", count: 40 },
  ],
};

describe("renderStats", () => {
  it("広い画面用とスマートフォン用を、明るい表示用と暗い表示用で作る", () => {
    const files = renderStats(sample);
    expect(Object.keys(files).sort()).toEqual([
      "stats-narrow-dark.svg",
      "stats-narrow-light.svg",
      "stats-wide-dark.svg",
      "stats-wide-light.svg",
    ]);
    for (const svg of Object.values(files)) {
      expect(svg.startsWith("<svg ")).toBe(true);
      expect(svg).toContain(">41<");
      expect(svg).toContain("C++");
      expect(svg).toContain("Models in the last 6 months");
      expect(svg).toContain("Claude Opus 5.5");
    }
  });

  it("同じ統計からは同じ SVG を作る", () => {
    expect(renderStats(sample)).toEqual(renderStats(sample));
  });

  it("SVG の title に指定した組織名を入れる", () => {
    const files = renderStats(sample, "osaxyz");
    for (const svg of Object.values(files)) {
      expect(svg).toContain("<title>osaxyz on GitHub:");
    }
  });
});

describe("publishFiles", () => {
  const target = {
    owner: "example-org",
    repository: ".github",
    branch: "main",
    directory: "images",
    message: stats_message,
  };

  const createFakeGitHub = async (
    existing: Record<string, string>,
  ): Promise<{ request: GitHubRequest; calls: Call[] }> => {
    const calls: Call[] = [];
    const tree = await Promise.all(
      Object.entries(existing).map(async ([path, content]) => ({
        path,
        sha: await blobSha(content),
      })),
    );
    const request: GitHubRequest = async (method, path, body) => {
      calls.push({ method, path, body });
      if (path.endsWith("/git/ref/heads/main")) {
        return { status: 200, body: { object: { sha: "head-sha" } } };
      }
      if (path.endsWith("/git/commits/head-sha")) {
        return { status: 200, body: { tree: { sha: "tree-sha" } } };
      }
      if (path.includes("/git/trees/tree-sha")) {
        return { status: 200, body: { tree } };
      }
      if (method === "POST" && path.endsWith("/git/trees")) {
        return { status: 201, body: { sha: "new-tree" } };
      }
      if (method === "POST" && path.endsWith("/git/commits")) {
        return { status: 201, body: { sha: "new-commit" } };
      }
      return { status: 200, body: {} };
    };
    return { request, calls };
  };

  it("git と同じ方法で blob の sha を出す", async () => {
    expect(await blobSha("hello svg\n")).toBe("65c18643f34c1f1d728f3155a4873c1a8157b33a");
  });

  it("中身が同じならコミットしない", async () => {
    const fake = await createFakeGitHub({ "images/a.svg": "<svg/>" });
    expect(await publishFiles(fake.request, target, { "a.svg": "<svg/>" })).toEqual({
      status: "unchanged",
    });
    expect(fake.calls.some((call) => call.method === "POST" || call.method === "PATCH")).toBe(
      false,
    );
  });

  it("変わったファイルだけを書き、早送りでブランチを進める", async () => {
    const fake = await createFakeGitHub({ "images/a.svg": "<svg/>", "images/b.svg": "<svg/>" });
    const result = await publishFiles(fake.request, target, {
      "a.svg": "<svg/>",
      "b.svg": "<svg>new</svg>",
    });
    expect(result).toEqual({ status: "committed", sha: "new-commit", changed: ["images/b.svg"] });
    const tree = fake.calls.find(
      (call) => call.method === "POST" && call.path.endsWith("/git/trees"),
    );
    expect((tree?.body as { tree: { path: string }[] }).tree.map((entry) => entry.path)).toEqual([
      "images/b.svg",
    ]);
    const commit = fake.calls.find(
      (call) => call.method === "POST" && call.path.endsWith("/git/commits"),
    );
    expect((commit?.body as { message: string }).message).toBe(stats_message);
    expect(fake.calls.at(-1)).toEqual({
      method: "PATCH",
      path: "/repos/example-org/.github/git/refs/heads/main",
      body: { sha: "new-commit", force: false },
    });
  });
});
