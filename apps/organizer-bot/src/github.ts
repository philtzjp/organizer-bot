import { config } from "./config.ts";

export type GitHubResponse = {
  status: number;
  body: unknown;
};

export type GitHubRequest = (
  method: string,
  path: string,
  body?: unknown,
  accept?: string,
) => Promise<GitHubResponse>;

export const botSignature = (): string => `✳︎ ${config.bot_login}`;

export const botCommitter = (): { name: string; email: string } => ({
  name: `${config.bot_login}[bot]`,
  email: `${config.bot_user_id}+${config.bot_login}[bot]@users.noreply.github.com`,
});

const api_url = "https://api.github.com";
const api_version = "2026-03-10";

const encodeBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const encodeJson = (value: unknown): string =>
  encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));

const importPrivateKey = async (value: string): Promise<CryptoKey> => {
  const pem = value.replace(/\\n/g, "\n").trim();
  if (pem.includes("BEGIN RSA PRIVATE KEY")) {
    throw new Error(
      "秘密鍵が PKCS#1 の形です。README の「2. 秘密鍵を PKCS#8 に変える」の手順で PKCS#8 に変換してから secret に入れてください",
    );
  }
  const base64 = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
  return crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
};

export const createAppJwt = async (
  app_id: string,
  private_key_pem: string,
  now = Date.now(),
): Promise<string> => {
  const seconds = Math.floor(now / 1000);

  const unsigned = `${encodeJson({ alg: "RS256", typ: "JWT" })}.${encodeJson({ iat: seconds - 60, exp: seconds + 540, iss: app_id })}`;
  const key = await importPrivateKey(private_key_pem);
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsigned),
  );
  return `${unsigned}.${encodeBase64Url(new Uint8Array(signature))}`;
};

const headers = (
  token: string,
  accept = "application/vnd.github+json",
): Record<string, string> => ({
  authorization: `Bearer ${token}`,
  accept,
  "x-github-api-version": api_version,

  "user-agent": config.bot_login,
});

export const createInstallationRequest = async (
  app_id: string,
  private_key_pem: string,
  installation_id: number,
): Promise<GitHubRequest> => {
  const jwt = await createAppJwt(app_id, private_key_pem);
  const response = await fetch(`${api_url}/app/installations/${installation_id}/access_tokens`, {
    method: "POST",
    headers: headers(jwt),
  });
  if (!response.ok) {
    throw new Error(
      `installation token を作れませんでした: ${response.status} ${await response.text()}`,
    );
  }
  const { token } = (await response.json()) as { token: string };
  return async (method, path, body, accept) => {
    const result = await fetch(`${api_url}${path}`, {
      method,
      headers: {
        ...headers(token, accept),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await result.text();
    let parsed: unknown = text;
    try {
      parsed = text === "" ? undefined : JSON.parse(text);
    } catch {}
    return { status: result.status, body: parsed };
  };
};

export const createOrganizationRequest = async (
  app_id: string,
  private_key_pem: string,
  organization: string,
): Promise<GitHubRequest> => {
  const jwt = await createAppJwt(app_id, private_key_pem);
  const response = await fetch(`${api_url}/orgs/${organization}/installation`, {
    headers: headers(jwt),
  });
  if (!response.ok) {
    throw new Error(
      `${organization} の installation を読めませんでした: ${response.status} ${await response.text()}`,
    );
  }
  const { id } = (await response.json()) as { id: number };
  return createInstallationRequest(app_id, private_key_pem, id);
};

export const expectOk = (response: GitHubResponse, action: string): unknown => {
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`${action}: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return response.body;
};

export const readAll = async <T>(
  request: GitHubRequest,
  path: string,
  pick: (body: unknown) => T[],
): Promise<T[]> => {
  const items: T[] = [];
  for (let page = 1; page <= 30; page += 1) {
    const separator = path.includes("?") ? "&" : "?";
    const batch = pick(
      expectOk(
        await request("GET", `${path}${separator}per_page=100&page=${page}`),
        `${path} を読む`,
      ),
    );
    items.push(...batch);
    if (batch.length < 100) {
      break;
    }
  }
  return items;
};
