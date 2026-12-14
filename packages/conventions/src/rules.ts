import { readFileSync } from "node:fs";

import { parse } from "yaml";

export type ForbiddenPattern = {
  pattern: string;
  message: string;
};

export type Signature = {
  required: boolean;
  pattern: string;
  example: string;
};

export type BodyRules = {
  title_like_commit: boolean;
  signature: Signature;
  sections: string[];
  optional_sections: string[];
  task_list_section?: string;

  list_sections?: string[];

  forbid_unknown_sections?: boolean;

  forbid_preamble?: boolean;
};

export type Conventions = {
  commit: {
    types: string[];
    squash_type: string;
    scope: "forbidden" | "optional" | "required";
    scope_from_paths: boolean;
    container_directories: string[];
    root_scope: string;
    require_japanese: boolean;
    single_line: boolean;
    forbid_issue_numbers: boolean;
    forbid_parentheses: boolean;
    allowed_git_subjects: {
      merge: string;
      local_only: string;
    };
    initial_subject: string;
    forbid_patterns: ForbiddenPattern[];
    semantic_lint: {
      enabled: boolean;
      model: string;
    };
  };
  tag: {
    pattern: string;
    example: string;
  };
  common: {
    forbid_co_authored_by: boolean;
    forbid_patterns: ForbiddenPattern[];
  };
  subject: {
    forbid_emoji: boolean;
  };
  issue: BodyRules;
  pull_request: BodyRules & {
    forbid_closing_keywords: boolean;
  };
  footers: { name: string; pattern: string }[];
  deleted_bot_comments: string[];

  deleted_comments?: { name: string; pattern: string }[];

  comments?: CommentRules;
};

export type CommentRules = {
  exclude_repos?: string[];
  agent_authors: string[];
  signature: Signature & { prefix: string; action: CommentAction };
  forbidden: { name: string; pattern: string; flags?: string; action?: CommentAction }[];
};

export type CommentAction = "delete" | "log";

export type CommentViolation = { reason: string; action: CommentAction };

const legacy_commit_keys = {
  merge_type: "squash_type",
  leaf_parents: "container_directories",
  repository_scope: "root_scope",
} as const;

export const normalizeConventions = (value: unknown): Conventions => {
  const commit = (value as { commit?: Record<string, unknown> } | null)?.commit;
  if (typeof commit !== "object" || commit === null) {
    return value as Conventions;
  }
  const normalized: Record<string, unknown> = { ...commit };
  for (const [legacy, current] of Object.entries(legacy_commit_keys)) {
    if (normalized[current] === undefined && normalized[legacy] !== undefined) {
      normalized[current] = normalized[legacy];
    }
    delete normalized[legacy];
  }
  return { ...(value as object), commit: normalized } as Conventions;
};

export const loadConventions = (path: string): Conventions =>
  normalizeConventions(parse(readFileSync(path, "utf8")));

export const findDeletedComment = (conventions: Conventions, body: string): string | undefined =>
  (conventions.deleted_comments ?? []).find((entry) => new RegExp(entry.pattern, "u").test(body))
    ?.name;

export const isCommentExcluded = (conventions: Conventions, full_name: string): boolean => {
  const short = full_name.slice(full_name.indexOf("/") + 1);
  return (conventions.comments?.exclude_repos ?? []).some(
    (entry) => entry === full_name || entry === short,
  );
};

const safeTest = (pattern: string, flags: string, text: string): boolean => {
  try {
    return new RegExp(pattern, flags).test(text);
  } catch {
    return false;
  }
};

export const isAgentComment = (rules: CommentRules, author: string, body: string): boolean =>
  rules.agent_authors.some((pattern) => safeTest(pattern, "u", author)) ||
  body.trimStart().startsWith(rules.signature.prefix);

export const findCommentViolation = (
  conventions: Conventions,
  comment: { author: string; body: string },
): CommentViolation | undefined => {
  const rules = conventions.comments;
  if (rules === undefined || !isAgentComment(rules, comment.author, comment.body)) {
    return undefined;
  }
  const action = rules.signature.action;
  const signature = splitSignature({ ...rules.signature, required: true }, comment.body);
  const [problem] = signature.errors;
  if (problem !== undefined) {
    return { reason: `署名: ${problem}`, action };
  }
  const rest = signature.rest.trim();
  const kind = rules.forbidden.find((entry) => safeTest(entry.pattern, entry.flags ?? "u", rest));
  return kind === undefined
    ? undefined
    : { reason: `禁止するコメント: ${kind.name}`, action: kind.action ?? "delete" };
};

const emoji_pattern = /(?![©®™])\p{Extended_Pictographic}/u;
const co_authored_by_pattern = /co-authored-by:/i;

const closing_keyword_pattern =
  /\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\s*:?\s+([\w.-]+\/[\w.-]+)?#\d+/i;

const stripCode = (text: string): string =>
  text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");

const stripComments = (text: string): string => text.replace(/<!--[\s\S]*?-->/g, "");

const checkForbiddenPatterns = (patterns: ForbiddenPattern[], text: string): string[] =>
  patterns
    .filter((forbidden) => new RegExp(forbidden.pattern, "iu").test(text))
    .map((forbidden) => forbidden.message);

const checkText = (conventions: Conventions, text: string): string[] => [
  ...(conventions.common.forbid_co_authored_by && co_authored_by_pattern.test(text)
    ? ["Co-Authored-By を書かない"]
    : []),
  ...checkForbiddenPatterns(conventions.common.forbid_patterns, text),
];

const scopeOfPath = (conventions: Conventions, path: string): string => {
  const segments = path.split("/");
  if (segments.length === 1) {
    return "";
  }
  const [top, leaf] = segments;

  if (top !== undefined && conventions.commit.container_directories.includes(top)) {
    return segments.length > 2 && leaf !== undefined ? leaf : "";
  }
  return top ?? "";
};

export const allowedScope = (conventions: Conventions, paths: string[]): string => {
  const scopes = new Set(paths.map((path) => scopeOfPath(conventions, path)));
  const [only] = scopes;
  return scopes.size === 1 && only !== undefined && only !== ""
    ? only
    : conventions.commit.root_scope;
};

// fallow-ignore-next-line complexity -- 既存の処理構造を維持するため別対応で分割する
export const checkSubject = (
  conventions: Conventions,
  subject: string,
  is_merge: boolean,
  changed_paths?: string[],
): string[] => {
  const rules = conventions.commit;
  const errors: string[] = [];
  if (conventions.subject.forbid_emoji && emoji_pattern.test(subject)) {
    errors.push("絵文字を使わない");
  }
  const match = subject.match(/^([a-z]+)(\(([^)]*)\))?: (.*)$/);
  if (!match) {
    return [...errors, `「type(scope): 説明」の形にする: ${subject}`];
  }
  const [, type = "", scope_part, scope, description = ""] = match;

  if (is_merge && type !== rules.squash_type) {
    errors.push(`main に入るコミットの type は ${rules.squash_type} にする`);
  }
  if (!is_merge && type === rules.squash_type) {
    errors.push(`${rules.squash_type} は main に入るコミットだけに使う`);
  }
  if (!is_merge && !rules.types.includes(type)) {
    errors.push(`type は ${rules.types.join(" / ")} のどれかにする: ${type}`);
  }
  if (rules.scope === "forbidden" && scope_part !== undefined) {
    errors.push("scope を付けない");
  }
  if (rules.scope === "required" && scope_part === undefined) {
    errors.push("type(scope): 説明 の形にし、scope を付ける");
  }
  if (scope !== undefined && (scope.includes("/") || scope === "")) {
    errors.push("scope は 1 つのディレクトリ名にする。スラッシュで階層を書かない");
  }
  if (rules.scope_from_paths && scope && changed_paths && changed_paths.length > 0) {
    const allowed = allowedScope(conventions, changed_paths);
    if (scope !== allowed) {
      errors.push(`scope は変更したディレクトリに合わせて ${allowed} にする: ${scope}`);
    }
  }
  if (description.trim() === "") {
    errors.push("説明を書く");
  }
  if (
    rules.require_japanese &&
    !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(description)
  ) {
    errors.push("説明は日本語で書く");
  }
  if (rules.forbid_issue_numbers && /#\d+/.test(description)) {
    errors.push("説明に #N を書かない");
  }
  if (rules.forbid_parentheses && /[()（）[\]［］]/.test(description)) {
    errors.push("説明にカッコを書かない");
  }
  return errors;
};

export type CommitContext = {
  is_merge: boolean;

  on_main: boolean;

  is_local: boolean;

  is_root?: boolean;
  changed_paths?: string[];
};

export const isGitGeneratedSubject = (
  conventions: Conventions,
  message: string,
  context: CommitContext,
): boolean => {
  const rules = conventions.commit;
  const subject = message.replace(/\s+$/, "").split("\n")[0] ?? "";
  return (
    (context.is_merge && new RegExp(rules.allowed_git_subjects.merge).test(subject)) ||
    (context.is_local && new RegExp(rules.allowed_git_subjects.local_only).test(subject))
  );
};

export const checkCommitMessage = (
  conventions: Conventions,
  message: string,
  context: CommitContext,
): string[] => {
  const rules = conventions.commit;
  const lines = message.replace(/\s+$/, "").split("\n");
  const subject = lines[0] ?? "";
  if (isGitGeneratedSubject(conventions, message, context)) {
    return context.is_merge ? checkText(conventions, message) : [];
  }
  if (context.is_root === true && message.trim() === rules.initial_subject) {
    return checkText(conventions, message);
  }
  const errors = checkSubject(
    conventions,
    subject,
    context.is_merge || context.on_main,
    context.changed_paths,
  );
  if (rules.single_line && lines.filter((line) => line.trim() !== "").length > 1) {
    errors.push("コミットメッセージは 1 行にし、本文を書かない");
  }
  return [
    ...errors,
    ...checkForbiddenPatterns(rules.forbid_patterns, message),
    ...checkText(conventions, message),
  ];
};

export const stripFooters = (
  conventions: Conventions,
  body: string,
): { body: string; removed: string[] } => {
  let result = body;
  const removed: string[] = [];
  for (const footer of conventions.footers) {
    const stripped = result.replace(new RegExp(footer.pattern, "gu"), "");
    if (stripped !== result) {
      removed.push(footer.name);
      result = stripped;
    }
  }
  if (removed.length === 0) {
    return { body, removed };
  }

  return { body: result.replace(/\n{3,}/g, "\n\n").replace(/\s+$/u, ""), removed };
};

const checkFooters = (conventions: Conventions, body: string): string[] =>
  stripFooters(conventions, body).removed.map((name) => `${name} のフッターを書かない`);

const splitSignature = (rules: Signature, body: string): { errors: string[]; rest: string } => {
  const lines = stripComments(body).replace(/^\s+/, "").split(/\r?\n/);
  if (new RegExp(rules.pattern, "u").test(lines[0] ?? "")) {
    const errors =
      lines.length > 1 && (lines[1] ?? "").trim() !== "" ? ["署名の次の行は空ける"] : [];
    return { errors, rest: lines.slice(1).join("\n") };
  }
  return { errors: rules.required ? [`先頭行に署名を書く。例: ${rules.example}`] : [], rest: body };
};

type SplitBody = {
  sections: Map<string, string>;

  preamble: string;

  other_headings: string[];

  duplicates: string[];
};

// fallow-ignore-next-line complexity -- 既存の処理構造を維持するため別対応で分割する
const splitSections = (body: string): SplitBody => {
  const sections = new Map<string, string>();
  const other_headings: string[] = [];
  const duplicates: string[] = [];
  let preamble = "";
  let current: string | undefined;
  let in_fence = false;
  for (const line of stripComments(body).split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      in_fence = !in_fence;
    }
    const heading = in_fence ? null : line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading?.[1] === "##" && heading[2] !== undefined) {
      current = heading[2];
      if (sections.has(current)) {
        duplicates.push(current);
      }
      sections.set(current, "");
    } else if (heading?.[2] !== undefined) {
      other_headings.push(line.trim());
    } else if (current !== undefined) {
      sections.set(current, `${sections.get(current) ?? ""}${line}\n`);
    } else {
      preamble += `${line}\n`;
    }
  }
  return { sections, preamble, other_headings, duplicates };
};

const topLevelLinesNotMatching = (text: string, line_pattern: RegExp): string[] => {
  const lines: string[] = [];
  let in_fence = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) {
      in_fence = !in_fence;
      continue;
    }
    if (in_fence || line.trim() === "" || /^\s/.test(line)) {
      continue;
    }
    if (!line_pattern.test(line)) {
      lines.push(line);
    }
  }
  return lines;
};

// fallow-ignore-next-line complexity -- 既存の処理構造を維持するため別対応で分割する
const checkSections = (body: string, rules: BodyRules): string[] => {
  const { sections, preamble, other_headings, duplicates } = splitSections(body);
  const errors = rules.sections
    .filter((name) => (sections.get(name) ?? "").trim() === "")
    .map((name) => `「${name}」の欄を書く`);
  const order = [...rules.sections, ...rules.optional_sections];
  const positions = [...sections.keys()]
    .map((name) => order.indexOf(name))
    .filter((position) => position >= 0);
  if (positions.some((position, index) => index > 0 && position < (positions[index - 1] ?? 0))) {
    errors.push(`欄は ${order.join("、")} の順に書く`);
  }
  if (rules.task_list_section !== undefined) {
    const task_list = sections.get(rules.task_list_section) ?? "";
    if (
      !/^\s*- \[[ xX]\] \S/m.test(task_list) ||
      topLevelLinesNotMatching(task_list, /^- \[[ xX]\] \S/).length > 0
    ) {
      errors.push(`「${rules.task_list_section}」は、すべての行を - [ ] のタスクリストで書く`);
    }
  }
  for (const name of rules.list_sections ?? []) {
    if (topLevelLinesNotMatching(sections.get(name) ?? "", /^- \S/).length > 0) {
      errors.push(`「${name}」は、すべての行を - の箇条書きで書く`);
    }
  }
  if (rules.forbid_unknown_sections) {
    const unknown = [...sections.keys()].filter((name) => !order.includes(name));
    if (unknown.length > 0) {
      errors.push(
        `決まっていない欄を書かない: ${unknown.join("、")}。欄は ${order.join("、")} だけにする`,
      );
    }
    if (other_headings.length > 0) {
      errors.push(`見出しは ## だけを使う: ${other_headings.join("、")}`);
    }
    if (duplicates.length > 0) {
      errors.push(`同じ欄を 2 回書かない: ${[...new Set(duplicates)].join("、")}`);
    }
  }
  if (rules.forbid_preamble) {
    const signature = new RegExp(rules.signature.pattern, "u");
    if (preamble.split("\n").some((line) => line.trim() !== "" && !signature.test(line))) {
      errors.push("署名と最初の見出しの間に文を書かない");
    }
  }
  return errors;
};

const checkBody = (
  conventions: Conventions,
  rules: BodyRules,
  title: string,
  body: string,
): string[] => {
  const errors: string[] = [];
  if (rules.title_like_commit) {
    errors.push(...checkSubject(conventions, title, false).map((error) => `タイトル: ${error}`));
  }
  const signature = splitSignature(rules.signature, body);

  return [
    ...errors,
    ...signature.errors,
    ...checkSections(stripFooters(conventions, body).body, rules),
    ...checkText(conventions, body),
    ...checkFooters(conventions, body),
  ];
};

export const checkIssue = (conventions: Conventions, title: string, body: string): string[] =>
  checkBody(conventions, conventions.issue, title, body);

export const checkPullRequest = (
  conventions: Conventions,
  title: string,
  body: string,
): string[] => {
  const rules = conventions.pull_request;
  const errors = checkBody(conventions, rules, title, body);
  if (
    rules.forbid_closing_keywords &&
    closing_keyword_pattern.test(stripCode(stripComments(body)))
  ) {
    errors.push("Closes #N などで Issue を自動で閉じない。Issue はマージ後に手で閉じる");
  }
  return errors;
};

export const checkTag = (conventions: Conventions, name: string): string[] =>
  new RegExp(conventions.tag.pattern, "u").test(name)
    ? []
    : [`tag は v を付けた semver にする。例: ${conventions.tag.example}: ${name}`];

export const semanticLintPrompt = (message: string): string => {
  const subject = message.split("\n")[0] ?? "";
  const description = subject.match(/^[a-z]+(\([^)]*\))?: (.+)$/)?.[2] ?? subject;
  return [
    "You are a strict commit message linter. Respond with ONLY 'PASS' or 'FAIL: reason in Japanese'.",
    "",
    "You receive only the description part of a commit subject. The type and scope were already checked by other rules, so do not judge them, and do not mention them in your reason.",
    "",
    "Rules:",
    "- The description MUST convey the essence of the change concisely (aim for roughly 30 Japanese characters or fewer; summarized noun phrases joined with '・' are encouraged)",
    "- Do NOT fail a concise summary just because it omits implementation details, reasons, or individual items",
    "- FAIL if the description is meaningless, nonsensical, placeholder-like, or does not describe an actual change",
    "- FAIL if the description exhaustively lists many individual changes or includes means/reasons (e.g. '〜して', '〜するため') making it overly long instead of summarizing; instruct the author to summarize concisely",
    "- FAIL examples: 'a', 'test', 'update', 'changes', 'main の変更を取り込む', '会話のモデルを Auto に固定し、モデルを選べるスレッドと秘密のスレッドと Abliterated Large V2 を足す'",
    "- PASS examples: 'チームの親を宣言の順に作る', '命名規則を追加する', '会話のモデルの固定・スレッド機能と新規モデルの追加'",
    "",
    `Description: ${description}`,
  ].join("\n");
};
