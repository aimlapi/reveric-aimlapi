import type {
  ActionContext,
  ActionResult,
  PluginServices,
  PluginSetup,
  JsonObject,
  HttpResponse,
} from "reveric-plugin-sdk";
import definitions from "./definitions.json";

// AI/ML API Toolbox: https://docs.aimlapi.com. The key is only ever sent to this host.
const toolboxHost = "tools.aimlapi.com";
const baseUrl = `https://${toolboxHost}/v1/tools`;
const searchTool = "context-dev/web-search";
const fetchTool = "context-dev/web-scrape-markdown";
// Toolbox runs are priced by result and require a spending cap per run.
const maxCostUsd = 0.05;
const failure = (code: string, error: string): JsonObject => ({
  ok: false,
  error_code: code,
  error,
});
const object = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const textLength = (value: string) => [...value].length;
const nonBlank = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
// QuickJS has no browser URL global. Validate authority here; the API validates the full URL.
const validUrl = (value: unknown): value is string =>
  typeof value === "string" &&
  textLength(value) <= 8192 &&
  /^https?:\/\/[^\s/?#@\\]+(?:[/?#][^\s\\]*)?$/i.test(value);
const freshness = ["last_24_hours", "last_week", "last_month", "last_year"];

/** True only for https URLs on the exact Toolbox host (default port). */
export function isToolboxUrl(value: string): boolean {
  const match = /^https:\/\/([^/?#@\\]+)(?:[/?#]|$)/i.exec(value);
  if (!match) return false;
  const authority = match[1].toLowerCase();
  return authority === toolboxHost || authority === `${toolboxHost}:443`;
}

function validateSearch(input: JsonObject): string | null {
  if (!nonBlank(input.query)) return "query cannot be blank";
  if (textLength(input.query) > 500)
    return "query must be at most 500 characters";
  if (
    input.max_results !== undefined &&
    (typeof input.max_results !== "number" ||
      !Number.isInteger(input.max_results) ||
      input.max_results < 1 ||
      input.max_results > 50)
  )
    return "max_results must be an integer from 1 to 50";
  if (input.site !== undefined && !nonBlank(input.site))
    return "site must be a non-empty domain";
  if (
    input.freshness !== undefined &&
    !freshness.includes(input.freshness as string)
  )
    return `freshness must be one of ${freshness.join(", ")}`;
  return null;
}

function redact(value: string, secret: string): string {
  if (!secret) return value;
  const encoded = JSON.stringify(secret).slice(1, -1);
  return value.split(secret).join("***").split(encoded).join("***");
}

async function keyedFetch(
  context: PluginServices,
  url: string,
  apiKey: string,
  init: { method: "GET" | "POST"; body?: string; timeoutMs: number },
): Promise<HttpResponse> {
  // Guard against a future edit pointing the request at another host.
  if (!isToolboxUrl(url))
    throw Object.assign(new Error("Refusing to send the key off Toolbox"), {
      code: "invalid_url",
    });
  const response = await context.http.fetch(url, {
    method: init.method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(init.body !== undefined
        ? { "Content-Type": "application/json" }
        : {}),
    },
    ...(init.body !== undefined ? { body: init.body } : {}),
    timeoutMs: init.timeoutMs,
  });
  // A redirect off the Toolbox host is never a valid answer.
  if (response.url && !isToolboxUrl(response.url))
    throw Object.assign(new Error(`Toolbox redirected to an unexpected host`), {
      code: "unexpected_redirect",
    });
  return response;
}

function errorMessage(data: unknown, status: number): string {
  if (object(data) && object(data.error) && nonBlank(data.error.message))
    return data.error.message;
  if (object(data) && nonBlank(data.message)) return data.message;
  return `AI/ML API returned HTTP ${status}`;
}

async function run(
  context: PluginServices,
  tool: string,
  input: JsonObject,
  shape: (output: JsonObject) => JsonObject | null,
): Promise<JsonObject> {
  let apiKey = "";
  let response: HttpResponse | undefined;
  const url = `${baseUrl}/run`;
  try {
    apiKey = (await context.secrets.get("apiKey"))?.trim() ?? "";
    if (!apiKey)
      return failure(
        "missing_api_key",
        "Set the AI/ML API Key in the plugin settings first.",
      );
    response = await keyedFetch(context, url, apiKey, {
      method: "POST",
      body: JSON.stringify({ tool, input, max_cost_usd: maxCostUsd }),
      timeoutMs: 60000,
    });
    let data: unknown;
    try {
      data = JSON.parse(response.body);
    } catch {
      /* Raw body is retained in the diagnostic below. */
    }
    const diagnostic = () => ({
      url,
      tool,
      status: response!.status,
      body: redact(response!.body, apiKey).slice(0, 4096),
      body_truncated: response!.body.length > 4096,
    });
    if (response.status !== 200 && response.status !== 201) {
      const code =
        response.status === 401 || response.status === 403
          ? "unauthorized"
          : response.status === 402
            ? "insufficient_balance"
            : response.status === 429
              ? "rate_limited"
              : "http_error";
      context.log.error("AI/ML API request failed", diagnostic());
      return {
        ...failure(code, redact(errorMessage(data, response.status), apiKey)),
        status_code: response.status,
        diagnostic: diagnostic(),
      };
    }
    if (
      !object(data) ||
      data.is_error === true ||
      data.status !== "completed" ||
      !object(data.output)
    ) {
      context.log.error("AI/ML API tool run failed", diagnostic());
      return {
        ...failure(
          "tool_failed",
          redact(errorMessage(data, response.status), apiKey),
        ),
        diagnostic: diagnostic(),
      };
    }
    const result = shape(data.output);
    if (!result) {
      context.log.error("Invalid AI/ML API response", diagnostic());
      return {
        ...failure(
          "invalid_response",
          "AI/ML API response does not match the expected result structure.",
        ),
        diagnostic: diagnostic(),
      };
    }
    // Large results fail explicitly rather than silently dropping page content.
    let bytes = 0;
    for (const ch of JSON.stringify(result)) {
      const code = ch.codePointAt(0)!;
      bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
      if (bytes > 256 * 1024) break;
    }
    if (bytes > 256 * 1024)
      return failure(
        "result_too_large",
        "AI/ML API result exceeds the 256 KiB tool result limit. Search with fewer results or fetch a more specific page.",
      );
    return result;
  } catch (error) {
    const message = redact(
      error instanceof Error ? error.message : String(error),
      apiKey,
    );
    const code =
      object(error) && typeof error.code === "string"
        ? error.code
        : "request_failed";
    const diagnostic: JsonObject = {
      url,
      tool,
      error: message,
      ...(response ? { status: response.status } : {}),
    };
    context.log.error("AI/ML API request failed", diagnostic);
    return { ...failure(code, message), diagnostic };
  }
}

const searchResult =
  (query: string) =>
  (output: JsonObject): JsonObject | null => {
    const results = output.results;
    if (
      !Array.isArray(results) ||
      !results.every(
        (item) =>
          object(item) &&
          typeof item.url === "string" &&
          typeof item.title === "string",
      )
    )
      return null;
    return {
      ok: true,
      query,
      results: (results as JsonObject[]).map((item) => ({
        title: item.title,
        url: item.url,
        snippet: typeof item.description === "string" ? item.description : "",
      })),
    };
  };

const fetchResult =
  (url: string) =>
  (output: JsonObject): JsonObject | null => {
    if (!nonBlank(output.markdown)) return null;
    const metadata = object(output.metadata) ? output.metadata : {};
    return {
      ok: true,
      url: nonBlank(metadata.finalUrl)
        ? metadata.finalUrl
        : nonBlank(output.url)
          ? output.url
          : url,
      title: typeof metadata.title === "string" ? metadata.title : "",
      content: output.markdown,
    };
  };

/** Reads a tool definition, which is free; the settings page may pass an unsaved key. */
async function verifyApiKey(context: ActionContext): Promise<ActionResult> {
  let apiKey = "";
  try {
    apiKey = (await context.secrets.get("apiKey"))?.trim() ?? "";
    if (!apiKey)
      return {
        ok: false,
        code: "missing_api_key",
        message: "API Key is empty",
      };
    const response = await keyedFetch(
      context,
      `${baseUrl}/${encodeURIComponent(searchTool)}/definition?format=mcp`,
      apiKey,
      { method: "GET", timeoutMs: 15000 },
    );
    if (response.status === 200) return { ok: true };
    let data: unknown;
    try {
      data = JSON.parse(response.body);
    } catch {
      /* Fall back to the raw body below. */
    }
    return {
      ok: false,
      code:
        response.status === 401 || response.status === 403
          ? "unauthorized"
          : "http_error",
      message: `AI/ML API returned HTTP ${response.status}: ${redact(
        object(data) ? errorMessage(data, response.status) : response.body,
        apiKey,
      ).slice(0, 1024)}`,
    };
  } catch (error) {
    return {
      ok: false,
      code:
        object(error) && typeof error.code === "string"
          ? error.code
          : "request_failed",
      message: redact(
        error instanceof Error ? error.message : String(error),
        apiKey,
      ),
    };
  }
}

export function apply(setup: PluginSetup): void {
  setup.settings.registerAction("verifyApiKey", verifyApiKey);
  setup.tools.register({
    ...definitions.AimlapiSearch,
    display: { summaryArg: "query", result: "items", resultPath: "results" },
    handler: async (input, context) => {
      const invalid = validateSearch(input);
      if (invalid) return failure("invalid_argument", invalid);
      const query = input.query as string;
      return run(
        context,
        searchTool,
        {
          query,
          numResults: (input.max_results as number | undefined) ?? 10,
          ...(input.site !== undefined
            ? { includeDomains: [input.site as string] }
            : {}),
          ...(input.freshness !== undefined
            ? { freshness: input.freshness }
            : {}),
        },
        searchResult(query),
      );
    },
  });
  setup.tools.register({
    ...definitions.AimlapiFetch,
    display: { summaryArg: "url", result: "text", resultPath: "content" },
    handler: async (input, context) =>
      validUrl(input.url)
        ? run(
            context,
            fetchTool,
            { url: input.url },
            fetchResult(input.url as string),
          )
        : failure(
            "invalid_argument",
            "url must be an HTTP(S) URL with a host, no credentials, and at most 8192 Unicode characters",
          ),
  });
}
