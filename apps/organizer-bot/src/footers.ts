import {
  findCommentViolation,
  findDeletedComment,
  isCommentExcluded,
  stripFooters,
} from "@organizer-bot/conventions/rules";

import { readConventionsOrSkip } from "./conventions.ts";
import { botCommitter, expectOk } from "./github.ts";
import type { GitHubRequest } from "./github.ts";

export type FooterTarget = {
  owner: string;
  repository: string;
  kind: "issue" | "pull_request" | "comment";

  id: number;
  body: string;
  author: string;
};

export type FooterResult = "unchanged" | "stripped" | "deleted";

const deleteComment = async (
  request: GitHubRequest,
  full_name: string,
  id: number,
): Promise<void> => {
  const response = await request("DELETE", `/repos/${full_name}/issues/comments/${id}`);

  if (response.status !== 404) {
    expectOk(response, "コメントを消す");
  }
};

export const cleanFooters = async (
  request: GitHubRequest,
  target: FooterTarget,
): Promise<FooterResult> => {
  const full_name = `${target.owner}/${target.repository}`;
  const conventions = await readConventionsOrSkip(request, full_name, "本文の処理を省く");
  if (conventions === undefined) {
    return "unchanged";
  }
  if (isCommentExcluded(conventions, full_name)) {
    return "unchanged";
  }
  const enforced = target.kind === "comment";
  if (
    enforced &&
    (conventions.deleted_bot_comments.includes(target.author) ||
      findDeletedComment(conventions, target.body) !== undefined)
  ) {
    await deleteComment(request, full_name, target.id);
    return "deleted";
  }
  const { body, removed } = stripFooters(conventions, target.body);
  const violation =
    enforced && target.author !== botCommitter().name
      ? findCommentViolation(conventions, { author: target.author, body })
      : undefined;
  if (violation !== undefined) {
    console.log(
      `${full_name} のコメント ${target.id} が規約に合わない: ${violation.reason} (${violation.action})`,
    );
    if (violation.action === "delete") {
      await deleteComment(request, full_name, target.id);
      return "deleted";
    }
  }
  if (removed.length === 0) {
    return "unchanged";
  }
  const path = {
    issue: `/repos/${full_name}/issues/${target.id}`,
    pull_request: `/repos/${full_name}/pulls/${target.id}`,
    comment: `/repos/${full_name}/issues/comments/${target.id}`,
  }[target.kind];
  expectOk(await request("PATCH", path, { body }), "フッターを取り除く");
  return "stripped";
};
