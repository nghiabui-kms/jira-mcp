import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { mapLimit } from "../util/pool.js";
import { ZephyrClient, ZephyrError, type TestStep } from "../zephyr/client.js";
import { defineTool, issueKeySchema, resolveAccountId, type ToolContext } from "./context.js";

interface StepsResult {
  key: string;
  summary?: string;
  status?: string;
  project?: string;
  issueId?: string;
  projectId?: string;
  steps?: TestStep[];
  error?: string;
}

interface IssueFields {
  summary: string;
  status: { name: string };
  issuetype: { name: string };
  project: { id: string; key: string };
}

/** Registers zephyr_get_test_steps; skipped when the Zephyr keys are not configured. */
export function registerZephyrTools(server: McpServer, ctx: ToolContext): void {
  const { ZEPHYR_ACCESS_KEY, ZEPHYR_SECRET_KEY, ZEPHYR_BASE_URL } = ctx.config;
  if (!ZEPHYR_ACCESS_KEY || !ZEPHYR_SECRET_KEY) return;

  let accountId: Promise<string> | undefined;
  const zephyr = new ZephyrClient(
    ZEPHYR_ACCESS_KEY,
    ZEPHYR_SECRET_KEY,
    () => (accountId ??= resolveAccountId(ctx, "me").catch((e) => ((accountId = undefined), Promise.reject(e)))),
    ZEPHYR_BASE_URL,
  );

  const fetchOne = async (key: string): Promise<StepsResult> => {
    key = key.toUpperCase();
    let r: StepsResult = { key };
    try {
      const issue = await ctx.jira.get<{ id: string; fields: IssueFields }>(`/rest/api/3/issue/${key}`, {
        fields: "project,issuetype,summary,status",
      });
      const f = issue.fields;
      r = { key, summary: f.summary, status: f.status.name, project: f.project.key, issueId: issue.id, projectId: f.project.id };
      if (f.issuetype.name !== "Test") return { ...r, error: `${key} is not a Test issue (type: ${f.issuetype.name})` };
      return { ...r, steps: await zephyr.getTestSteps(issue.id, f.project.id) };
    } catch (err) {
      const msg =
        err instanceof ZephyrError && err.status === 404
          ? `Issue not found in Zephyr (is Zephyr Squad enabled for project ${r.project}?)`
          : err instanceof Error
            ? err.message
            : String(err);
      return { ...r, error: msg };
    }
  };

  defineTool(server, ctx, {
    name: "zephyr_get_test_steps",
    title: "Get Zephyr test steps",
    description:
      "Zephyr Squad test steps (Step / Test Data / Expected Result) of 1-20 Jira Test issues. " +
      "Errors are reported per key; one bad key does not fail the call.",
    input: {
      issueKeys: z.array(issueKeySchema).min(1).max(20),
      format: z.enum(["markdown", "json"]).default("markdown"),
    },
    write: false,
    run: async ({ issueKeys, format }) => {
      const results = await mapLimit(issueKeys, 3, fetchOne);
      if (format === "json") return results.map(({ project: _, ...rest }) => rest);
      return results.map(toMarkdown).join("\n\n");
    },
  });
}

const cell = (s: string) => (s.trim() ? s.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>") : "—");

export function toMarkdown(r: StepsResult): string {
  const head = `## ${r.key}${r.summary ? ` — ${r.summary}` : ""}`;
  if (r.error) return `${head}\n${r.error}`;
  const steps = r.steps ?? [];
  const meta = `Status: ${r.status} | Project: ${r.project} | Steps: ${steps.length}`;
  if (!steps.length) return `${head}\n${meta}\nNo Zephyr steps found`;
  const rows = steps.map((s, i) => `| ${i + 1} | ${cell(s.step)} | ${cell(s.data)} | ${cell(s.result)} |`);
  return [head, meta, "| # | Step | Test Data | Expected Result |", "|---|------|-----------|-----------------|", ...rows].join("\n");
}
