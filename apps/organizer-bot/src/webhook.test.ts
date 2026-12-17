import { createHmac, createVerify, generateKeyPairSync } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { config, configure } from "./config.ts";
import { createAppJwt, resolveBotIdentity } from "./github.ts";
import type { GitHubRequest } from "./github.ts";
import worker, { handled_events } from "./index.ts";
import type { Env } from "./index.ts";
import { verifySignature } from "./webhook.ts";

describe("verifySignature", () => {
  const secret = "webhook-secret";
  const body = JSON.stringify({ action: "labeled" });
  const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

  it("正しい署名を通す", async () => {
    expect(await verifySignature(secret, body, signature)).toBe(true);
  });

  it("本文が書き換えられたものを止める", async () => {
    expect(await verifySignature(secret, `${body} `, signature)).toBe(false);
  });

  it("別の secret の署名を止める", async () => {
    const other = `sha256=${createHmac("sha256", "other").update(body).digest("hex")}`;
    expect(await verifySignature(secret, body, other)).toBe(false);
  });

  it("署名のないものを止める", async () => {
    expect(await verifySignature(secret, body, null)).toBe(false);
  });
});

describe("createAppJwt", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

  it("App ID を発行者にした RS256 の JWT を作る", async () => {
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const now = Date.UTC(2026, 8, 30);
    const jwt = await createAppJwt("12345", pem, now);
    const [header, payload, signature] = jwt.split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({
      alg: "RS256",
      typ: "JWT",
    });
    const claims = JSON.parse(Buffer.from(payload!, "base64url").toString()) as {
      iss: string;
      iat: number;
      exp: number;
    };
    expect(claims.iss).toBe("12345");
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
    expect(
      createVerify("RSA-SHA256")
        .update(`${header}.${payload}`)
        .verify(publicKey, Buffer.from(signature!, "base64url")),
    ).toBe(true);
  });

  it("改行が \\n の文字になった鍵を読める", async () => {
    const pem = privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString()
      .trim()
      .replace(/\n/g, "\\n");
    const jwt = await createAppJwt("12345", pem);
    expect(jwt.split(".").length).toBe(3);
  });

  it("1 行につながった鍵を読める", async () => {
    const pem = privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString()
      .trim()
      .replace(/\n/g, " ");
    const jwt = await createAppJwt("12345", pem);
    expect(jwt.split(".").length).toBe(3);
  });

  it("PKCS#1 の鍵は変換を促して止める", async () => {
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    await expect(createAppJwt("12345", pem)).rejects.toThrow(/PKCS#8/);
  });
});

describe("webhook のイベント受付", () => {
  const original = { ...config };
  const secret = "webhook-secret";
  const env: Env = {
    ORGANIZATION: "example-org",
    BOT_LOGIN: "example-bot",
    BOT_USER_ID: "100000001",
    CONVENTIONS_REPOSITORY: "example-org/.github",
    CHECKER_REPOSITORY: "example-org/organizer-bot",
    GH_APP_ID: "12345",
    GH_APP_PRIVATE_KEY: "",
    GH_WEBHOOK_SECRET: secret,
  };

  afterEach(() => {
    Object.assign(config, original);
  });

  const send = async (
    event_name: string,
    payload: unknown,
  ): Promise<{ response: Response; waited: Promise<unknown>[] }> => {
    const body = JSON.stringify(payload);
    const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
    const waited: Promise<unknown>[] = [];
    const response = await worker.fetch(
      new Request("https://example.test/webhook", {
        method: "POST",
        headers: {
          "x-github-event": event_name,
          "x-hub-signature-256": signature,
        },
        body,
      }),
      env,
      {
        waitUntil: (promise) => {
          waited.push(promise);
        },
      },
    );
    return { response, waited };
  };

  it("check_suite を含む 4 つのイベントを購読対象にする", () => {
    expect(handled_events).toEqual(["pull_request", "issues", "issue_comment", "check_suite"]);
  });

  it("check_suite のイベントは 202 で受け付け、completed 以外は処理せず終える", async () => {
    const { response, waited } = await send("check_suite", {
      action: "requested",
      installation: { id: 1 },
      sender: { login: "alice" },
      repository: { name: "app", owner: { login: "example-org" } },
      check_suite: { head_sha: "head-sha", pull_requests: [] },
    });
    expect(response.status).toBe(202);
    expect(waited.length).toBe(1);
    await Promise.all(waited);
  });

  it("対象外のイベントは 204 で返す", async () => {
    const { response, waited } = await send("push", { ref: "refs/heads/main" });
    expect(response.status).toBe(204);
    expect(waited.length).toBe(0);
  });
});

describe("resolveBotIdentity", () => {
  const original = { ...config };
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  afterEach(() => {
    Object.assign(config, original);
    vi.restoreAllMocks();
  });

  it("BOT_LOGIN と BOT_USER_ID が空なら GitHub API から取得してキャッシュする", async () => {
    configure({ ORGANIZATION: "osaxyz" });
    const fetch_spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ slug: "osaxyz-organizer-bot" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const request_calls: string[] = [];
    const request: GitHubRequest = async (method, path) => {
      request_calls.push(`${method} ${path}`);
      return { status: 200, body: { id: 987654 } };
    };

    await resolveBotIdentity("99999", pem, request);
    expect(config.bot_login).toBe("osaxyz-organizer-bot");
    expect(config.bot_user_id).toBe("987654");
    expect(fetch_spy).toHaveBeenCalledTimes(1);
    expect(request_calls).toEqual(["GET /users/osaxyz-organizer-bot%5Bbot%5D"]);

    configure({ ORGANIZATION: "osaxyz" });
    await resolveBotIdentity("99999", pem, request);
    expect(config.bot_login).toBe("osaxyz-organizer-bot");
    expect(config.bot_user_id).toBe("987654");
    expect(fetch_spy).toHaveBeenCalledTimes(1);
    expect(request_calls).toHaveLength(1);
  });

  it("BOT_LOGIN と BOT_USER_ID が設定済みなら API を呼ばない", async () => {
    configure({
      ORGANIZATION: "osaxyz",
      BOT_LOGIN: "custom-bot",
      BOT_USER_ID: "42",
    });
    const fetch_spy = vi.spyOn(globalThis, "fetch");
    const request: GitHubRequest = async () => {
      throw new Error("should not be called");
    };

    await resolveBotIdentity("99999", pem, request);
    expect(fetch_spy).not.toHaveBeenCalled();
    expect(config.bot_login).toBe("custom-bot");
    expect(config.bot_user_id).toBe("42");
  });
});
