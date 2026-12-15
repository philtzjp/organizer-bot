import { readAll } from "./github.ts";
import type { GitHubRequest } from "./github.ts";

export const queue_label = "merge";

export type RepositoryTarget = {
  owner: string;
  repository: string;
};

export type QueuedPullRequest = {
  number: number;
  head_sha: string;
  base_ref: string;
  draft: boolean;
};

type OpenPullRequest = {
  number: number;
  draft?: boolean;
  head: { sha: string };
  base: { ref: string };
  labels?: { name: string }[];
};

export type UpdateBranchResult = { status: "updated" } | { status: "failed"; message: string };

export const listQueuedPullRequests = async (
  request: GitHubRequest,
  target: RepositoryTarget,
): Promise<QueuedPullRequest[]> => {
  const full_name = `${target.owner}/${target.repository}`;
  const pulls = await readAll<OpenPullRequest>(
    request,
    `/repos/${full_name}/pulls?state=open&sort=created&direction=asc`,
    (body) => body as OpenPullRequest[],
  );
  return pulls
    .filter((pull) => (pull.labels ?? []).some((label) => label.name === queue_label))
    .map((pull) => ({
      number: pull.number,
      head_sha: pull.head.sha,
      base_ref: pull.base.ref,
      draft: pull.draft === true,
    }))
    .toSorted((left, right) => left.number - right.number);
};

export const updatePullRequestBranch = async (
  request: GitHubRequest,
  target: RepositoryTarget & { number: number },
  expected_head_sha: string,
): Promise<UpdateBranchResult> => {
  const full_name = `${target.owner}/${target.repository}`;
  const response = await request(
    "PUT",
    `/repos/${full_name}/pulls/${target.number}/update-branch`,
    {
      expected_head_sha,
    },
  );
  if (response.status === 200 || response.status === 202) {
    return { status: "updated" };
  }
  const body = response.body as { message?: string } | undefined;
  return {
    status: "failed",
    message: body?.message ?? `${response.status} ${JSON.stringify(response.body)}`,
  };
};
