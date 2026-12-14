import { describe, expect, it } from "vite-plus/test";

import {
  allowedScope,
  checkCommitMessage,
  isGitGeneratedSubject,
  semanticLintPrompt,
  checkIssue,
  checkPullRequest,
  checkTag,
  findCommentViolation,
  isCommentExcluded,
  loadConventions,
  normalizeConventions,
  stripFooters,
} from "./rules.ts";

const conventions = loadConventions(
  new URL("../fixtures/conventions.yml", import.meta.url).pathname,
);

const commit = (
  message: string,
  changed_paths?: string[],
  is_merge = false,
  is_local = false,
  on_main = false,
): string[] =>
  checkCommitMessage(conventions, message, {
    is_merge,
    on_main,
    is_local,
    ...(changed_paths === undefined ? {} : { changed_paths }),
  });

describe("コミットメッセージ", () => {
  it("main の最初のコミットは、決めた件名だけを通す", () => {
    const root = (message: string): string[] =>
      checkCommitMessage(conventions, message, {
        is_merge: false,
        on_main: true,
        is_local: false,
        is_root: true,
        changed_paths: ["README.md"],
      });
    expect(root("chore(repo): リポジトリを初期化")).toEqual([]);
    expect(root("Initial commit").length).toBeGreaterThan(0);
    expect(
      commit("chore(repo): リポジトリを初期化", ["README.md"], false, false, true).length,
    ).toBeGreaterThan(0);
  });

  it("git が付けたマージと fixup の件名を見分ける", () => {
    const local = { is_merge: false, on_main: false, is_local: true };
    expect(
      isGitGeneratedSubject(
        conventions,
        "Merge remote-tracking branch 'origin/main' into feat/1-x",
        { ...local, is_merge: true },
      ),
    ).toBe(true);
    expect(isGitGeneratedSubject(conventions, "fixup! docs(docs): 命名規則を追加する", local)).toBe(
      true,
    );
    expect(isGitGeneratedSubject(conventions, "docs(docs): 命名規則を追加する", local)).toBe(false);

    expect(isGitGeneratedSubject(conventions, "Merge branch 'x'", local)).toBe(false);
  });

  it("type(scope): 日本語の説明 を通す", () => {
    expect(commit("docs(docs): 命名規則を追加する")).toEqual([]);
  });

  it("scope がないものを止める", () => {
    expect(commit("docs: 命名規則を追加する").length).toBeGreaterThan(0);
  });

  it("決めた type 以外を止める", () => {
    expect(commit("update(docs): 命名規則を追加する").length).toBeGreaterThan(0);
  });

  it("英語だけの説明を止める", () => {
    expect(commit("docs(docs): add naming rules").length).toBeGreaterThan(0);
  });

  it("説明のカッコを止める", () => {
    expect(commit("docs(docs): 命名規則（案）を追加する").length).toBeGreaterThan(0);
  });

  it("説明の #N を止める", () => {
    expect(commit("docs(docs): #2 の命名規則を追加する").length).toBeGreaterThan(0);
  });

  it("フェーズを止める", () => {
    expect(commit("docs(docs): フェーズ 1 の命名規則を追加する").length).toBeGreaterThan(0);
  });

  it("single_line のリポジトリでは 2 行以上を止める", () => {
    const single_line = { ...conventions, commit: { ...conventions.commit, single_line: true } };
    const errors = checkCommitMessage(single_line, "docs(docs): 命名規則を追加する\n\n本文", {
      is_merge: false,
      on_main: false,
      is_local: false,
    });
    expect(errors).toEqual(["コミットメッセージは 1 行にし、本文を書かない"]);
  });

  it("Co-Authored-By を止める", () => {
    expect(
      commit("docs(docs): 命名規則を追加する\n\nCo-Authored-By: someone <a@example.com>").length,
    ).toBeGreaterThan(0);
  });

  it("件名の絵文字を止める", () => {
    expect(commit("docs(docs): 命名規則を追加する 🎉").length).toBeGreaterThan(0);
  });

  it("マージコミットは merge の type だけを通す", () => {
    expect(commit("merge(repo): 基本方針を追加する", undefined, true)).toEqual([]);
    expect(
      commit("merge(repo): 会話のモデルの固定・スレッド機能と新規モデルの追加", undefined, true),
    ).toEqual([]);
    expect(commit("docs(repo): 基本方針を追加する", undefined, true).length).toBeGreaterThan(0);
    expect(commit("merge(repo): 基本方針を追加する").length).toBeGreaterThan(0);
  });

  it("main の親が 1 つのコミットは merge の type だけを通す", () => {
    expect(
      commit("merge(docs): 命名規則を追加する", ["docs/naming.md"], false, false, true),
    ).toEqual([]);
    expect(
      commit("docs(docs): 命名規則を追加する", ["docs/naming.md"], false, false, true).length,
    ).toBeGreaterThan(0);
  });

  it("main のコミットの scope も変更したディレクトリと合わせる", () => {
    expect(
      commit("merge(repo): 命名規則を追加する", ["docs/naming.md"], false, false, true).length,
    ).toBeGreaterThan(0);
  });

  it("ベースブランチを取り込んだマージコミットを通す", () => {
    expect(
      commit(
        "Merge remote-tracking branch 'origin/main' into feat/6-github-stack",
        undefined,
        true,
      ),
    ).toEqual([]);
  });

  it("fixup は手元でだけ通す", () => {
    expect(commit("fixup! docs(docs): 命名規則を追加する", undefined, false, true)).toEqual([]);
    expect(commit("fixup! docs(docs): 命名規則を追加する").length).toBeGreaterThan(0);
  });
});

describe("scope と変更したファイル", () => {
  it("トップレベルのディレクトリを scope にする", () => {
    expect(allowedScope(conventions, ["docs/naming.md", "docs/setup.md"])).toBe("docs");
  });

  it("隠しディレクトリはドットを含める", () => {
    expect(allowedScope(conventions, [".github/workflows/ci.yml"])).toBe(".github");
  });

  it("apps と stacks と packages の下は、その下のディレクトリ名にする", () => {
    expect(allowedScope(conventions, ["stacks/github/src/teams.ts"])).toBe("github");
    expect(allowedScope(conventions, ["packages/conventions/src/rules.ts"])).toBe("conventions");
    expect(allowedScope(conventions, ["apps/organizer-bot/src/index.ts"])).toBe("organizer-bot");
  });

  it("複数のディレクトリやリポジトリ直下は repo にする", () => {
    expect(allowedScope(conventions, ["docs/naming.md", "README.md"])).toBe("repo");
    expect(allowedScope(conventions, ["README.md"])).toBe("repo");
    expect(
      allowedScope(conventions, ["stacks/github/src/a.ts", "packages/conventions/src/b.ts"]),
    ).toBe("repo");
  });

  it("移行のあいだは、旧い名前のキーも読む", () => {
    const { container_directories, root_scope, squash_type, ...rest } = conventions.commit;
    const legacy = normalizeConventions({
      ...conventions,
      commit: {
        ...rest,
        leaf_parents: container_directories,
        repository_scope: root_scope,
        merge_type: squash_type,
      },
    });
    expect(legacy.commit).toEqual(conventions.commit);
    expect(allowedScope(legacy, ["stacks/github/src/teams.ts"])).toBe("github");
  });

  it("新しい名前のキーがあれば、旧い名前のキーより優先する", () => {
    const both = normalizeConventions({
      ...conventions,
      commit: { ...conventions.commit, repository_scope: "all" },
    });
    expect(both.commit.root_scope).toBe("repo");
  });

  it("変更したファイルと合わない scope を止める", () => {
    expect(commit("docs(repo): 命名規則を追加する", ["docs/naming.md"]).length).toBeGreaterThan(0);
    expect(commit("docs(docs): 命名規則を追加する", ["docs/naming.md"])).toEqual([]);
  });
});

const issue_body = [
  "✳︎ Anthropic Claude Opus 5.5",
  "",
  "## 背景",
  "",
  "- 理由を書く。",
  "",
  "## 作業範囲",
  "",
  "- やること",
  "",
  "## 受け入れ条件",
  "",
  "- [ ] 条件",
  "",
  "## 備考",
  "",
  "- 補足",
].join("\n");

describe("Issue", () => {
  it("テンプレートどおりの本文を通す", () => {
    expect(checkIssue(conventions, "docs(docs): 命名規則を追加する", issue_body)).toEqual([]);
  });

  it("bot が書く、-bot で終わる名前だけの署名を通す", () => {
    expect(
      checkIssue(
        conventions,
        "docs(docs): 命名規則を追加する",
        issue_body.replace("✳︎ Anthropic Claude Opus 5.5", "✳︎ philtz-organizer-bot"),
      ),
    ).toEqual([]);
    expect(
      checkIssue(
        conventions,
        "docs(docs): 命名規則を追加する",
        issue_body.replace("✳︎ Anthropic Claude Opus 5.5", "✳︎ claude"),
      ).length,
    ).toBeGreaterThan(0);
  });

  it("署名がないものを止める", () => {
    expect(
      checkIssue(
        conventions,
        "docs(docs): 命名規則を追加する",
        issue_body.split("\n").slice(2).join("\n"),
      ).length,
    ).toBeGreaterThan(0);
  });

  it("必須の欄が空のものを止める", () => {
    expect(
      checkIssue(
        conventions,
        "docs(docs): 命名規則を追加する",
        issue_body.replace("- 理由を書く。", ""),
      ).length,
    ).toBeGreaterThan(0);
  });

  it("受け入れ条件がタスクリストでないものを止める", () => {
    expect(
      checkIssue(
        conventions,
        "docs(docs): 命名規則を追加する",
        issue_body.replace("- [ ] 条件", "- 条件"),
      ).length,
    ).toBeGreaterThan(0);
  });

  it("欄の順番が違うものを止める", () => {
    const swapped = issue_body
      .replace("## 背景", "## 仮")
      .replace("## 作業範囲", "## 背景")
      .replace("## 仮", "## 作業範囲");
    expect(
      checkIssue(conventions, "docs(docs): 命名規則を追加する", swapped).length,
    ).toBeGreaterThan(0);
  });

  it("背景の最初の行が箇条書きでないものを止める", () => {
    const errors = checkIssue(
      conventions,
      "docs(docs): 命名規則を追加する",
      issue_body.replace("- 理由を書く。", "理由を書く。"),
    );
    expect(errors).toContain("「背景」は、すべての行を - の箇条書きで書く");
  });

  it("背景の 2 行目以降に地の文があるものを止める", () => {
    const errors = checkIssue(
      conventions,
      "docs(docs): 命名規則を追加する",
      issue_body.replace("- 理由を書く。", "- 理由を書く。\n\n補足の文。"),
    );
    expect(errors).toContain("「背景」は、すべての行を - の箇条書きで書く");
  });

  it("作業範囲も箇条書きでないものを止める", () => {
    const errors = checkIssue(
      conventions,
      "docs(docs): 命名規則を追加する",
      issue_body.replace("- やること", "やること"),
    );
    expect(errors).toContain("「作業範囲」は、すべての行を - の箇条書きで書く");
  });

  it("字下げした子の項目、続きの行、コードブロックは通す", () => {
    const body = issue_body.replace(
      "- やること",
      "- やること\n  - 子の項目\n  続きの行\n\n```sh\npnpm run skills\n```",
    );
    expect(checkIssue(conventions, "docs(docs): 命名規則を追加する", body)).toEqual([]);
  });

  it("受け入れ条件にタスクリストでない行があるものを止める", () => {
    const errors = checkIssue(
      conventions,
      "docs(docs): 命名規則を追加する",
      issue_body.replace("- [ ] 条件", "- [ ] 条件\n- 補足"),
    );
    expect(errors).toContain("「受け入れ条件」は、すべての行を - [ ] のタスクリストで書く");
  });

  it("決まっていない欄と、## のほかの見出しと、同じ欄の 2 回目を止める", () => {
    const errors = checkIssue(
      conventions,
      "docs(docs): 命名規則を追加する",
      `${issue_body}\n\n## 概要\n\n- 何か\n\n### 小見出し\n\n## 備考\n\n- また`,
    );
    expect(errors.some((error) => error.startsWith("決まっていない欄を書かない: 概要"))).toBe(true);
    expect(errors.some((error) => error.startsWith("見出しは ## だけを使う"))).toBe(true);
    expect(errors).toContain("同じ欄を 2 回書かない: 備考");
  });

  it("コードブロックの中の # は見出しとして扱わない", () => {
    const body = issue_body.replace(
      "- やること",
      "- やること\n\n```sh\n# コメント\n## コメント\n```",
    );
    expect(checkIssue(conventions, "docs(docs): 命名規則を追加する", body)).toEqual([]);
  });

  it("署名と最初の見出しの間の文を止める", () => {
    const errors = checkIssue(
      conventions,
      "docs(docs): 命名規則を追加する",
      issue_body.replace(
        "✳︎ Anthropic Claude Opus 5.5\n",
        "✳︎ Anthropic Claude Opus 5.5\n\n前置きの文。\n",
      ),
    );
    expect(errors).toContain("署名と最初の見出しの間に文を書かない");
  });

  it("タイトルの形を止める", () => {
    expect(checkIssue(conventions, "命名規則を追加する", issue_body).length).toBeGreaterThan(0);
  });
});

const pull_request_body = [
  "✳︎ Anthropic Claude Opus 5.5",
  "",
  "## 背景",
  "",
  "- 理由を書く。",
  "",
  "## 作業範囲",
  "",
  "- やったこと",
  "",
  "## 関連 Issue",
  "",
  "- #2",
].join("\n");

describe("PR", () => {
  it("テンプレートどおりの本文を通す", () => {
    expect(
      checkPullRequest(conventions, "docs(docs): 命名規則を追加する", pull_request_body),
    ).toEqual([]);
  });

  it("関連 Issue の欄はなくてもよい", () => {
    expect(
      checkPullRequest(
        conventions,
        "docs(docs): 命名規則を追加する",
        pull_request_body.replace("\n\n## 関連 Issue\n\n- #2", ""),
      ),
    ).toEqual([]);
  });

  it("受け入れ条件や影響範囲・残リスクの欄を止める", () => {
    const errors = checkPullRequest(
      conventions,
      "docs(docs): 命名規則を追加する",
      pull_request_body.replace(
        "## 関連 Issue",
        "## 受け入れ条件\n\n- [ ] 条件\n\n## 影響範囲・残リスク\n\n- なし\n\n## 関連 Issue",
      ),
    );
    expect(
      errors.some((error) =>
        error.startsWith("決まっていない欄を書かない: 受け入れ条件、影響範囲・残リスク"),
      ),
    ).toBe(true);
  });

  it("タスクリストの欄を決めれば、タスクリストを求める", () => {
    const rules = {
      ...conventions,
      pull_request: { ...conventions.pull_request, task_list_section: "作業範囲" },
    };
    const errors = checkPullRequest(rules, "docs(docs): 命名規則を追加する", pull_request_body);
    expect(errors).toContain("「作業範囲」は、すべての行を - [ ] のタスクリストで書く");
  });

  it("最後の欄のあとのフッターは、欄の地の文として数えない", () => {
    const errors = checkPullRequest(
      conventions,
      "docs(docs): 命名規則を追加する",
      pull_request_body + "\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)",
    );
    expect(errors).toEqual(["Claude Code のフッターを書かない"]);
  });

  it("作業範囲に地の文があるものを止める", () => {
    const errors = checkPullRequest(
      conventions,
      "docs(docs): 命名規則を追加する",
      pull_request_body.replace("- やったこと", "やったこと。"),
    );
    expect(errors).toContain("「作業範囲」は、すべての行を - の箇条書きで書く");
  });

  it("Issue を自動で閉じるキーワードを止める", () => {
    expect(
      checkPullRequest(
        conventions,
        "docs(docs): 命名規則を追加する",
        pull_request_body.replace("- 理由を書く。", "- Closes #2"),
      ).length,
    ).toBeGreaterThan(0);
  });
});

describe("tag", () => {
  it("v を付けた semver を通す", () => {
    expect(checkTag(conventions, "v1.2.3")).toEqual([]);
    expect(checkTag(conventions, "v1.2.3-rc.1")).toEqual([]);
  });

  it("それ以外を止める", () => {
    expect(checkTag(conventions, "1.2.3").length).toBeGreaterThan(0);
    expect(checkTag(conventions, "release-1").length).toBeGreaterThan(0);
  });
});

describe("フッター", () => {
  const body = "✳︎ Anthropic Claude Opus 5.5\n\n## 背景\n\n理由を書く。";

  it("Claude Code の CLI のフッターを取り除く", () => {
    const result = stripFooters(
      conventions,
      `${body}\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n`,
    );
    expect(result.body).toBe(body);
    expect(result.removed).toEqual(["Claude Code"]);
  });

  it("Claude Code の Web のフッターを区切りの線ごと取り除く", () => {
    const result = stripFooters(
      conventions,
      `${body}\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_`,
    );
    expect(result.body).toBe(body);
  });

  it("Claude Code のセッションの URL の行を取り除く", () => {
    const result = stripFooters(conventions, `${body}\n\nhttps://claude.ai/code/session_01ABCdef`);
    expect(result.body).toBe(body);
  });

  it("Cursor の印と画像リンクを取り除く", () => {
    const cursor = [
      "<!-- CURSOR_AGENT_PR_BODY_END -->",
      "",
      '<div><a href="https://cursor.com/agents/bc-1"><picture><img alt="Open in Web" src="https://cursor.com/assets/images/open-in-web-dark.png"></picture></a>&nbsp;<a href="https://cursor.com/background-agent?bcId=bc-1"><picture><img alt="Open in Cursor" src="x"></picture></a>&nbsp;</div>',
      "",
    ].join("\n");
    const result = stripFooters(conventions, `${body}\n${cursor}`);
    expect(result.body).toBe(body);
    expect(result.removed).toEqual(["Cursor"]);
  });

  it("Blacksmith のフッターの行を取り除く", () => {
    const result = stripFooters(
      conventions,
      `${body}\n\n<sub>Powered by [Blacksmith](https://blacksmith.sh)</sub>`,
    );
    expect(result.body).toBe(body);
  });

  it("フッターの形を説明する行は残す", () => {
    const text = [
      body,
      "",
      "- Cursor の `<!-- CURSOR_AGENT_PR_BODY_END -->` を消す",
      "- Blacksmith の「Powered by Blacksmith」の行を消す",
      "- セッションの URL は https://claude.ai/code/session_1 のような形",
      "- Claude Code の CLI の `🤖 Generated with [Claude Code](https://claude.com/claude-code)`",
    ].join("\n");
    const result = stripFooters(conventions, text);
    expect(result.removed).toEqual([]);
    expect(result.body).toBe(text);
  });

  it("Blacksmith の codesmith の塊を取り除く", () => {
    const codesmith = [
      "<!-- codesmith:footer -->",
      "---",
      '<a href="https://app.blacksmith.sh/x/pr/1"><img alt="View with [code]smith" src="x"></a>',
      "<!-- /codesmith:footer -->",
    ].join("\n");
    const result = stripFooters(conventions, `${body}\n\n${codesmith}`);
    expect(result.body).toBe(body);
    expect(result.removed).toEqual(["Blacksmith の codesmith"]);
  });

  it("Dependabot の commands and options を、線と自動マージの印ごと取り除く", () => {
    const text = "Bumps x from 1 to 2.\n\nDependabot will resolve any conflicts with this PR.";
    const footer = [
      "[//]: # (dependabot-automerge-start)",
      "[//]: # (dependabot-automerge-end)",
      "",
      "---",
      "",
      "<details>",
      "<summary>Dependabot commands and options</summary>",
      "<br />",
      "",
      "- `@dependabot rebase` will rebase this PR",
      "</details>",
    ].join("\n");
    const result = stripFooters(conventions, `${text}\n\n${footer}`);
    expect(result.body).toBe(text);
    expect(result.removed).toEqual(["Dependabot"]);
  });

  it("エージェントの Co-Authored-By の行だけを取り除く", () => {
    const result = stripFooters(
      conventions,
      `${body}\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`,
    );
    expect(result.body).toBe(body);
    expect(result.removed).toEqual(["エージェントの Co-Authored-By"]);
    const human = `${body}\n\nCo-authored-by: Alice <alice@example.com>\n\n規約で Co-Authored-By を禁じている`;
    expect(stripFooters(conventions, human).body).toBe(human);
  });

  it("本文の中でツールに触れた文は残す", () => {
    const text = `${body}\n\nClaude Code で生成したコードを Blacksmith のランナーで試した。\`claude.ai/code\` は使わない。`;
    const result = stripFooters(conventions, text);
    expect(result.body).toBe(text);
    expect(result.removed).toEqual([]);
  });

  it("フッターのある Issue は違反にする", () => {
    const errors = checkIssue(
      conventions,
      "docs(docs): 命名規則を追加する",
      `${issue_body}\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)`,
    );
    expect(errors).toContain("Claude Code のフッターを書かない");
  });

  it("コミットメッセージのセッションの URL は止める", () => {
    expect(
      commit("docs(docs): 命名規則を追加する\n\nClaude-Session: https://claude.ai/code/session_1")
        .length,
    ).toBeGreaterThan(0);
  });
});

describe("説明の判定の指示", () => {
  it("件名の説明の部分だけを渡し、type と scope を渡さない", () => {
    const prompt = semanticLintPrompt(
      "feat(github): Environment を消す準備として protect を外せるようにする",
    );
    expect(prompt).toContain(
      "Description: Environment を消す準備として protect を外せるようにする",
    );
    expect(prompt).not.toContain("feat(github)");
  });

  it("type と scope を判定しないよう指示する", () => {
    expect(semanticLintPrompt("docs(docs): 命名規則を追加する")).toContain("do not judge them");
  });

  it("形の合わない件名は、そのまま渡す", () => {
    expect(semanticLintPrompt("update")).toContain("Description: update");
  });

  it("要約した件名を許容し、列挙した長い件名には要約を促す例を含む", () => {
    const prompt = semanticLintPrompt(
      "merge(repo): 会話のモデルの固定・スレッド機能と新規モデルの追加",
    );
    expect(prompt).toContain("Description: 会話のモデルの固定・スレッド機能と新規モデルの追加");
    expect(prompt).toContain("PASS examples:");
    expect(prompt).toContain("'会話のモデルの固定・スレッド機能と新規モデルの追加'");
    expect(prompt).toContain("FAIL examples:");
    expect(prompt).toContain(
      "'会話のモデルを Auto に固定し、モデルを選べるスレッドと秘密のスレッドと Abliterated Large V2 を足す'",
    );
  });
});

describe("コメントの規則", () => {
  const sig = "✳︎ Anthropic Claude Sonnet 5.5";
  const violation = (author: string, body: string) =>
    findCommentViolation(conventions, { author, body });

  it("人のコメントは、署名がなくても検査しない", () => {
    expect(violation("alice", "対応完了しました")).toBeUndefined();
    expect(violation("alice", "重複です")).toBeUndefined();
  });

  it("agent_authors の書き手は、署名がないと違反にする", () => {
    expect(violation("claude[bot]", "原因は設定の誤りでした")?.action).toBe("delete");
    expect(violation("claude[bot]", "原因は設定の誤りでした")?.reason).toContain("署名");
  });

  it("agent_authors の書き手でも、署名があり中身があれば通す", () => {
    expect(violation("claude[bot]", `${sig}\n\n原因は設定の誤りでした`)).toBeUndefined();
  });

  it("署名を名乗る人のコメントは、署名の形と次の空行を検査する", () => {
    expect(violation("alice", `${sig}\n\n原因は設定の誤りでした`)).toBeUndefined();
    expect(violation("alice", `✳︎\n\n原因は設定の誤りでした`)?.reason).toContain("署名");
    expect(violation("alice", `${sig}\n原因は設定の誤りでした`)?.reason).toContain("空け");
  });

  it("署名を名乗る人の完了報告や重複の報告を違反にする", () => {
    for (const text of [
      "対応完了しました",
      "実装が完了しました。",
      "実装しました",
      "Done",
      "All done!",
      "PR #12 を作成しました。",
      "重複です",
      "Duplicate of #12",
      "#12 と重複しています",
    ]) {
      expect(violation("alice", `${sig}\n\n${text}`)?.reason, text).toContain("禁止するコメント");
    }
  });

  it("理由や結果を続けたコメントは、禁止の種類に当てない", () => {
    for (const text of [
      "修正しました。原因は null の参照で、境界の値を足して直しました。",
      "対応しました\n\n- 設定の既定値を変えた\n- テストを足した",
      "Done once the migration finishes, because the lock is held.",
      "重複の判定は、タイトルの一致で行う",
    ]) {
      expect(violation("alice", `${sig}\n\n${text}`), text).toBeUndefined();
    }
  });

  it("規則がない規約と、壊れた正規表現は何も起こさない", () => {
    const { comments: _removed, ...without } = conventions;
    expect(findCommentViolation(without, { author: "claude[bot]", body: "x" })).toBeUndefined();
    const broken = {
      ...conventions,
      comments: {
        ...conventions.comments!,
        agent_authors: ["("],
        forbidden: [{ name: "壊れた", pattern: "(" }],
      },
    };
    expect(findCommentViolation(broken, { author: "claude[bot]", body: "x" })).toBeUndefined();
    expect(findCommentViolation(broken, { author: "a", body: `${sig}\n\nx` })).toBeUndefined();
  });

  it("exclude_repos は、リポジトリの名前でも owner/名前 でも当てる", () => {
    expect(isCommentExcluded(conventions, "philtzjp/varflux")).toBe(true);
    expect(isCommentExcluded(conventions, "philtzjp/uu")).toBe(true);
    expect(isCommentExcluded(conventions, "philtzjp/g")).toBe(false);
    expect(isCommentExcluded(conventions, "philtzjp/uuid")).toBe(false);
    const qualified = {
      ...conventions,
      comments: { ...conventions.comments!, exclude_repos: ["philtzjp/g"] },
    };
    expect(isCommentExcluded(qualified, "philtzjp/g")).toBe(true);
    expect(isCommentExcluded(qualified, "other/g")).toBe(false);
    const { comments: _removed, ...without } = conventions;
    expect(isCommentExcluded(without, "philtzjp/varflux")).toBe(false);
  });

  it("規則ごとの action を返す", () => {
    const logged = {
      ...conventions,
      comments: {
        ...conventions.comments!,
        signature: { ...conventions.comments!.signature, action: "log" as const },
      },
    };
    expect(findCommentViolation(logged, { author: "claude[bot]", body: "x" })?.action).toBe("log");
  });
});
