import type { Conventions } from "@organizer-bot/conventions/rules";
import { parse } from "yaml";

import { config } from "./config.ts";
import type { GitHubRequest } from "./github.ts";

export const cache_ttl_ms = 60_000;

export class ConventionsUnavailable extends Error {}

type Entry = { conventions: Conventions; fetched_at: number };

const cache = new Map<string, Entry>();

let last_known: Conventions | undefined;

const isConventions = (value: unknown): value is Conventions => {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    ["commit", "issue", "pull_request", "common", "subject"].every(
      (key) => typeof candidate[key] === "object" && candidate[key] !== null,
    ) &&
    Array.isArray(candidate["footers"]) &&
    Array.isArray(candidate["deleted_bot_comments"])
  );
};

class ConventionsNotFound extends Error {}

const fetchConventions = async (
  request: GitHubRequest,
  full_name: string,
): Promise<Conventions> => {
  const raw = "application/vnd.github.raw+json";
  const own = await request(
    "GET",
    `/repos/${full_name}/contents/.github/conventions.yml`,
    undefined,
    raw,
  );
  const source =
    own.status === 200 && typeof own.body === "string"
      ? own
      : await request(
          "GET",
          `/repos/${config.conventions_repository}/contents/conventions.yml`,
          undefined,
          raw,
        );
  if (source.status === 404 && (own.status === 404 || own.status === 200)) {
    throw new ConventionsNotFound(`規約のファイルが見つからない: ${source.status}`);
  }
  if (source.status !== 200 || typeof source.body !== "string") {
    throw new Error(`規約のファイルを読めなかった: ${source.status}`);
  }
  const parsed: unknown = parse(source.body);
  if (!isConventions(parsed)) {
    throw new Error("規約のファイルの形が違う");
  }
  return parsed;
};

export const readConventions = async (
  request: GitHubRequest,
  full_name: string,
  now = Date.now(),
): Promise<Conventions> => {
  const cached = cache.get(full_name);
  if (cached !== undefined && now - cached.fetched_at < cache_ttl_ms) {
    return cached.conventions;
  }
  try {
    const conventions = await fetchConventions(request, full_name);
    cache.set(full_name, { conventions, fetched_at: now });
    last_known = conventions;
    return conventions;
  } catch (error) {
    if (error instanceof ConventionsNotFound) {
      throw new ConventionsUnavailable(error.message);
    }
    if (cached !== undefined) {
      console.error(`${full_name} の規約を読み直せず、最後に読めた規約を使う`, error);
      return cached.conventions;
    }
    if (last_known !== undefined) {
      console.error(`${full_name} の規約を読めず、最後に読めた規約を使う`, error);
      return last_known;
    }
    throw new ConventionsUnavailable(error instanceof Error ? error.message : "規約を読めなかった");
  }
};

export const readConventionsOrSkip = async (
  request: GitHubRequest,
  full_name: string,
  skipped: string,
): Promise<Conventions | undefined> => {
  try {
    return await readConventions(request, full_name);
  } catch (error) {
    if (error instanceof ConventionsUnavailable) {
      console.error(`${full_name} の規約がないので、${skipped}`, error);
      return undefined;
    }
    throw error;
  }
};
