import {
  checkIssue,
  checkPullRequest,
  stripFooters,
  type Conventions,
} from "@philtz/conventions/rules";

import { config } from "./config.ts";
import { readConventionsOrSkip } from "./conventions.ts";
import { botCommitter, botSignature, expectOk, readAll, type GitHubRequest } from "./github.ts";

export const status_context = "conventions";

export const legacy_status_context = "organizer-bot/conventions";

const postStatus = async (
  request: GitHubRequest,
  full_name: string,
  sha: string,
  state: "success" | "failure",
  description: string,
): Promise<void> => {
  for (const context of [status_context, legacy_status_context]) {
    expectOk(
      await request("POST", `/repos/${full_name}/statuses/${sha}`, { state, context, description }),
      "ステータスを付ける",
    );
  }
};

const reportMarker = (): string => `<!-- ${config.bot_login}:conventions -->`;

export type CheckTarget = {
  owner: string;
  repository: string;
  kind: "issue" | "pull_request";
  number: number;
  title: string;
  body: string;

  head_sha?: string;
};

export const findViolations = (
  conventions: Conventions,
  kind: CheckTarget["kind"],
  title: string,
  body: string,
): string[] => {
  const cleaned = stripFooters(conventions, body).body;
  return kind === "pull_request"
    ? checkPullRequest(conventions, title, cleaned)
    : checkIssue(conventions, title, cleaned);
};

const reportBody = (kind: CheckTarget["kind"], violations: string[]): string =>
  [
    botSignature(),
    "",
    reportMarker(),
    `${kind === "pull_request" ? "PR" : "Issue"} のタイトルと本文が、規約の \`.github/conventions.yml\` に合っていません。直すと、このコメントは消えます。`,
    "",
    ...violations.map((violation) => `- ${violation}`),
  ].join("\n");

type Comment = { id: number; body: string | null; user: { login: string } | null };

const updateReport = async (
  request: GitHubRequest,
  target: CheckTarget,
  violations: string[],
): Promise<void> => {
  const full_name = `${target.owner}/${target.repository}`;
  const comments = await readAll<Comment>(
    request,
    `/repos/${full_name}/issues/${target.number}/comments`,
    (body) => body as Comment[],
  );
  const existing = comments.find(
    (comment) =>
      comment.user?.login === botCommitter().name && (comment.body ?? "").includes(reportMarker()),
  );
  if (violations.length === 0) {
    if (existing !== undefined) {
      const response = await request(
        "DELETE",
        `/repos/${full_name}/issues/comments/${existing.id}`,
      );

      if (response.status !== 404) {
        expectOk(response, "違反のコメントを消す");
      }
    }
    return;
  }
  const body = reportBody(target.kind, violations);
  if (existing === undefined) {
    expectOk(
      await request("POST", `/repos/${full_name}/issues/${target.number}/comments`, { body }),
      "違反をコメントする",
    );
  } else if (existing.body !== body) {
    expectOk(
      await request("PATCH", `/repos/${full_name}/issues/comments/${existing.id}`, { body }),
      "違反のコメントを書き直す",
    );
  }
};

export const checkConventions = async (
  request: GitHubRequest,
  target: CheckTarget,
): Promise<string[]> => {
  const full_name = `${target.owner}/${target.repository}`;
  const conventions = await readConventionsOrSkip(request, full_name, "検査を省く");
  if (conventions === undefined) {
    if (target.head_sha !== undefined) {
      await postStatus(
        request,
        full_name,
        target.head_sha,
        "success",
        "規約を読めなかったので検査を省いた",
      );
    }
    return [];
  }
  const violations = findViolations(conventions, target.kind, target.title, target.body);
  if (target.head_sha !== undefined) {
    await postStatus(
      request,
      full_name,
      target.head_sha,
      violations.length === 0 ? "success" : "failure",
      violations.length === 0
        ? "タイトルと本文が規約に合っている"
        : `規約の違反が ${violations.length} 件ある。PR のコメントを見る`,
    );
  }
  await updateReport(request, target, violations);
  return violations;
};
