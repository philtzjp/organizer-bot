import { allowedScope } from "@organizer-bot/conventions/rules";
import { parse } from "yaml";

import { findViolations } from "./check.ts";
import { config } from "./config.ts";
import { readConventionsOrSkip } from "./conventions.ts";
import { botCommitter, botSignature, expectOk, readAll } from "./github.ts";
import type { GitHubRequest } from "./github.ts";
import { queue_label, updatePullRequestBranch } from "./merge-queue.ts";

export const merge_label = queue_label;

export type PullRequestTarget = {
  owner: string;
  repository: string;
  number: number;
};

export type MergeRequest = PullRequestTarget & {
  labeled_by?: string | undefined;
};

export type MergeResult =
  | { status: "merged"; sha: string }
  | { status: "pending"; uuid: string }
  | { status: "waiting"; reasons: string[] }
  | { status: "refused"; reasons: string[] };

export type AsyncMergeStatus =
  | { status: "merged"; sha: string }
  | { status: "failed"; message: string }
  | { status: "pending" };

type PullRequest = {
  state: string;
  draft: boolean;
  title: string;
  body: string | null;
  user: { login: string };
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { ref: string; repo: { full_name: string; default_branch: string } };
};

type CheckRun = {
  id?: number;
  name: string;
  status: string;
  conclusion: string | null;
  app: { id: number } | null;
};
type CommitStatus = { context: string; state: string };
type BranchRule = {
  type: string;
  parameters?: {
    required_status_checks?: { context: string; integration_id?: number }[];
    required_approving_review_count?: number;
    dismiss_stale_reviews_on_push?: boolean;
  };
};
type Review = { user: { login: string } | null; state: string; commit_id: string };

const passing_conclusions = new Set(["success", "neutral", "skipped"]);

const old_status_context = "organizer-bot/conventions";

const readBranchRules = async (
  request: GitHubRequest,
  full_name: string,
  branch: string,
): Promise<BranchRule[]> =>
  expectOk(
    await request("GET", `/repos/${full_name}/rules/branches/${encodeURIComponent(branch)}`),
    "ruleset を読む",
  ) as BranchRule[];

const readRequiredChecks = async (
  request: GitHubRequest,
  full_name: string,
  branch: string,
  rules: BranchRule[],
): Promise<{ context: string; integration_id?: number }[]> => {
  const from_rulesets = rules
    .filter((rule) => rule.type === "required_status_checks")
    .flatMap((rule) => rule.parameters?.required_status_checks ?? []);
  const protection = await request(
    "GET",
    `/repos/${full_name}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`,
  );
  const from_protection =
    protection.status === 200
      ? (
          (protection.body as { checks?: { context: string; app_id: number | null }[] }).checks ??
          []
        ).map((check) => ({
          context: check.context,
          ...(check.app_id === null ? {} : { integration_id: check.app_id }),
        }))
      : [];
  return [...from_rulesets, ...from_protection];
};

type WorkflowRun = { id: number; name: string; status: string; conclusion: string | null };
type CheckOutcome = { refused: string[]; waiting: string[] };
type ContentsEntry = { name: string; path: string; type: string };

const active_pr_types = new Set(["opened", "synchronize", "reopened", "labeled"]);

const asStringList = (value: unknown): string[] | undefined => {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  return undefined;
};

const globToRegExp = (pattern: string): RegExp => {
  let source = "^";
  for (let index = 0; index < pattern.length;) {
    if (pattern.startsWith("**/", index)) {
      source += "(?:.*/)?";
      index += 3;
    } else if (pattern.startsWith("**", index)) {
      source += ".*";
      index += 2;
    } else if (pattern[index] === "*") {
      source += "[^/]*";
      index += 1;
    } else if (pattern[index] === "?") {
      source += "[^/]";
      index += 1;
    } else {
      source += pattern[index]!.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      index += 1;
    }
  }
  return new RegExp(`${source}$`);
};

const matchesPatterns = (patterns: string[], value: string): boolean => {
  let matched = false;
  for (const pattern of patterns) {
    if (pattern.startsWith("!")) {
      if (globToRegExp(pattern.slice(1)).test(value)) {
        matched = false;
      }
    } else if (globToRegExp(pattern).test(value)) {
      matched = true;
    }
  }
  return matched;
};

// fallow-ignore-next-line complexity -- 既存の処理構造を維持するため別対応で分割する
const workflowTriggersOnPullRequest = async (
  raw: string,
  base_ref: string,
  readChangedPaths: () => Promise<string[]>,
): Promise<{ triggers: boolean; name?: string | undefined }> => {
  let parsed: unknown;
  try {
    parsed = parse(raw);
  } catch {
    return { triggers: false };
  }
  if (parsed === null || typeof parsed !== "object") {
    return { triggers: false };
  }
  const document = parsed as { name?: unknown; on?: unknown };
  const name =
    typeof document.name === "string" && document.name.trim() !== ""
      ? document.name.trim()
      : undefined;
  const on = document.on;
  if (typeof on === "string") {
    return { triggers: on === "pull_request" || on === "pull_request_target", name };
  }
  if (Array.isArray(on)) {
    return { triggers: on.includes("pull_request") || on.includes("pull_request_target"), name };
  }
  if (on === null || typeof on !== "object") {
    return { triggers: false };
  }
  const triggers = on as Record<string, unknown>;
  for (const key of ["pull_request", "pull_request_target"]) {
    if (!(key in triggers)) {
      continue;
    }
    const setting = triggers[key];
    if (setting === null || setting === undefined) {
      return { triggers: true, name };
    }
    if (typeof setting !== "object") {
      continue;
    }
    const record = setting as Record<string, unknown>;
    const types = asStringList(record["types"]);
    if (types !== undefined && !types.some((type) => active_pr_types.has(type))) {
      continue;
    }
    const branches = asStringList(record["branches"]);
    if (branches !== undefined && branches.length > 0 && !matchesPatterns(branches, base_ref)) {
      continue;
    }
    const branches_ignore = asStringList(record["branches-ignore"]);
    if (
      branches_ignore !== undefined &&
      branches_ignore.length > 0 &&
      matchesPatterns(branches_ignore, base_ref)
    ) {
      continue;
    }
    const paths = asStringList(record["paths"]);
    const paths_ignore = asStringList(record["paths-ignore"]);
    if (
      (paths !== undefined && paths.length > 0) ||
      (paths_ignore !== undefined && paths_ignore.length > 0)
    ) {
      const changed = await readChangedPaths();
      if (
        paths !== undefined &&
        paths.length > 0 &&
        !changed.some((path) => matchesPatterns(paths, path))
      ) {
        continue;
      }
      if (
        paths_ignore !== undefined &&
        paths_ignore.length > 0 &&
        !changed.some((path) => !matchesPatterns(paths_ignore, path))
      ) {
        continue;
      }
    }
    return { triggers: true, name };
  }
  return { triggers: false };
};

// fallow-ignore-next-line complexity -- 既存の処理構造を維持するため別対応で分割する
const findExpectedWorkflows = async (
  request: GitHubRequest,
  full_name: string,
  base_ref: string,
  sha: string,
  readChangedPaths: () => Promise<string[]>,
): Promise<string[]> => {
  const listing = await request(
    "GET",
    `/repos/${full_name}/contents/.github/workflows?ref=${encodeURIComponent(sha)}`,
  );
  if (listing.status === 404 || !Array.isArray(listing.body)) {
    return [];
  }
  if (listing.status < 200 || listing.status >= 300) {
    expectOk(listing, ".github/workflows を読む");
  }
  const entries = (listing.body as ContentsEntry[]).filter(
    (entry) => entry.type === "file" && /\.(ya?ml)$/i.test(entry.name),
  );
  const expected: string[] = [];
  const raw = "application/vnd.github.raw+json";
  for (const entry of entries) {
    const path = entry.path.split("/").map(encodeURIComponent).join("/");
    const file = await request(
      "GET",
      `/repos/${full_name}/contents/${path}?ref=${encodeURIComponent(sha)}`,
      undefined,
      raw,
    );
    if (file.status !== 200 || typeof file.body !== "string") {
      continue;
    }
    const result = await workflowTriggersOnPullRequest(file.body, base_ref, readChangedPaths);
    if (result.triggers) {
      expected.push(result.name ?? entry.name);
    }
  }
  return expected;
};

export const latestByName = <T extends { id?: number; name: string }>(items: T[]): T[] => {
  const latest = new Map<string, T>();
  for (const item of items) {
    const current = latest.get(item.name);
    if (current === undefined || (item.id ?? 0) > (current.id ?? 0)) {
      latest.set(item.name, item);
    }
  }
  return [...latest.values()];
};

// fallow-ignore-next-line complexity -- 既存の処理構造を維持するため別対応で分割する
const checkAllChecks = async (
  request: GitHubRequest,
  full_name: string,
  branch: string,
  sha: string,
  check_runs: CheckRun[],
  statuses: CommitStatus[],
  readChangedPaths: () => Promise<string[]>,
): Promise<CheckOutcome> => {
  const workflow_runs = (
    expectOk(
      await request("GET", `/repos/${full_name}/actions/runs?head_sha=${sha}&per_page=100`),
      "workflow の実行を読む",
    ) as { workflow_runs: WorkflowRun[] }
  ).workflow_runs;
  const refused: string[] = [];
  const waiting: string[] = [];

  for (const run of latestByName(check_runs)) {
    if (run.status !== "completed") {
      waiting.push(`検査 ${run.name} がまだ終わっていない`);
    } else if (!passing_conclusions.has(run.conclusion ?? "")) {
      refused.push(`検査 ${run.name} が失敗している`);
    }
  }
  for (const run of latestByName(workflow_runs)) {
    if (run.status !== "completed") {
      waiting.push(`workflow ${run.name} がまだ終わっていない`);
    } else if (!passing_conclusions.has(run.conclusion ?? "")) {
      refused.push(`workflow ${run.name} が失敗している`);
    }
  }
  for (const status of statuses) {
    if (status.state === "pending") {
      waiting.push(`検査 ${status.context} がまだ終わっていない`);
    } else if (status.state !== "success") {
      refused.push(`検査 ${status.context} が失敗している`);
    }
  }
  if (
    check_runs.length === 0 &&
    workflow_runs.length === 0 &&
    refused.length === 0 &&
    waiting.length === 0
  ) {
    const expected = await findExpectedWorkflows(request, full_name, branch, sha, readChangedPaths);
    for (const workflow of expected) {
      waiting.push(`workflow ${workflow} がまだ始まっていない`);
    }
  }
  return { refused: [...new Set(refused)], waiting: [...new Set(waiting)] };
};

// fallow-ignore-next-line complexity -- 既存の処理構造を維持するため別対応で分割する
const checkRequiredChecks = async (
  request: GitHubRequest,
  full_name: string,
  branch: string,
  sha: string,
  rules: BranchRule[],
  readChangedPaths: () => Promise<string[]>,
): Promise<CheckOutcome> => {
  const required = await readRequiredChecks(request, full_name, branch, rules);
  const check_runs = await readAll<CheckRun>(
    request,
    `/repos/${full_name}/commits/${sha}/check-runs`,
    (body) => (body as { check_runs: CheckRun[] }).check_runs,
  );
  const statuses = (
    expectOk(
      await request("GET", `/repos/${full_name}/commits/${sha}/status`),
      "commit status を読む",
    ) as { statuses: CommitStatus[] }
  ).statuses.filter((status) => status.context !== old_status_context);
  if (required.length === 0) {
    return checkAllChecks(request, full_name, branch, sha, check_runs, statuses, readChangedPaths);
  }
  const refused: string[] = [];
  const waiting: string[] = [];
  for (const check of required) {
    const runs = check_runs.filter(
      (run) =>
        run.name === check.context &&
        (check.integration_id === undefined || run.app?.id === check.integration_id),
    );
    const status = statuses.find((candidate) => candidate.context === check.context);
    if (
      runs.some(
        (run) => run.status === "completed" && passing_conclusions.has(run.conclusion ?? ""),
      ) ||
      status?.state === "success"
    ) {
      continue;
    }
    if (
      runs.some((run) => run.status !== "completed") ||
      status?.state === "pending" ||
      (runs.length === 0 && status === undefined)
    ) {
      waiting.push(`必須の検査 ${check.context} がまだ終わっていない`);
    } else {
      refused.push(`必須の検査 ${check.context} が失敗している`);
    }
  }
  return { refused, waiting };
};

// fallow-ignore-next-line complexity -- 既存の処理構造を維持するため別対応で分割する
const checkApprovals = async (
  request: GitHubRequest,
  full_name: string,
  branch: string,
  number: number,
  author: string,
  head_sha: string,
  rules: BranchRule[],
): Promise<string[]> => {
  const protection = await request(
    "GET",
    `/repos/${full_name}/branches/${encodeURIComponent(branch)}/protection/required_pull_request_reviews`,
  );
  const legacy =
    protection.status === 200
      ? (protection.body as {
          required_approving_review_count?: number;
          dismiss_stale_reviews?: boolean;
        })
      : undefined;
  const pull_request_rules = rules
    .filter((rule) => rule.type === "pull_request")
    .map((rule) => rule.parameters ?? {});
  const required = Math.max(
    0,
    legacy?.required_approving_review_count ?? 0,
    ...pull_request_rules.map((rule) => rule.required_approving_review_count ?? 0),
  );
  if (required === 0) {
    return [];
  }
  const dismiss_stale =
    legacy?.dismiss_stale_reviews === true ||
    pull_request_rules.some((rule) => rule.dismiss_stale_reviews_on_push === true);
  const reviews = await readAll<Review>(
    request,
    `/repos/${full_name}/pulls/${number}/reviews`,
    (body) => body as Review[],
  );

  const latest = new Map<string, Review>();
  for (const review of reviews) {
    const login = review.user?.login;
    if (
      login === undefined ||
      login === author ||
      !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)
    ) {
      continue;
    }
    latest.set(login, review);
  }
  const approvals = [...latest.values()].filter(
    (review) => review.state === "APPROVED" && (!dismiss_stale || review.commit_id === head_sha),
  ).length;
  return approvals >= required ? [] : [`承認が ${required} 件要るが、${approvals} 件しかない`];
};

const readDescription = (title: string): string | undefined =>
  title.match(/^[a-z]+(\([^)]*\))?: (.+)$/)?.[2];

const isOrganizationOwner = async (
  request: GitHubRequest,
  organization: string,
  login: string,
): Promise<boolean> => {
  const response = await request(
    "GET",
    `/orgs/${organization}/memberships/${encodeURIComponent(login)}`,
  );
  if (response.status === 404) {
    return false;
  }
  const membership = expectOk(response, "ラベルを付けた人の role を読む") as {
    role: string;
    state: string;
  };
  return membership.role === "admin" && membership.state === "active";
};

type IssueEvent = {
  event: string;
  actor: { login: string } | null;
  label?: { name: string };
};

export const readMergeLabelActor = async (
  request: GitHubRequest,
  target: PullRequestTarget,
): Promise<string | undefined> => {
  const full_name = `${target.owner}/${target.repository}`;
  const events = await readAll<IssueEvent>(
    request,
    `/repos/${full_name}/issues/${target.number}/events`,
    (body) => body as IssueEvent[],
  );
  let labeled_by: string | undefined;
  for (const event of events) {
    if (event.label?.name !== merge_label) {
      continue;
    }
    if (event.event === "labeled") {
      labeled_by = event.actor?.login;
    } else if (event.event === "unlabeled") {
      labeled_by = undefined;
    }
  }
  return labeled_by;
};

// fallow-ignore-next-line complexity -- 既存の処理構造を維持するため別対応で分割する
export const mergePullRequest = async (
  request: GitHubRequest,
  target: MergeRequest,
): Promise<MergeResult> => {
  const full_name = `${target.owner}/${target.repository}`;
  const pull_request = expectOk(
    await request("GET", `/repos/${full_name}/pulls/${target.number}`),
    "PR を読む",
  ) as PullRequest;

  const refused: string[] = [];
  if (pull_request.state !== "open") {
    refused.push("PR が開いていない");
  }
  if (pull_request.draft) {
    refused.push("PR が Draft のまま");
  }
  if (pull_request.head.repo?.full_name !== full_name) {
    refused.push("fork からの PR はマージしない");
  }
  if (pull_request.base.ref !== pull_request.base.repo.default_branch) {
    refused.push(`マージ先が ${pull_request.base.repo.default_branch} ではない`);
  }
  const conventions = await readConventionsOrSkip(request, full_name, "規約の検査を省く");
  let description: string | undefined;
  if (conventions !== undefined) {
    description = readDescription(pull_request.title);
    if (description === undefined) {
      refused.push("PR のタイトルが type(scope): 説明 の形になっていない");
    }
    refused.push(
      ...findViolations(conventions, "pull_request", pull_request.title, pull_request.body ?? ""),
    );
  }
  if (refused.length > 0) {
    return { status: "refused", reasons: refused };
  }

  let changed_paths: string[] | undefined;
  const readChangedPaths = async (): Promise<string[]> => {
    if (changed_paths === undefined) {
      const files = await readAll<{ filename: string; previous_filename?: string }>(
        request,
        `/repos/${full_name}/pulls/${target.number}/files`,
        (body) => body as { filename: string }[],
      );
      changed_paths = files.flatMap((file) =>
        file.previous_filename === undefined
          ? [file.filename]
          : [file.filename, file.previous_filename],
      );
    }
    return changed_paths;
  };

  const base_ref = expectOk(
    await request(
      "GET",
      `/repos/${full_name}/git/ref/heads/${encodeURIComponent(pull_request.base.ref)}`,
    ),
    "main の先頭を読む",
  ) as { object: { sha: string } };
  const base_sha = base_ref.object.sha;
  const head_sha = pull_request.head.sha;

  const head_ref = expectOk(
    await request(
      "GET",
      `/repos/${full_name}/git/ref/heads/${encodeURIComponent(pull_request.head.ref)}`,
    ),
    "PR のブランチの先頭を読む",
  ) as { object: { sha: string } };
  if (head_ref.object.sha !== head_sha) {
    refused.push(
      "PR の head がブランチの先頭にまだ追いついていない。GitHub が push を反映するのを待ってからラベルを付け直す",
    );
  }
  const comparison = expectOk(
    await request("GET", `/repos/${full_name}/compare/${base_sha}...${head_sha}`),
    "main と PR を比べる",
  ) as { behind_by: number; ahead_by: number };
  if (comparison.ahead_by === 0) {
    refused.push("PR に変更がない");
  }
  if (refused.length > 0) {
    return { status: "refused", reasons: refused };
  }
  if (comparison.behind_by > 0) {
    const updated = await updatePullRequestBranch(request, target, head_sha);
    if (updated.status === "updated") {
      return {
        status: "waiting",
        reasons: [`${pull_request.base.ref} の最新を取り込んで検査の完了を待っている`],
      };
    }
    return {
      status: "refused",
      reasons: [
        `ブランチを ${pull_request.base.ref} に追いつかせる更新に失敗した: ${updated.message}`,
      ],
    };
  }
  const rules = await readBranchRules(request, full_name, pull_request.base.ref);
  const checks = await checkRequiredChecks(
    request,
    full_name,
    pull_request.base.ref,
    head_sha,
    rules,
    readChangedPaths,
  );
  refused.push(...checks.refused);
  const waiting = [...checks.waiting];
  const is_owner =
    target.labeled_by !== undefined &&
    (await isOrganizationOwner(request, target.owner, target.labeled_by));
  if (!is_owner) {
    refused.push(
      ...(await checkApprovals(
        request,
        full_name,
        pull_request.base.ref,
        target.number,
        pull_request.user.login,
        head_sha,
        rules,
      )),
    );
  }
  if (refused.length > 0) {
    return { status: "refused", reasons: [...refused, ...waiting] };
  }
  if (waiting.length > 0) {
    return { status: "waiting", reasons: waiting };
  }

  let subject: string;
  if (conventions !== undefined) {
    const paths = await readChangedPaths();
    subject = `${conventions.commit.squash_type}(${allowedScope(conventions, paths)}): ${description}`;
  } else {
    subject = pull_request.title;
  }

  const response = await request("PUT", `/repos/${full_name}/pulls/${target.number}/merge-async`, {
    merge_method: "squash",
    merge_action: "direct_merge",
    commit_title: subject,
    commit_message: "",
    sha: head_sha,
    bypass_rules: true,
  });
  const body = response.body as
    | { status?: string; sha?: string; details?: { uuid?: string; message?: string; sha?: string } }
    | undefined;
  if (
    (response.status === 200 || response.status === 202 || response.status === 409) &&
    body?.status === "merged"
  ) {
    return { status: "merged", sha: body.sha ?? body.details?.sha ?? "" };
  }
  if ((response.status === 202 || response.status === 409) && body?.details?.uuid !== undefined) {
    return { status: "pending", uuid: body.details.uuid };
  }
  return {
    status: "refused",
    reasons: [
      `GitHub がマージを受け付けなかった: ${response.status} ${body?.details?.message ?? JSON.stringify(response.body)}`,
    ],
  };
};

export const waitForMerge = async (
  request: GitHubRequest,
  target: PullRequestTarget,
  uuid: string,
  attempts = 10,
  wait = (milliseconds: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, milliseconds)),
): Promise<AsyncMergeStatus> => {
  const full_name = `${target.owner}/${target.repository}`;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const body = expectOk(
      await request("GET", `/repos/${full_name}/pulls/${target.number}/merge-async/${uuid}`),
      "マージの結果を読む",
    ) as { status: string; sha?: string; details?: { message?: string; sha?: string } };
    if (body.status === "merged") {
      return { status: "merged", sha: body.sha ?? body.details?.sha ?? "" };
    }
    if (body.status === "failed") {
      return { status: "failed", message: body.details?.message ?? "理由はわからない" };
    }
    await wait(2000);
  }
  return { status: "pending" };
};

const refusalMarker = (): string => `<!-- ${config.bot_login}:merge-refusal -->`;

const refusal_lead = "次の理由でマージしませんでした。";

export type Comment = { id: number; body: string | null; user: { login: string } | null };

export const isRefusalComment = (comment: Comment): boolean =>
  comment.user?.login === botCommitter().name &&
  ((comment.body ?? "").includes(refusalMarker()) || (comment.body ?? "").includes(refusal_lead));

export const deleteRefusals = async (
  request: GitHubRequest,
  target: PullRequestTarget,
): Promise<void> => {
  const full_name = `${target.owner}/${target.repository}`;
  const comments = await readAll<Comment>(
    request,
    `/repos/${full_name}/issues/${target.number}/comments`,
    (body) => body as Comment[],
  );
  for (const comment of comments.filter(isRefusalComment)) {
    const response = await request("DELETE", `/repos/${full_name}/issues/comments/${comment.id}`);

    if (response.status !== 404) {
      expectOk(response, "断ったコメントを消す");
    }
  }
};

export const reportRefusal = async (
  request: GitHubRequest,
  target: PullRequestTarget,
  reasons: string[],
): Promise<void> => {
  const full_name = `${target.owner}/${target.repository}`;
  await deleteRefusals(request, target);
  const body = [
    botSignature(),
    "",
    refusalMarker(),
    `${refusal_lead}直してから \`merge\` ラベルを付け直してください。マージできたら、このコメントは消えます。`,
    "",
    ...reasons.map((reason) => `- ${reason}`),
  ].join("\n");
  expectOk(
    await request("POST", `/repos/${full_name}/issues/${target.number}/comments`, { body }),
    "理由をコメントする",
  );
  await removeMergeLabel(request, target);
};

export const removeMergeLabel = async (
  request: GitHubRequest,
  target: PullRequestTarget,
): Promise<void> => {
  const response = await request(
    "DELETE",
    `/repos/${target.owner}/${target.repository}/issues/${target.number}/labels/${merge_label}`,
  );

  if (response.status !== 404) {
    expectOk(response, "ラベルを外す");
  }
};
