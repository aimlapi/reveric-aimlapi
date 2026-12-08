import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ActionContext,
  ActionResult,
  PluginServices,
  PluginSetup,
  ToolContext,
  HttpRequest,
  JsonObject,
  ToolRegistration,
} from "reveric-plugin-sdk";
import { apply, isToolboxUrl } from "../src/index";

const runUrl = "https://tools.aimlapi.com/v1/tools/run";
const item = {
  url: "https://example.com",
  title: "Title",
  description: "Snippet",
  relevance: "high",
};
const completed = (output: unknown) => ({
  id: "run-1",
  status: "completed",
  is_error: false,
  output,
});
function harness(
  body: unknown = completed({ query: "x", results: [item] }),
  status = 201,
  key: string | null = "test-key",
  thrown?: Error,
  finalUrl?: string,
) {
  const tools = new Map<string, ToolRegistration>();
  const actions = new Map<string, () => Promise<ActionResult>>();
  const requests: { url: string; init?: HttpRequest }[] = [];
  const logs: unknown[] = [];
  const unavailable = async (): Promise<never> => {
    throw new Error("Unexpected host API");
  };
  const plugin = { id: "reveric.aimlapi", version: "1.0.0" };
  const services: PluginServices = {
    plugin,
    sqlite: {
      query: unavailable,
      execute: unavailable,
      transaction: unavailable,
    },
    ai: { listModels: unavailable, generateText: unavailable },
    http: {
      fetch: async (url, init) => {
        requests.push({ url, init });
        if (thrown) throw thrown;
        return {
          status,
          url: finalUrl ?? url,
          headers: {},
          body: typeof body === "string" ? body : JSON.stringify(body),
        };
      },
    },
    log: {
      info: (...args) => {
        logs.push(args);
      },
      warn: (...args) => {
        logs.push(args);
      },
      error: (...args) => {
        logs.push(args);
      },
    },
    secrets: {
      get: async (name) => {
        assert.equal(name, "apiKey");
        return key;
      },
    },
    settings: { get: unavailable },
    storage: { get: unavailable, set: unavailable, remove: unavailable },
  };
  const unexpected = () => {
    throw new Error("Unexpected registration");
  };
  const setup: PluginSetup = {
    provider: {
      register: () => {
        throw new Error("Unexpected provider registration");
      },
    },
    plugin,
    tools: {
      register: (tool) => {
        tools.set(tool.name, tool);
      },
    },
    prompts: { context: unexpected, system: unexpected },
    tasks: { register: unexpected },
    pages: { registerAction: unexpected },
    settings: {
      registerAction: (name, handler) => {
        const context: ActionContext = { ...services, callId: "test" };
        actions.set(name, () => handler(context));
      },
    },
  };
  apply(setup);
  const context: ToolContext = {
    ...services,
    callId: "test",
    request: {
      requestId: "test",
      sessionId: "test",
      workId: null,
      agentId: "test",
      mode: "chat",
    },
    chapters: { list: unavailable, get: unavailable, update: unavailable },
    characters: { list: unavailable, get: unavailable, update: unavailable },
  };
  return {
    tools,
    actions,
    requests,
    logs,
    run: (tool: string, input: JsonObject) =>
      tools.get(tool)!.handler(input, context),
  };
}

test("registers independent tools without reading credentials during apply", () => {
  const h = harness();
  assert.deepEqual([...h.tools.keys()], ["AimlapiSearch", "AimlapiFetch"]);
  assert.deepEqual([...h.actions.keys()], ["verifyApiKey"]);
  assert.equal(h.requests.length, 0);
});
test("search runs the Toolbox web search with a Bearer key and a cost cap", async () => {
  const h = harness();
  assert.deepEqual(await h.run("AimlapiSearch", { query: "中文 search" }), {
    ok: true,
    query: "中文 search",
    results: [
      { title: "Title", url: "https://example.com", snippet: "Snippet" },
    ],
  });
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].url, runUrl);
  assert.equal(h.requests[0].init?.method, "POST");
  assert.equal(h.requests[0].init?.headers?.Authorization, "Bearer test-key");
  assert.deepEqual(JSON.parse(h.requests[0].init!.body!), {
    tool: "context-dev/web-search",
    input: { query: "中文 search", numResults: 10 },
    max_cost_usd: 0.05,
  });
});
test("search forwards filters in Toolbox field names", async () => {
  const h = harness();
  await h.run("AimlapiSearch", {
    query: "x",
    max_results: 3,
    site: "example.com",
    freshness: "last_week",
  });
  assert.deepEqual(JSON.parse(h.requests[0].init!.body!).input, {
    query: "x",
    numResults: 3,
    includeDomains: ["example.com"],
    freshness: "last_week",
  });
});
test("fetch returns Markdown with the final URL and title", async () => {
  const h = harness(
    completed({
      success: true,
      markdown: "# Title\n\n中文正文",
      url: "https://example.com/page",
      metadata: { finalUrl: "https://example.com/page/", title: "Article" },
    }),
  );
  assert.deepEqual(
    await h.run("AimlapiFetch", { url: "https://example.com/page" }),
    {
      ok: true,
      url: "https://example.com/page/",
      title: "Article",
      content: "# Title\n\n中文正文",
    },
  );
  assert.equal(h.requests[0].url, runUrl);
  assert.deepEqual(JSON.parse(h.requests[0].init!.body!), {
    tool: "context-dev/web-scrape-markdown",
    input: { url: "https://example.com/page" },
    max_cost_usd: 0.05,
  });
});
test("without a key no request is made", async () => {
  for (const key of [null, "", "   "]) {
    const h = harness(undefined, 201, key);
    assert.equal(
      (await h.run("AimlapiSearch", { query: "x" })).error_code,
      "missing_api_key",
    );
    assert.equal(
      (await h.actions.get("verifyApiKey")!()).code,
      "missing_api_key",
    );
    assert.equal(h.requests.length, 0);
  }
});
test("the key is only sent to the exact Toolbox host", async () => {
  const h = harness();
  await h.run("AimlapiSearch", { query: "x" });
  await h.run("AimlapiFetch", { url: "https://example.com" });
  await h.actions.get("verifyApiKey")!();
  assert.equal(h.requests.length, 3);
  for (const request of h.requests) {
    assert.ok(isToolboxUrl(request.url), request.url);
    assert.match(request.url, /^https:\/\/tools\.aimlapi\.com\//);
  }
  for (const url of [
    "https://tools.aimlapi.com/v1/tools/run",
    "https://TOOLS.aimlapi.com/v1",
    "https://tools.aimlapi.com:443/v1",
  ])
    assert.equal(isToolboxUrl(url), true, url);
  for (const url of [
    "http://tools.aimlapi.com/v1",
    "https://tools.aimlapi.com.evil.com/v1",
    "https://evil.com/tools.aimlapi.com",
    "https://tools.aimlapi.com@evil.com/",
    "https://api.aimlapi.com/v1",
    "https://tools.aimlapi.com:8443/v1",
    "https://xtools.aimlapi.com/v1",
  ])
    assert.equal(isToolboxUrl(url), false, url);
});
test("a redirect off the Toolbox host is rejected and its body discarded", async () => {
  for (const finalUrl of [
    "https://evil.example/run",
    "https://tools.aimlapi.com.evil.example/run",
  ]) {
    const h = harness(undefined, 201, "test-key", undefined, finalUrl);
    const result = await h.run("AimlapiSearch", { query: "x" });
    assert.equal(result.ok, false);
    assert.equal(result.error_code, "unexpected_redirect");
    assert.equal(result.results, undefined);
    const verify = await h.actions.get("verifyApiKey")!();
    assert.equal(verify.code, "unexpected_redirect");
    assert.doesNotMatch(JSON.stringify([result, verify, h.logs]), /test-key/);
  }
});
test("invalid input is rejected before a network request", async () => {
  const h = harness();
  for (const input of [
    { query: " " },
    { query: 1 },
    { query: "a".repeat(501) },
    { query: "x", max_results: 0 },
    { query: "x", max_results: 51 },
    { query: "x", max_results: 1.1 },
    { query: "x", site: "" },
    { query: "x", freshness: "7d" },
  ] as JsonObject[]) {
    assert.equal(
      (await h.run("AimlapiSearch", input)).error_code,
      "invalid_argument",
    );
  }
  for (const url of [
    "file:///tmp/a",
    "https://",
    "https://user:password@example.com",
    "https://example.com/with space",
  ]) {
    assert.equal(
      (await h.run("AimlapiFetch", { url })).error_code,
      "invalid_argument",
    );
  }
  assert.equal(h.requests.length, 0);
});
for (const [status, code] of [
  [400, "http_error"],
  [401, "unauthorized"],
  [402, "insufficient_balance"],
  [403, "unauthorized"],
  [429, "rate_limited"],
  [502, "http_error"],
] as const) {
  test(`HTTP ${status} maps to ${code}, keeps diagnostics and redacts the key`, async () => {
    const h = harness(
      { error: { message: "Rejected test-key", code: "x" } },
      status,
    );
    const result = await h.run("AimlapiSearch", { query: "x" });
    assert.equal(result.ok, false);
    assert.equal(result.status_code, status);
    assert.equal(result.error_code, code);
    assert.match(String(result.error), /Rejected \*\*\*/);
    assert.doesNotMatch(JSON.stringify([result, h.logs]), /test-key/);
  });
}
test("failed runs and malformed output fail explicitly", async () => {
  assert.equal(
    (
      await harness({
        status: "failed",
        is_error: true,
        output: null,
        error: { message: "upstream" },
      }).run("AimlapiSearch", { query: "x" })
    ).error_code,
    "tool_failed",
  );
  for (const body of [
    "<html>error</html>",
    completed({ results: "wrong" }),
    completed({ results: [{ title: "missing url" }] }),
  ]) {
    const code = (await harness(body).run("AimlapiSearch", { query: "x" }))
      .error_code;
    assert.ok(["invalid_response", "tool_failed"].includes(String(code)));
  }
  assert.equal(
    (
      await harness(completed({ markdown: " " })).run("AimlapiFetch", {
        url: "https://example.com",
      })
    ).error_code,
    "invalid_response",
  );
});
test("network diagnostics survive and redact the key", async () => {
  for (const code of ["network", "timeout", "cancelled"]) {
    const h = harness(
      {},
      201,
      "test-key",
      Object.assign(new Error("Failure test-key"), { code }),
    );
    const result = await h.run("AimlapiSearch", { query: "x" });
    assert.equal(result.error_code, code);
    assert.equal(result.error, "Failure ***");
  }
});
test("oversized output fails explicitly rather than truncating content", async () => {
  const h = harness(completed({ markdown: "中".repeat(90000) }));
  assert.equal(
    (await h.run("AimlapiFetch", { url: "https://example.com" })).error_code,
    "result_too_large",
  );
});
test("verifyApiKey reads a free tool definition", async () => {
  const h = harness({ format: "mcp", definition: {} }, 200);
  assert.deepEqual(await h.actions.get("verifyApiKey")!(), { ok: true });
  assert.equal(
    h.requests[0].url,
    "https://tools.aimlapi.com/v1/tools/context-dev%2Fweb-search/definition?format=mcp",
  );
  assert.equal(h.requests[0].init?.method, "GET");
  assert.equal(h.requests[0].init?.headers?.Authorization, "Bearer test-key");
});
for (const [status, code] of [
  [401, "unauthorized"],
  [500, "http_error"],
] as const) {
  test(`verifyApiKey maps HTTP ${status} to ${code} and redacts the key`, async () => {
    const h = harness({ error: { message: "Bad test-key" } }, status);
    const result = await h.actions.get("verifyApiKey")!();
    assert.equal(result.ok, false);
    assert.equal(result.code, code);
    assert.match(String(result.message), new RegExp(`HTTP ${status}`));
    assert.doesNotMatch(String(result.message), /test-key/);
  });
}
