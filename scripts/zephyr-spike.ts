// Phase 1 spike: prints the raw Zephyr test step response shape for one issue (values cut to 60 chars, no secrets).
// Usage: npx tsx --env-file=.env scripts/zephyr-spike.ts PRUIGO-9114
import { loadConfig } from "../src/config.js";
import { ApiTokenAuth } from "../src/jira/auth.js";
import { JiraClient } from "../src/jira/client.js";
import { ZephyrClient } from "../src/zephyr/client.js";

const key = process.argv[2] ?? "PRUIGO-9114";
const config = loadConfig();
if (!config.ZEPHYR_ACCESS_KEY || !config.ZEPHYR_SECRET_KEY) throw new Error("Set ZEPHYR_ACCESS_KEY and ZEPHYR_SECRET_KEY in .env");
const jira = new JiraClient(new ApiTokenAuth(config.JIRA_BASE_URL, config.JIRA_EMAIL, config.JIRA_API_TOKEN));
const me = await jira.get<{ accountId: string }>("/rest/api/3/myself");
const issue = await jira.get<{ id: string; fields: { project: { id: string } } }>(`/rest/api/3/issue/${key}`, { fields: "project" });
const zephyr = new ZephyrClient(config.ZEPHYR_ACCESS_KEY, config.ZEPHYR_SECRET_KEY, async () => me.accountId, config.ZEPHYR_BASE_URL);
console.log(`${key}: issueId=${issue.id} projectId=${issue.fields.project.id}`);

const cut = (v: unknown): unknown =>
  Array.isArray(v) ? [`(${v.length} items)`, ...v.slice(0, 2).map(cut)]
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cut(x)]))
  : typeof v === "string" && v.length > 60 ? v.slice(0, 60) + "…"
  : v;

for (const path of [`/public/rest/api/1.0/teststep/${issue.id}`, `/public/rest/api/2.0/teststeps/${issue.id}`]) {
  try {
    console.log(`\nGET ${path}\n`, JSON.stringify(cut(await zephyr.get(path, { projectId: issue.fields.project.id })), null, 2));
  } catch (err) {
    console.log(`\nGET ${path} failed: ${err instanceof Error ? err.message : err}`);
  }
}
