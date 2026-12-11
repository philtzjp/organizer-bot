import { allowedScope } from "@philtz/conventions/rules"
import { parse } from "yaml"
import { findViolations } from "./check.ts"
import { readConventions } from "./conventions.ts"
import { botCommitter, botSignature, expectOk, readAll, type GitHubRequest } from "./github.ts"
import { config } from "./config.ts"

// PR をマージさせる合図のラベル
export const merge_label = "merge"

export type PullRequestTarget = {
    owner: string
    repository: string
    number: number
}

export type MergeRequest = PullRequestTarget & {
    // merge ラベルを付けた人。check_suite などから特定できないときは undefined にし、owner 扱いしない
    labeled_by?: string | undefined
}

// requested は、GitHub にマージを頼んだこと。merged ならマージ済み、pending なら GitHub が後でマージする。
// waiting は、検査の完了待ちだけが理由のとき。ラベルを外さずコメントもせずに待つ
export type MergeResult =
    | { status: "merged", sha: string }
    | { status: "pending", uuid: string }
    | { status: "waiting", reasons: string[] }
    | { status: "refused", reasons: string[] }

// 頼んだマージの結果。pending のままなら、PR がマージされたイベントで片付ける
export type AsyncMergeStatus =
    | { status: "merged", sha: string }
    | { status: "failed", message: string }
    | { status: "pending" }

type PullRequest = {
    state: string
    draft: boolean
    title: string
    body: string | null
    user: { login: string }
    head: { ref: string, sha: string, repo: { full_name: string } | null }
    base: { ref: string, repo: { full_name: string, default_branch: string } }
}

type CheckRun = { id?: number, name: string, status: string, conclusion: string | null, app: { id: number } | null }
type CommitStatus = { context: string, state: string }
type BranchRule = {
    type: string
    parameters?: {
        required_status_checks?: { context: string, integration_id?: number }[]
        required_approving_review_count?: number
        dismiss_stale_reviews_on_push?: boolean
    }
}
type Review = { user: { login: string } | null, state: string, commit_id: string }

const passing_conclusions = new Set(["success", "neutral", "skipped"])

const readBranchRules = async (request: GitHubRequest, full_name: string, branch: string): Promise<BranchRule[]> =>
    expectOk(await request("GET", `/repos/${full_name}/rules/branches/${encodeURIComponent(branch)}`), "ruleset を読む") as BranchRule[]

// ruleset と branch protection の両方から、必須の検査の名前を集める
const readRequiredChecks = async (request: GitHubRequest, full_name: string, branch: string, rules: BranchRule[]): Promise<{ context: string, integration_id?: number }[]> => {
    const from_rulesets = rules
        .filter((rule) => rule.type === "required_status_checks")
        .flatMap((rule) => rule.parameters?.required_status_checks ?? [])
    const protection = await request("GET", `/repos/${full_name}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`)
    const from_protection = protection.status === 200
        ? ((protection.body as { checks?: { context: string, app_id: number | null }[] }).checks ?? [])
            .map((check) => ({ context: check.context, ...(check.app_id === null ? {} : { integration_id: check.app_id }) }))
        : []
    return [...from_rulesets, ...from_protection]
}

type WorkflowRun = { id: number, name: string, status: string, conclusion: string | null }
type CheckOutcome = { refused: string[], waiting: string[] }
type ContentsEntry = { name: string, path: string, type: string }

const active_pr_types = new Set(["opened", "synchronize", "reopened", "labeled"])

const asStringList = (value: unknown): string[] | undefined => {
    if (typeof value === "string") {
        return [value]
    }
    if (Array.isArray(value)) {
        return value.filter((item): item is string => typeof item === "string")
    }
    return undefined
}

const globToRegExp = (pattern: string): RegExp => {
    let source = "^"
    for (let index = 0; index < pattern.length;) {
        if (pattern.startsWith("**/", index)) {
            source += "(?:.*/)?"
            index += 3
        } else if (pattern.startsWith("**", index)) {
            source += ".*"
            index += 2
        } else if (pattern[index] === "*") {
            source += "[^/]*"
            index += 1
        } else if (pattern[index] === "?") {
            source += "[^/]"
            index += 1
        } else {
            source += pattern[index]!.replace(/[.+^${}()|[\]\\]/g, "\\$&")
            index += 1
        }
    }
    return new RegExp(`${source}$`)
}

const matchesPatterns = (patterns: string[], value: string): boolean => {
    let matched = false
    for (const pattern of patterns) {
        if (pattern.startsWith("!")) {
            if (globToRegExp(pattern.slice(1)).test(value)) {
                matched = false
            }
        } else if (globToRegExp(pattern).test(value)) {
            matched = true
        }
    }
    return matched
}

// PR に対して実行される予定の workflow かどうかを YAML の on 定義から判定する
const workflowTriggersOnPullRequest = async (
    raw: string,
    base_ref: string,
    readChangedPaths: () => Promise<string[]>,
): Promise<{ triggers: boolean, name?: string | undefined }> => {
    let parsed: unknown
    try {
        parsed = parse(raw)
    } catch {
        return { triggers: false }
    }
    if (parsed === null || typeof parsed !== "object") {
        return { triggers: false }
    }
    const document = parsed as { name?: unknown, on?: unknown }
    const name = typeof document.name === "string" && document.name.trim() !== "" ? document.name.trim() : undefined
    const on = document.on
    if (typeof on === "string") {
        return { triggers: on === "pull_request" || on === "pull_request_target", name }
    }
    if (Array.isArray(on)) {
        return { triggers: on.includes("pull_request") || on.includes("pull_request_target"), name }
    }
    if (on === null || typeof on !== "object") {
        return { triggers: false }
    }
    const triggers = on as Record<string, unknown>
    for (const key of ["pull_request", "pull_request_target"]) {
        if (!(key in triggers)) {
            continue
        }
        const setting = triggers[key]
        if (setting === null || setting === undefined) {
            return { triggers: true, name }
        }
        if (typeof setting !== "object") {
            continue
        }
        const record = setting as Record<string, unknown>
        const types = asStringList(record.types)
        if (types !== undefined && !types.some((type) => active_pr_types.has(type))) {
            continue
        }
        const branches = asStringList(record.branches)
        if (branches !== undefined && branches.length > 0 && !matchesPatterns(branches, base_ref)) {
            continue
        }
        const branches_ignore = asStringList(record["branches-ignore"])
        if (branches_ignore !== undefined && branches_ignore.length > 0 && matchesPatterns(branches_ignore, base_ref)) {
            continue
        }
        const paths = asStringList(record.paths)
        const paths_ignore = asStringList(record["paths-ignore"])
        if ((paths !== undefined && paths.length > 0) || (paths_ignore !== undefined && paths_ignore.length > 0)) {
            const changed = await readChangedPaths()
            if (paths !== undefined && paths.length > 0 && !changed.some((path) => matchesPatterns(paths, path))) {
                continue
            }
            if (paths_ignore !== undefined && paths_ignore.length > 0 && !changed.some((path) => !matchesPatterns(paths_ignore, path))) {
                continue
            }
        }
        return { triggers: true, name }
    }
    return { triggers: false }
}

// 必須の検査が未設定かつ check_runs / workflow_runs がまだ 0 件のときに、PR で動く予定の workflow がないかを調べる
const findExpectedWorkflows = async (
    request: GitHubRequest,
    full_name: string,
    base_ref: string,
    sha: string,
    readChangedPaths: () => Promise<string[]>,
): Promise<string[]> => {
    const listing = await request("GET", `/repos/${full_name}/contents/.github/workflows?ref=${encodeURIComponent(sha)}`)
    if (listing.status === 404 || !Array.isArray(listing.body)) {
        return []
    }
    if (listing.status < 200 || listing.status >= 300) {
        expectOk(listing, ".github/workflows を読む")
    }
    const entries = (listing.body as ContentsEntry[]).filter((entry) => entry.type === "file" && /\.(ya?ml)$/i.test(entry.name))
    const expected: string[] = []
    const raw = "application/vnd.github.raw+json"
    for (const entry of entries) {
        const path = entry.path.split("/").map(encodeURIComponent).join("/")
        const file = await request("GET", `/repos/${full_name}/contents/${path}?ref=${encodeURIComponent(sha)}`, undefined, raw)
        if (file.status !== 200 || typeof file.body !== "string") {
            continue
        }
        const result = await workflowTriggersOnPullRequest(file.body, base_ref, readChangedPaths)
        if (result.triggers) {
            expected.push(result.name ?? entry.name)
        }
    }
    return expected
}

// 名前ごとに、id のいちばん大きいもの、つまりいちばん新しいものを残す
export const latestByName = <T extends { id?: number, name: string }>(items: T[]): T[] => {
    const latest = new Map<string, T>()
    for (const item of items) {
        const current = latest.get(item.name)
        if (current === undefined || (item.id ?? 0) > (current.id ?? 0)) {
            latest.set(item.name, item)
        }
    }
    return [...latest.values()]
}

// 必須の検査が決まっていないリポジトリでは、PR の head に付いたものを全部待つ。
// 検査、GitHub Actions の workflow の実行、commit status のどれかが終わっていないか失敗していれば、マージしない。
// check_runs と workflow_runs がまだ 0 件のときは、PR で動く予定の workflow が .github/workflows にあれば開始を待つ
const checkAllChecks = async (
    request: GitHubRequest,
    full_name: string,
    branch: string,
    sha: string,
    check_runs: CheckRun[],
    statuses: CommitStatus[],
    readChangedPaths: () => Promise<string[]>,
): Promise<CheckOutcome> => {
    const workflow_runs = (expectOk(await request("GET", `/repos/${full_name}/actions/runs?head_sha=${sha}&per_page=100`), "workflow の実行を読む") as { workflow_runs: WorkflowRun[] }).workflow_runs
    const refused: string[] = []
    const waiting: string[] = []
    // 同じ名前のものは、いちばん新しいものだけを見る。workflow の concurrency で取り消された前の実行を、失敗に数えない
    for (const run of latestByName(check_runs)) {
        if (run.status !== "completed") {
            waiting.push(`検査 ${run.name} がまだ終わっていない`)
        } else if (!passing_conclusions.has(run.conclusion ?? "")) {
            refused.push(`検査 ${run.name} が失敗している`)
        }
    }
    for (const run of latestByName(workflow_runs)) {
        if (run.status !== "completed") {
            waiting.push(`workflow ${run.name} がまだ終わっていない`)
        } else if (!passing_conclusions.has(run.conclusion ?? "")) {
            refused.push(`workflow ${run.name} が失敗している`)
        }
    }
    for (const status of statuses) {
        if (status.state === "pending") {
            waiting.push(`検査 ${status.context} がまだ終わっていない`)
        } else if (status.state !== "success") {
            refused.push(`検査 ${status.context} が失敗している`)
        }
    }
    if (check_runs.length === 0 && workflow_runs.length === 0 && refused.length === 0 && waiting.length === 0) {
        const expected = await findExpectedWorkflows(request, full_name, branch, sha, readChangedPaths)
        for (const workflow of expected) {
            waiting.push(`workflow ${workflow} がまだ始まっていない`)
        }
    }
    return { refused: [...new Set(refused)], waiting: [...new Set(waiting)] }
}

const checkRequiredChecks = async (
    request: GitHubRequest,
    full_name: string,
    branch: string,
    sha: string,
    rules: BranchRule[],
    readChangedPaths: () => Promise<string[]>,
): Promise<CheckOutcome> => {
    const required = await readRequiredChecks(request, full_name, branch, rules)
    const check_runs = await readAll<CheckRun>(request, `/repos/${full_name}/commits/${sha}/check-runs`, (body) => (body as { check_runs: CheckRun[] }).check_runs)
    const statuses = (expectOk(await request("GET", `/repos/${full_name}/commits/${sha}/status`), "commit status を読む") as { statuses: CommitStatus[] }).statuses
    if (required.length === 0) {
        return checkAllChecks(request, full_name, branch, sha, check_runs, statuses, readChangedPaths)
    }
    const refused: string[] = []
    const waiting: string[] = []
    for (const check of required) {
        const runs = check_runs.filter((run) => run.name === check.context && (check.integration_id === undefined || run.app?.id === check.integration_id))
        const status = statuses.find((candidate) => candidate.context === check.context)
        if (runs.some((run) => run.status === "completed" && passing_conclusions.has(run.conclusion ?? "")) || status?.state === "success") {
            continue
        }
        if (runs.some((run) => run.status !== "completed") || status?.state === "pending" || (runs.length === 0 && status === undefined)) {
            waiting.push(`必須の検査 ${check.context} がまだ終わっていない`)
        } else {
            refused.push(`必須の検査 ${check.context} が失敗している`)
        }
    }
    return { refused, waiting }
}

// bot は ruleset を bypass してデフォルトブランチを進めるので、承認の条件も bot が確かめる
const checkApprovals = async (
    request: GitHubRequest,
    full_name: string,
    branch: string,
    number: number,
    author: string,
    head_sha: string,
    rules: BranchRule[],
): Promise<string[]> => {
    const protection = await request("GET", `/repos/${full_name}/branches/${encodeURIComponent(branch)}/protection/required_pull_request_reviews`)
    const legacy = protection.status === 200
        ? protection.body as { required_approving_review_count?: number, dismiss_stale_reviews?: boolean }
        : undefined
    const pull_request_rules = rules.filter((rule) => rule.type === "pull_request").map((rule) => rule.parameters ?? {})
    const required = Math.max(0, legacy?.required_approving_review_count ?? 0, ...pull_request_rules.map((rule) => rule.required_approving_review_count ?? 0))
    if (required === 0) {
        return []
    }
    const dismiss_stale = legacy?.dismiss_stale_reviews === true || pull_request_rules.some((rule) => rule.dismiss_stale_reviews_on_push === true)
    const reviews = await readAll<Review>(request, `/repos/${full_name}/pulls/${number}/reviews`, (body) => body as Review[])
    // 人ごとに、承認か変更要求か取り消しの最後のものを取る。コメントだけのレビューは状態を変えない
    const latest = new Map<string, Review>()
    for (const review of reviews) {
        const login = review.user?.login
        if (login === undefined || login === author || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) {
            continue
        }
        latest.set(login, review)
    }
    const approvals = [...latest.values()].filter((review) => review.state === "APPROVED" && (!dismiss_stale || review.commit_id === head_sha)).length
    return approvals >= required ? [] : [`承認が ${required} 件要るが、${approvals} 件しかない`]
}

// 件名の説明の部分を PR のタイトルから取り出す。タイトルは type(scope): 説明 の形
const readDescription = (title: string): string | undefined => title.match(/^[a-z]+(\([^)]*\))?: (.+)$/)?.[2]

// org の owner は、承認がなくてもマージさせてよいと決めている
const isOrganizationOwner = async (request: GitHubRequest, organization: string, login: string): Promise<boolean> => {
    const response = await request("GET", `/orgs/${organization}/memberships/${encodeURIComponent(login)}`)
    if (response.status === 404) {
        return false
    }
    const membership = expectOk(response, "ラベルを付けた人の role を読む") as { role: string, state: string }
    return membership.role === "admin" && membership.state === "active"
}

type IssueEvent = {
    event: string
    actor: { login: string } | null
    label?: { name: string }
}

// PR に現在の merge ラベルを最後に付けた人の login を返す。特定できなければ undefined を返す
export const readMergeLabelActor = async (request: GitHubRequest, target: PullRequestTarget): Promise<string | undefined> => {
    const full_name = `${target.owner}/${target.repository}`
    const events = await readAll<IssueEvent>(request, `/repos/${full_name}/issues/${target.number}/events`, (body) => body as IssueEvent[])
    let labeled_by: string | undefined
    for (const event of events) {
        if (event.label?.name !== merge_label) {
            continue
        }
        if (event.event === "labeled") {
            labeled_by = event.actor?.login
        } else if (event.event === "unlabeled") {
            labeled_by = undefined
        }
    }
    return labeled_by
}

export const mergePullRequest = async (request: GitHubRequest, target: MergeRequest): Promise<MergeResult> => {
    const full_name = `${target.owner}/${target.repository}`
    const pull_request = expectOk(await request("GET", `/repos/${full_name}/pulls/${target.number}`), "PR を読む") as PullRequest

    const refused: string[] = []
    if (pull_request.state !== "open") {
        refused.push("PR が開いていない")
    }
    if (pull_request.draft) {
        refused.push("PR が Draft のまま")
    }
    if (pull_request.head.repo?.full_name !== full_name) {
        refused.push("fork からの PR はマージしない")
    }
    if (pull_request.base.ref !== pull_request.base.repo.default_branch) {
        refused.push(`マージ先が ${pull_request.base.repo.default_branch} ではない`)
    }
    const description = readDescription(pull_request.title)
    if (description === undefined) {
        refused.push("PR のタイトルが type(scope): 説明 の形になっていない")
    }
    const conventions = await readConventions(request, full_name)
    refused.push(...findViolations(conventions, "pull_request", pull_request.title, pull_request.body ?? ""))
    if (refused.length > 0) {
        return { status: "refused", reasons: refused }
    }

    let changed_paths: string[] | undefined
    const readChangedPaths = async (): Promise<string[]> => {
        if (changed_paths === undefined) {
            // scope は変更したファイルから決める。名前を変えたファイルは、元の場所も変更したものとして数える
            const files = await readAll<{ filename: string, previous_filename?: string }>(request, `/repos/${full_name}/pulls/${target.number}/files`, (body) => body as { filename: string }[])
            changed_paths = files.flatMap((file) => file.previous_filename === undefined ? [file.filename] : [file.filename, file.previous_filename])
        }
        return changed_paths
    }

    // PR が読まれたあとに main が進んでいることがあるので、main の先頭を読み直す
    const base_ref = expectOk(await request("GET", `/repos/${full_name}/git/ref/heads/${encodeURIComponent(pull_request.base.ref)}`), "main の先頭を読む") as { object: { sha: string } }
    const base_sha = base_ref.object.sha
    const head_sha = pull_request.head.sha
    // push の直後は、PR の head がまだ古いコミットを指していることがある。そのまま squash すると、新しいコミットが入らない。
    // ブランチの先頭と PR の head が同じときだけ進める
    const head_ref = expectOk(await request("GET", `/repos/${full_name}/git/ref/heads/${encodeURIComponent(pull_request.head.ref)}`), "PR のブランチの先頭を読む") as { object: { sha: string } }
    if (head_ref.object.sha !== head_sha) {
        refused.push("PR の head がブランチの先頭にまだ追いついていない。GitHub が push を反映するのを待ってからラベルを付け直す")
    }
    const comparison = expectOk(await request("GET", `/repos/${full_name}/compare/${base_sha}...${head_sha}`), "main と PR を比べる") as { behind_by: number, ahead_by: number }
    if (comparison.behind_by > 0) {
        refused.push(`ブランチが ${pull_request.base.ref} に追いついていない`)
    }
    if (comparison.ahead_by === 0) {
        refused.push("PR に変更がない")
    }
    const rules = await readBranchRules(request, full_name, pull_request.base.ref)
    const checks = await checkRequiredChecks(request, full_name, pull_request.base.ref, head_sha, rules, readChangedPaths)
    refused.push(...checks.refused)
    const waiting = [...checks.waiting]
    const is_owner = target.labeled_by !== undefined && await isOrganizationOwner(request, target.owner, target.labeled_by)
    if (!is_owner) {
        refused.push(...await checkApprovals(request, full_name, pull_request.base.ref, target.number, pull_request.user.login, head_sha, rules))
    }
    if (refused.length > 0) {
        return { status: "refused", reasons: [...refused, ...waiting] }
    }
    if (waiting.length > 0) {
        return { status: "waiting", reasons: waiting }
    }

    const paths = await readChangedPaths()
    const subject = `${conventions.commit.merge_type}(${allowedScope(conventions, paths)}): ${description}`

    // GitHub にマージを頼む。ブランチは書き換えず、author は PR を出した人、committer は GitHub になる。
    // 本文は空にし、GitHub が付ける (#N) と Co-authored-by を入れない。sha を渡すので、頼んだあとに push されたら GitHub が取り消す。
    // bot はデフォルトブランチの ruleset の例外に入っているので、ruleset はすり抜ける。必須の検査と承認は、上で bot が確かめた
    const response = await request("PUT", `/repos/${full_name}/pulls/${target.number}/merge-async`, {
        merge_method: "squash",
        merge_action: "direct_merge",
        commit_title: subject,
        commit_message: "",
        sha: head_sha,
        bypass_rules: true,
    })
    const body = response.body as { status?: string, sha?: string, details?: { uuid?: string, message?: string, sha?: string } } | undefined
    if ((response.status === 200 || response.status === 202 || response.status === 409) && body?.status === "merged") {
        return { status: "merged", sha: body.sha ?? body.details?.sha ?? "" }
    }
    if ((response.status === 202 || response.status === 409) && body?.details?.uuid !== undefined) {
        return { status: "pending", uuid: body.details.uuid }
    }
    return { status: "refused", reasons: [`GitHub がマージを受け付けなかった: ${response.status} ${body?.details?.message ?? JSON.stringify(response.body)}`] }
}

// 頼んだマージの結果を、決まった回数だけ問い合わせる。結果は GitHub に 24 時間残る
export const waitForMerge = async (
    request: GitHubRequest,
    target: PullRequestTarget,
    uuid: string,
    attempts = 10,
    wait = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds)),
): Promise<AsyncMergeStatus> => {
    const full_name = `${target.owner}/${target.repository}`
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        const body = expectOk(await request("GET", `/repos/${full_name}/pulls/${target.number}/merge-async/${uuid}`), "マージの結果を読む") as { status: string, sha?: string, details?: { message?: string, sha?: string } }
        if (body.status === "merged") {
            return { status: "merged", sha: body.sha ?? body.details?.sha ?? "" }
        }
        if (body.status === "failed") {
            return { status: "failed", message: body.details?.message ?? "理由はわからない" }
        }
        await wait(2000)
    }
    return { status: "pending" }
}

// マージしなかった理由を PR に書き、ラベルを外す。ラベルを残すと、付け直しても合図にならないため
// マージを断ったコメントの目印。断るときは前のものを消してから置き、マージできたら消す
// 断ったコメントの目印。本番では <!-- <bot の login>:merge-refusal --> になる
const refusalMarker = (): string => `<!-- ${config.bot_login}:merge-refusal -->`
// 目印を付ける前に置いたコメントは、この文面で見分ける
const refusal_lead = "次の理由でマージしませんでした。"

type Comment = { id: number, body: string | null, user: { login: string } | null }

// ボットが書いた断ったコメントだけを対象にし、人が書いたものには触らない
export const isRefusalComment = (comment: Comment): boolean =>
    comment.user?.login === botCommitter().name
    && ((comment.body ?? "").includes(refusalMarker()) || (comment.body ?? "").includes(refusal_lead))

export const deleteRefusals = async (request: GitHubRequest, target: PullRequestTarget): Promise<void> => {
    const full_name = `${target.owner}/${target.repository}`
    const comments = await readAll<Comment>(request, `/repos/${full_name}/issues/${target.number}/comments`, (body) => body as Comment[])
    for (const comment of comments.filter(isRefusalComment)) {
        const response = await request("DELETE", `/repos/${full_name}/issues/comments/${comment.id}`)
        // すでに消えているときは 404 になる
        if (response.status !== 404) {
            expectOk(response, "断ったコメントを消す")
        }
    }
}

export const reportRefusal = async (request: GitHubRequest, target: PullRequestTarget, reasons: string[]): Promise<void> => {
    const full_name = `${target.owner}/${target.repository}`
    await deleteRefusals(request, target)
    const body = [botSignature(), "", refusalMarker(), `${refusal_lead}直してから \`merge\` ラベルを付け直してください。マージできたら、このコメントは消えます。`, "", ...reasons.map((reason) => `- ${reason}`)].join("\n")
    expectOk(await request("POST", `/repos/${full_name}/issues/${target.number}/comments`, { body }), "理由をコメントする")
    await removeMergeLabel(request, target)
}

export const removeMergeLabel = async (request: GitHubRequest, target: PullRequestTarget): Promise<void> => {
    const response = await request("DELETE", `/repos/${target.owner}/${target.repository}/issues/${target.number}/labels/${merge_label}`)
    // すでに外れているときは 404 になる
    if (response.status !== 404) {
        expectOk(response, "ラベルを外す")
    }
}
