import { readFileSync } from "node:fs";

import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { cache_ttl_ms } from "./conventions.ts";
import type { GitHubRequest } from "./github.ts";

const yml = readFileSync(
  new URL("../../../packages/conventions/fixtures/conventions.yml", import.meta.url),
  "utf8",
);

const fakeRequest = (
  responses: { status: number; body: unknown }[],
): { request: GitHubRequest; count: () => number } => {
  let calls = 0;
  return {
    request: async () => responses[Math.min(calls++, responses.length - 1)]!,
    count: () => calls,
  };
};

describe("readConventions", () => {
  let readConventions: typeof import("./conventions.ts").readConventions;
  let ConventionsUnavailable: typeof import("./conventions.ts").ConventionsUnavailable;

  beforeEach(async () => {
    vi.resetModules();
    ({ readConventions, ConventionsUnavailable } = await import("./conventions.ts"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("TTL の間は読み直さない", async () => {
    const fake = fakeRequest([{ status: 200, body: yml }]);
    await readConventions(fake.request, "o/a", 1000);
    await readConventions(fake.request, "o/a", 1000 + cache_ttl_ms - 1);
    expect(fake.count()).toBe(1);
    await readConventions(fake.request, "o/a", 1000 + cache_ttl_ms);
    expect(fake.count()).toBe(2);
  });

  it("読み直しに失敗したら、最後に読めた規約を使う", async () => {
    const good = fakeRequest([{ status: 200, body: yml }]);
    const first = await readConventions(good.request, "o/a", 0);
    const bad = fakeRequest([{ status: 500, body: {} }]);
    expect(await readConventions(bad.request, "o/a", cache_ttl_ms * 2)).toBe(first);
  });

  it("ほかのリポジトリの規約を、最後の手段にする", async () => {
    const good = fakeRequest([{ status: 200, body: yml }]);
    const first = await readConventions(good.request, "o/a", 0);
    const bad = fakeRequest([{ status: 500, body: {} }]);
    expect(await readConventions(bad.request, "o/b", 0)).toBe(first);
  });

  it("壊れた規約のファイルは捨てて、前の規約を使う", async () => {
    const good = fakeRequest([{ status: 200, body: yml }]);
    const first = await readConventions(good.request, "o/a", 0);
    const broken = fakeRequest([{ status: 200, body: "foo: bar" }]);
    expect(await readConventions(broken.request, "o/a", cache_ttl_ms * 2)).toBe(first);
  });

  it("何も読めないときは ConventionsUnavailable を投げる", async () => {
    const bad = fakeRequest([{ status: 404, body: {} }]);
    await expect(readConventions(bad.request, "o/a", 0)).rejects.toBeInstanceOf(
      ConventionsUnavailable,
    );
  });

  it("ほかのリポジトリに規約があっても 404 のリポジトリには流用しない", async () => {
    const good = fakeRequest([{ status: 200, body: yml }]);
    await readConventions(good.request, "o/a", 0);
    const missing = fakeRequest([{ status: 404, body: {} }]);
    await expect(readConventions(missing.request, "o/b", 0)).rejects.toBeInstanceOf(
      ConventionsUnavailable,
    );
  });
});
