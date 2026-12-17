import { checkConventions } from "./check.ts";
import type { CheckTarget } from "./check.ts";
import { configure, config, splitRepository } from "./config.ts";
import type { ConfigEnv } from "./config.ts";
import { cleanFooters } from "./footers.ts";
import type { FooterTarget } from "./footers.ts";
import {
  createInstallationRequest,
  createOrganizationRequest,
  expectOk,
  readAll,
  resolveBotIdentity,
} from "./github.ts";
import type { GitHubRequest } from "./github.ts";
import { listQueuedPullRequests } from "./merge-queue.ts";
import type { RepositoryTarget } from "./merge-queue.ts";
import {
  deleteRefusals,
  merge_label,
  mergePullRequest,
  readMergeLabelActor,
  removeMergeLabel,
  reportRefusal,
  waitForMerge,
} from "./merge.ts";
import type { MergeRequest, PullRequestTarget } from "./merge.ts";
import { isConventionsSource, syncConventionsSkill } from "./skill-sync.ts";
import { collectStats } from "./stats-collect.ts";
import { publishFiles, stats_message } from "./stats-publish.ts";
import { renderStats } from "./stats-render.ts";
import { verifySignature } from "./webhook.ts";

export type Env = ConfigEnv & {
  GH_APP_ID: string;

  GH_APP_PRIVATE_KEY: string;
  GH_WEBHOOK_SECRET: string;
};

type ExecutionContext = {
  waitUntil(promise: Promise<unknown>): void;
};

export type CheckSuitePullRequest = {
  number: number;
  head?: { sha?: string; repo?: { url?: string } | null };
  base?: { ref?: string; repo?: { url?: string } | null };
};

export type WebhookEvent = {
  action: string;
  installation: { id: number };
  sender: { login: string };
  repository: { name: string; owner: { login: string } };
  label?: { name: string };
  pull_request?: {
    number: number;
    state: string;
    title: string;
    body: string | null;
    user: { login: string };
    head: { sha: string };
    base: { ref: string };
    labels: { name: string }[];
    merged?: boolean;
  };
  issue?: {
    number: number;
    state: string;
    title: string;
    body: string | null;
    user: { login: string };
  };
  comment?: { id: number; body: string | null; user: { login: string } };
  check_suite?: {
    head_sha: string;
    status?: string;
    conclusion?: string | null;
    pull_requests?: CheckSuitePullRequest[];
  };
};

export const handled_events = ["pull_request", "issues", "issue_comment", "check_suite"];

const finishMerge = async (request: GitHubRequest, target: PullRequestTarget): Promise<void> => {
  await removeMergeLabel(request, target).catch((error: unknown) => {
    console.error(
      `${target.owner}/${target.repository}#${target.number} のラベルを外せなかった`,
      error,
    );
  });
  await deleteRefusals(request, target).catch((error: unknown) => {
    console.error(
      `${target.owner}/${target.repository}#${target.number} の断ったコメントを消せなかった`,
      error,
    );
  });
  if (isConventionsSource(target.owner, target.repository)) {
    await syncSkill(request);
  }
};

type AttemptOutcome = "merged" | "pending" | "waiting" | "refused";

const attemptMerge = async (
  request: GitHubRequest,
  target: MergeRequest,
): Promise<AttemptOutcome> => {
  try {
    const result = await mergePullRequest(request, target);
    if (result.status === "waiting") {
      console.log(
        `${target.owner}/${target.repository}#${target.number} は検査の完了を待つ: ${result.reasons.join(" / ")}`,
      );
      return "waiting";
    }
    if (result.status === "refused") {
      await reportRefusal(request, target, result.reasons);
      return "refused";
    }
    if (result.status === "merged") {
      console.log(
        `${target.owner}/${target.repository}#${target.number} を ${result.sha} でマージした`,
      );
      await finishMerge(request, target);
      return "merged";
    }

    const outcome = await waitForMerge(request, target, result.uuid);
    if (outcome.status === "merged") {
      console.log(
        `${target.owner}/${target.repository}#${target.number} を ${outcome.sha} でマージした`,
      );
      await finishMerge(request, target);
      return "merged";
    }
    if (outcome.status === "failed") {
      await reportRefusal(request, target, [`GitHub がマージに失敗した: ${outcome.message}`]);
      return "refused";
    }
    console.log(
      `${target.owner}/${target.repository}#${target.number} のマージは GitHub の中でまだ終わっていない。マージされたイベントで片付ける`,
    );
    return "pending";
  } catch (error) {
    console.error(
      `${target.owner}/${target.repository}#${target.number} のマージに失敗した`,
      error,
    );
    await reportRefusal(request, target, ["bot の処理が途中で失敗した。Worker のログを確かめる"]);
    return "refused";
  }
};

export type TriggerActor = {
  number: number;
  login: string;
};

export const advanceMergeQueue = async (
  request: GitHubRequest,
  repository: RepositoryTarget,
  trigger_actor?: TriggerActor,
): Promise<void> => {
  const visited = new Set<number>();
  for (;;) {
    const queue = await listQueuedPullRequests(request, repository);
    const head = queue[0];
    if (head === undefined || visited.has(head.number)) {
      return;
    }
    visited.add(head.number);
    const target: PullRequestTarget = {
      owner: repository.owner,
      repository: repository.repository,
      number: head.number,
    };
    const labeled_by =
      trigger_actor?.number === head.number
        ? trigger_actor.login
        : await readMergeLabelActor(request, target);
    const outcome = await attemptMerge(request, { ...target, labeled_by });
    if (outcome === "waiting" || outcome === "pending") {
      return;
    }
  }
};

const handleLabeled = async (request: GitHubRequest, event: WebhookEvent): Promise<void> => {
  await advanceMergeQueue(
    request,
    {
      owner: event.repository.owner.login,
      repository: event.repository.name,
    },
    {
      number: event.pull_request!.number,
      login: event.sender.login,
    },
  );
};

type PullRequestSummary = {
  number: number;
  state: string;
  head: { sha: string; repo: { full_name: string } | null };
  labels: { name: string }[];
};

const isWaitingPullRequest = (
  pull_request: PullRequestSummary,
  full_name: string,
  head_sha: string,
): boolean =>
  pull_request.state === "open" &&
  pull_request.head.sha === head_sha &&
  pull_request.head.repo?.full_name === full_name &&
  (pull_request.labels ?? []).some((label) => label.name === merge_label);

// fallow-ignore-next-line complexity -- 既存の処理構造を維持するため別対応で分割する
export const findCheckSuiteTargets = async (
  request: GitHubRequest,
  event: WebhookEvent,
): Promise<PullRequestTarget[]> => {
  const suite = event.check_suite;
  if (suite === undefined || suite.head_sha === "") {
    return [];
  }
  const owner = event.repository.owner.login;
  const repository = event.repository.name;
  const full_name = `${owner}/${repository}`;
  const listed = suite.pull_requests ?? [];
  const candidates: PullRequestSummary[] = [];
  if (listed.length > 0) {
    const seen = new Set<number>();
    for (const item of listed) {
      if (seen.has(item.number)) {
        continue;
      }
      seen.add(item.number);

      if (
        item.head?.repo?.url !== undefined &&
        item.base?.repo?.url !== undefined &&
        item.head.repo.url !== item.base.repo.url
      ) {
        continue;
      }
      if (item.head?.sha !== undefined && item.head.sha !== suite.head_sha) {
        continue;
      }
      const response = await request("GET", `/repos/${full_name}/pulls/${item.number}`);
      if (response.status === 404) {
        continue;
      }
      candidates.push(expectOk(response, "PR を読む") as PullRequestSummary);
    }
  } else {
    const pulls = await readAll<PullRequestSummary>(
      request,
      `/repos/${full_name}/commits/${suite.head_sha}/pulls`,
      (body) => body as PullRequestSummary[],
    );
    candidates.push(...pulls);
  }
  const seen = new Set<number>();
  const targets: PullRequestTarget[] = [];
  for (const pull_request of candidates) {
    if (
      seen.has(pull_request.number) ||
      !isWaitingPullRequest(pull_request, full_name, suite.head_sha)
    ) {
      continue;
    }
    seen.add(pull_request.number);
    targets.push({ owner, repository, number: pull_request.number });
  }
  return targets;
};

const handleCheckSuite = async (request: GitHubRequest, event: WebhookEvent): Promise<void> => {
  const targets = await findCheckSuiteTargets(request, event);
  if (targets.length === 0) {
    return;
  }
  await advanceMergeQueue(request, {
    owner: event.repository.owner.login,
    repository: event.repository.name,
  });
};

export const isMergedWithLabel = (name: string, event: WebhookEvent): boolean =>
  name === "pull_request" &&
  event.action === "closed" &&
  event.pull_request?.merged === true &&
  (event.pull_request.labels ?? []).some((label) => label.name === merge_label);

export const readFooterTarget = (name: string, event: WebhookEvent): FooterTarget | undefined => {
  if (!["opened", "created", "edited"].includes(event.action)) {
    return undefined;
  }
  const base = { owner: event.repository.owner.login, repository: event.repository.name };
  if (name === "issues" && event.issue !== undefined) {
    return {
      ...base,
      kind: "issue",
      id: event.issue.number,
      body: event.issue.body ?? "",
      author: event.issue.user.login,
    };
  }
  if (name === "pull_request" && event.pull_request !== undefined) {
    return {
      ...base,
      kind: "pull_request",
      id: event.pull_request.number,
      body: event.pull_request.body ?? "",
      author: event.pull_request.user.login,
    };
  }
  if (name === "issue_comment" && event.comment !== undefined) {
    return {
      ...base,
      kind: "comment",
      id: event.comment.id,
      body: event.comment.body ?? "",
      author: event.comment.user.login,
    };
  }
  return undefined;
};

export const readCheckTarget = (name: string, event: WebhookEvent): CheckTarget | undefined => {
  const base = { owner: event.repository.owner.login, repository: event.repository.name };
  const pull_request = event.pull_request;
  if (
    name === "pull_request" &&
    pull_request !== undefined &&
    ["opened", "edited", "reopened", "synchronize"].includes(event.action) &&
    pull_request.state === "open"
  ) {
    return {
      ...base,
      kind: "pull_request",
      number: pull_request.number,
      title: pull_request.title,
      body: pull_request.body ?? "",
      head_sha: pull_request.head.sha,
    };
  }
  const issue = event.issue;
  if (
    name === "issues" &&
    issue !== undefined &&
    ["opened", "edited", "reopened"].includes(event.action) &&
    issue.state === "open"
  ) {
    return {
      ...base,
      kind: "issue",
      number: issue.number,
      title: issue.title,
      body: issue.body ?? "",
    };
  }
  return undefined;
};

const handleMergedPullRequest = async (
  request: GitHubRequest,
  repository: RepositoryTarget,
  event: WebhookEvent,
): Promise<void> => {
  if (isMergedWithLabel("pull_request", event)) {
    await finishMerge(request, {
      ...repository,
      number: event.pull_request!.number,
    });
  }
  await advanceMergeQueue(request, repository);
};

const isMergeLabelEvent = (event: WebhookEvent): boolean => event.label?.name === merge_label;

const handlePullRequestMergeEvent = async (
  request: GitHubRequest,
  event: WebhookEvent,
): Promise<boolean> => {
  const repository = {
    owner: event.repository.owner.login,
    repository: event.repository.name,
  };
  if (event.action === "labeled" && isMergeLabelEvent(event)) {
    await handleLabeled(request, event);
    return true;
  }
  if (event.action === "unlabeled" && isMergeLabelEvent(event)) {
    await advanceMergeQueue(request, repository);
    return true;
  }
  if (event.action === "closed" && event.pull_request?.merged === true) {
    await handleMergedPullRequest(request, repository, event);
    return true;
  }
  return false;
};

const handleMergeEvent = async (
  request: GitHubRequest,
  name: string,
  event: WebhookEvent,
): Promise<boolean> => {
  if (name === "check_suite") {
    if (event.action === "completed") {
      await handleCheckSuite(request, event);
    }
    return true;
  }
  if (name === "pull_request") {
    return handlePullRequestMergeEvent(request, event);
  }
  return false;
};

export const handleEvent = async (
  request: GitHubRequest,
  name: string,
  event: WebhookEvent,
): Promise<void> => {
  if (await handleMergeEvent(request, name, event)) {
    return;
  }
  const footer_target = readFooterTarget(name, event);
  if (footer_target !== undefined) {
    const result = await cleanFooters(request, footer_target);
    if (result !== "unchanged") {
      console.log(
        `${footer_target.owner}/${footer_target.repository} の ${footer_target.kind} ${footer_target.id} のフッターを処理した: ${result}`,
      );
    }
  }
  const check_target = readCheckTarget(name, event);
  if (check_target !== undefined) {
    const violations = await checkConventions(request, check_target);
    if (violations.length > 0) {
      console.log(
        `${check_target.owner}/${check_target.repository} の ${check_target.kind} ${check_target.number} に規約の違反が ${violations.length} 件ある`,
      );
    }
  }
};

const handle = async (env: Env, name: string, event: WebhookEvent): Promise<void> => {
  if (name === "check_suite" && event.action !== "completed") {
    return;
  }
  const request = await createInstallationRequest(
    env.GH_APP_ID,
    env.GH_APP_PRIVATE_KEY,
    event.installation.id,
  );
  await resolveBotIdentity(env.GH_APP_ID, env.GH_APP_PRIVATE_KEY, request);
  await handleEvent(request, name, event);
};

const syncSkill = async (request: GitHubRequest): Promise<void> => {
  if (config.skills_repository === undefined) {
    return;
  }
  try {
    const result = await syncConventionsSkill(request);
    console.log(
      result.status === "committed"
        ? `conventions スキルを ${result.sha} で更新した: ${result.changed.join(", ")}`
        : "conventions スキルは変わっていない",
    );
  } catch (error) {
    console.error("conventions スキルの更新に失敗した", error);
  }
};

const updateProfileStats = async (env: Env): Promise<void> => {
  if (config.profile_repository === undefined) {
    return;
  }
  const profile_repository = config.profile_repository;
  const request = await createOrganizationRequest(
    env.GH_APP_ID,
    env.GH_APP_PRIVATE_KEY,
    config.organization,
  );
  await resolveBotIdentity(env.GH_APP_ID, env.GH_APP_PRIVATE_KEY, request);
  const files = renderStats(await collectStats(request, config.organization), config.organization);
  const result = await publishFiles(
    request,
    {
      ...splitRepository(profile_repository),
      branch: "main",
      directory: "images",
      message: stats_message,
    },
    files,
  );
  console.log(
    result.status === "committed"
      ? `統計のグラフを ${result.sha} で更新した: ${result.changed.join(", ")}`
      : "統計のグラフは変わっていない",
  );
};

export const stats_cron = "30 22 * * *";

export const skill_cron = "0 15 * * *";

export const scheduledTasks = (
  cron: string,
  settings: Pick<typeof config, "skills_repository" | "profile_repository"> = config,
): ("stats" | "skill")[] => {
  const tasks: ("stats" | "skill")[] =
    cron === stats_cron ? ["stats"] : cron === skill_cron ? ["skill"] : [];
  return tasks.filter(
    (task) =>
      (task === "stats" ? settings.profile_repository : settings.skills_repository) !== undefined,
  );
};

export default {
  async scheduled(
    controller: { cron: string },
    env: Env,
    context: ExecutionContext,
  ): Promise<void> {
    configure(env);
    const tasks = scheduledTasks(controller.cron);
    if (tasks.includes("stats")) {
      context.waitUntil(
        updateProfileStats(env).catch((error: unknown) => {
          console.error("統計のグラフの更新に失敗した", error);
        }),
      );
    }
    if (tasks.includes("skill")) {
      context.waitUntil(
        createOrganizationRequest(env.GH_APP_ID, env.GH_APP_PRIVATE_KEY, config.organization)
          .then(async (request) => {
            await resolveBotIdentity(env.GH_APP_ID, env.GH_APP_PRIVATE_KEY, request);
            await syncSkill(request);
          })
          .catch((error: unknown) => {
            console.error("conventions スキルの更新に失敗した", error);
          }),
      );
    }
  },

  async fetch(request: Request, env: Env, context: ExecutionContext): Promise<Response> {
    configure(env);
    const url = new URL(request.url);
    if (url.pathname !== "/webhook") {
      return new Response("Not Found", { status: 404 });
    }
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
    }
    const body = await request.text();
    if (
      !(await verifySignature(
        env.GH_WEBHOOK_SECRET,
        body,
        request.headers.get("x-hub-signature-256"),
      ))
    ) {
      return new Response("Unauthorized", { status: 401 });
    }
    const name = request.headers.get("x-github-event") ?? "";
    if (!handled_events.includes(name)) {
      return new Response(null, { status: 204 });
    }

    context.waitUntil(
      handle(env, name, JSON.parse(body) as WebhookEvent).catch((error: unknown) => {
        console.error(`${name} のイベントの処理に失敗した`, error);
      }),
    );
    return new Response(null, { status: 202 });
  },
};
