import { createHash, createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qsh, zephyrJwt } from "../src/zephyr/client.js";
import { connect, fakeJira, testContext } from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());

const ZCTX = { config: { ZEPHYR_ACCESS_KEY: "ak", ZEPHYR_SECRET_KEY: "sk", ZEPHYR_BASE_URL: "https://z.example/connect" } };
const issue = (id: string, type: string, projectId = "10", projectKey = "PRUIGO") => ({
  id,
  fields: { summary: `Sum ${id}`, status: { name: "Open" }, issuetype: { name: type }, project: { id: projectId, key: projectKey } },
});

describe("zephyr auth", () => {
  it("qsh hashes METHOD&path&sorted query", () => {
    const expected = createHash("sha256").update("GET&/public/rest/api/1.0/teststep/5&a=1&projectId=10").digest("hex");
    expect(qsh("get", "/public/rest/api/1.0/teststep/5", { projectId: 10, a: 1 })).toBe(expected);
  });

  it("jwt is HS256-signed with the expected claims", () => {
    const [h, p, s] = zephyrJwt("ak", "sk", "acc-1", "hash", 1_000_000).split(".");
    expect(createHmac("sha256", "sk").update(`${h}.${p}`).digest("base64url")).toBe(s);
    expect(JSON.parse(Buffer.from(p, "base64url").toString())).toEqual({ sub: "acc-1", iss: "ak", qsh: "hash", iat: 1000, exp: 4600 });
  });
});

describe("zephyr_get_test_steps", () => {
  it("is not registered without keys", async () => {
    const { client } = await connect(testContext());
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("zephyr_get_test_steps");
  });

  it("returns steps, per-key errors and markdown", async () => {
    const calls = fakeJira({
      "GET /rest/api/3/myself": { accountId: "acc-1" },
      "GET /rest/api/3/issue/PRUIGO-1": issue("101", "Test"),
      "GET /rest/api/3/issue/AUTOKAT-2": issue("102", "Story", "20", "AUTOKAT"),
      "GET /rest/api/3/issue/ANDPARTNERS-3": issue("103", "Test", "30", "ANDPARTNERS"),
      "GET /connect/public/rest/api/1.0/teststep/101": [
        { orderId: 2, step: "Click | Save", data: null, result: "Saved\nok" },
        { orderId: 1, step: "Open app", data: "user=a", result: "" },
      ],
      "GET /connect/public/rest/api/1.0/teststep/103": new Response("nope", { status: 404 }),
    });
    const { call } = await connect(testContext(ZCTX));

    const json = (await call("zephyr_get_test_steps", { issueKeys: ["PRUIGO-1", "AUTOKAT-2", "ANDPARTNERS-3"], format: "json" })) as unknown as Array<Record<string, unknown>>;
    expect(json[0]).toMatchObject({ key: "PRUIGO-1", issueId: "101", projectId: "10", steps: [{ order: 1, step: "Open app" }, { order: 2 }] });
    expect(json[1].error).toBe("AUTOKAT-2 is not a Test issue (type: Story)");
    expect(json[2].error).toBe("Issue not found in Zephyr (is Zephyr Squad enabled for project ANDPARTNERS?)");

    const zcall = calls.find((c) => c.path.endsWith("/teststep/101"))!;
    expect(zcall.query.get("projectId")).toBe("10");
    expect(zcall.headers.zapiAccessKey).toBe("ak");
    expect(zcall.headers.Authorization).toMatch(/^JWT /);
    expect(calls.filter((c) => c.path === "/rest/api/3/myself")).toHaveLength(1);

    const md = await call("zephyr_get_test_steps", { issueKeys: ["PRUIGO-1"] });
    expect(md).toBe(
      [
        "## PRUIGO-1 — Sum 101",
        "Status: Open | Project: PRUIGO | Steps: 2",
        "| # | Step | Test Data | Expected Result |",
        "|---|------|-----------|-----------------|",
        "| 1 | Open app | user=a | — |",
        "| 2 | Click \\| Save | — | Saved<br>ok |",
      ].join("\n"),
    );
  });

  it("maps auth failures", async () => {
    fakeJira({
      "GET /rest/api/3/myself": { accountId: "acc-1" },
      "GET /rest/api/3/issue/PRUIGO-1": issue("101", "Test"),
      "GET /connect/public/rest/api/1.0/teststep/101": new Response("", { status: 401 }),
    });
    const { call } = await connect(testContext(ZCTX));
    const md = await call("zephyr_get_test_steps", { issueKeys: ["PRUIGO-1"] });
    expect(md).toContain("Zephyr auth failed (401): check ZEPHYR_ACCESS_KEY/SECRET_KEY");
  });
});
