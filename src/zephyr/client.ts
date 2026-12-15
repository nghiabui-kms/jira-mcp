// Legacy Zephyr Squad Cloud (ZAPI) client. The only module that knows Zephyr URLs and auth,
// so moving to the new Zephyr API later means replacing this file.
import { createHash, createHmac } from "node:crypto";

export const DEFAULT_ZEPHYR_BASE_URL = "https://prod-api.zephyr4jiracloud.com/connect";

export interface TestStep {
  order: number;
  step: string;
  data: string;
  result: string;
}

export class ZephyrError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ZephyrError";
  }
}

type Query = Record<string, string | number>;

const b64url = (s: string | Buffer) => Buffer.from(s).toString("base64url");

/** Atlassian Connect query string hash: sha256 of "METHOD&path&sorted-encoded-query". */
export function qsh(method: string, path: string, query: Query = {}): string {
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(query[k]))}`)
    .join("&");
  return createHash("sha256").update(`${method.toUpperCase()}&${path}&${canonicalQuery}`).digest("hex");
}

/** HS256 JWT signed with the Zephyr secret key. */
export function zephyrJwt(accessKey: string, secretKey: string, accountId: string, hash: string, now = Date.now()): string {
  const iat = Math.floor(now / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ sub: accountId, iss: accessKey, qsh: hash, iat, exp: iat + 3600 }));
  const signature = createHmac("sha256", secretKey).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}

export class ZephyrClient {
  constructor(
    private readonly accessKey: string,
    private readonly secretKey: string,
    /** Jira accountId of the key owner (the JWT `sub`). */
    private readonly accountId: () => Promise<string>,
    private readonly baseUrl = DEFAULT_ZEPHYR_BASE_URL,
  ) {}

  /** Raw GET; `path` is relative to the base URL (the qsh is computed on it, without /connect). */
  async get(path: string, query: Query = {}, attempt = 0): Promise<unknown> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
    const token = zephyrJwt(this.accessKey, this.secretKey, await this.accountId(), qsh("GET", path, query));
    const res = await fetch(url, {
      headers: { zapiAccessKey: this.accessKey, Authorization: `JWT ${token}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(30_000),
    });
    // Rate limit (1,000/hour): back off once.
    if (res.status === 429 && attempt === 0) {
      const wait = Math.min(Number(res.headers.get("Retry-After")) || 5, 30);
      await new Promise((r) => setTimeout(r, wait * 1000));
      return this.get(path, query, 1);
    }
    const text = await res.text();
    if (!res.ok) throw new ZephyrError(res.status, errorMessage(res.status, text));
    return text ? JSON.parse(text) : undefined;
  }

  /** All steps of a Test issue, ordered. */
  async getTestSteps(issueId: string, projectId: string): Promise<TestStep[]> {
    // shortcut: 1.0 returns every step in one array, no paging (checked: 19 steps on PRUIGO-9114); 2.0 /teststeps says "API not found". Revisit when moving off legacy Squad.
    const raw = await this.get(`/public/rest/api/1.0/teststep/${issueId}`, { projectId });
    return normalizeSteps(raw);
  }
}

interface RawStep {
  orderId?: number;
  step?: string | null;
  data?: string | null;
  result?: string | null;
}

export function normalizeSteps(raw: unknown): TestStep[] {
  if (!Array.isArray(raw)) {
    const keys = raw && typeof raw === "object" ? Object.keys(raw).join(", ") : typeof raw;
    throw new Error(`Unexpected Zephyr test step response (keys: ${keys})`);
  }
  return (raw as RawStep[])
    .map((s, i) => ({ order: s.orderId ?? i + 1, step: s.step ?? "", data: s.data ?? "", result: s.result ?? "" }))
    .sort((a, b) => a.order - b.order);
}

function errorMessage(status: number, text: string): string {
  if (status === 401 || status === 403) {
    return `Zephyr auth failed (${status}): check ZEPHYR_ACCESS_KEY/SECRET_KEY and that the key owner's accountId matches`;
  }
  if (status === 404) return "Issue not found in Zephyr (is Zephyr Squad enabled for this project?)";
  return `Zephyr ${status}: ${text.slice(0, 200)}`;
}
