import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";

const DEFAULT_MODEL = process.env.OLLAMA_DEFAULT_MODEL?.trim() || "qwen3:8b";
const OLLAMA_HOST = (process.env.OLLAMA_HOST?.trim() || "http://127.0.0.1:11434").replace(/\/+$/, "");
const HOST = process.env.HOST?.trim() || "0.0.0.0";
const PORT = Number.parseInt(process.env.PORT ?? "8000", 10) || 8000;

const WEB_SEARCH_HINTS =
  /\b(today|now|current|currently|latest|recent|news|weather|price|score|stock|who is|what is|when did|how much|look up|search|find online|internet|website|online|live|happening|update|waelio\.com|webmd|health|medical|symptom|symptoms|disease|treatment|diagnosis|medicine|drug|drugs|doctor|pain|sleep|diabetes|cancer|allergy|allergies)\b/i;
const URL_PATTERN = /https?:\/\/[^\s<>"']+/gi;
const ALLOWED_FETCH_HOSTS = ["webmd.com", "waelio.com"] as const;
const SMALL_TALK = /^(hi|hello|hey|thanks|thank you|ok|okay|bye|good morning|good night)\b/i;
const SESSION_PATH_PATTERN = /^\/apps\/[^/]+\/users\/[^/]+\/sessions\/?$/;

interface OllamaTagModel {
  name?: string;
  model?: string;
}

interface OllamaTagsResponse {
  models?: OllamaTagModel[];
}

interface OllamaToolCall {
  function?: {
    name?: string;
    arguments?: Record<string, unknown> | string;
  };
}

interface OllamaMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
  tool_calls?: OllamaToolCall[];
}

interface OllamaChatResponse {
  message?: OllamaMessage;
}

interface RunSseBody {
  new_message?: {
    parts?: Array<{ text?: string }>;
  };
  model?: string;
}

function resolveKnowledgeDir(): string {
  const configured = process.env.KNOWLEDGE_DIR?.trim();
  if (configured) {
    return path.resolve(configured);
  }

  const fromCwd = path.resolve(process.cwd(), "knowledge");
  if (existsSync(fromCwd)) {
    return fromCwd;
  }

  return path.resolve(import.meta.dirname, "../../knowledge");
}

async function readKnowledgeFiles(): Promise<Record<string, string>> {
  const dir = resolveKnowledgeDir();
  const files: Record<string, string> = {};

  if (!existsSync(dir)) {
    return files;
  }

  try {
    const entries = await readdir(dir);
    for (const filename of entries) {
      if (!filename.endsWith(".md")) {
        continue;
      }
      try {
        files[filename] = await readFile(path.join(dir, filename), "utf8");
      } catch {
        // Ignore unreadable files.
      }
    }
  } catch {
    // Ignore directory read errors.
  }

  return files;
}

async function loadKnowledgeContext(): Promise<string> {
  const files = await readKnowledgeFiles();
  return Object.entries(files)
    .map(([filename, content]) => `\n--- ${filename} ---\n${content}\n`)
    .join("");
}

function needsWebSearch(text: string): boolean {
  const prompt = text.trim();
  if (prompt.length < 4) {
    return false;
  }
  if (SMALL_TALK.test(prompt)) {
    return false;
  }
  return WEB_SEARCH_HINTS.test(prompt) || prompt.includes("?");
}

function parseToolArguments(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function stripHtml(value: string): string {
  return value.replace(/<[^>]+>/g, "");
}

function decodeHtmlEntities(value: string): string {
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
  };

  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith("#x")) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (lower.startsWith("#")) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return named[lower] ?? match;
  });
}

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, "");
}

function isAllowedFetchUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
      return false;
    }
    const host = normalizeHost(parsed.hostname);
    return ALLOWED_FETCH_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
  } catch {
    return false;
  }
}

function extractUrls(text: string): string[] {
  return text.match(URL_PATTERN) ?? [];
}

function htmlToText(page: string, limit = 4000): string {
  const cleaned = page.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ");
  const text = decodeHtmlEntities(stripHtml(cleaned)).replace(/\s+/g, " ").trim();
  return text.slice(0, limit);
}

async function fetchAllowedUrl(url: string): Promise<string> {
  if (!isAllowedFetchUrl(url)) {
    return `Fetching is not allowed for ${url}.`;
  }

  try {
    const response = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(15_000),
    });
    const page = await response.text();
    const text = htmlToText(page);
    if (!text) {
      return `Fetched ${url} but no readable text was found.`;
    }
    return `Fetched ${url}:\n${text}`;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return `Failed to fetch ${url}: ${message}`;
  }
}

async function webSearch(query: string): Promise<string> {
  try {
    const response = await fetch("https://html.duckduckgo.com/html/", {
      method: "POST",
      headers: {
        "User-Agent": "Mozilla/5.0",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ q: query }).toString(),
      signal: AbortSignal.timeout(15_000),
    });

    const page = await response.text();
    const links = [...page.matchAll(/class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)];
    const snippets = [
      ...page.matchAll(/class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|td|div)>/g),
    ];

    const lines = links.slice(0, 5).map((match, index) => {
      const cleanHref = decodeHtmlEntities(match[1] ?? "");
      const cleanTitle = stripHtml(decodeHtmlEntities(match[2] ?? "")).trim();
      const rawSnippet = snippets[index]?.[1];
      const snippet = rawSnippet ? stripHtml(decodeHtmlEntities(rawSnippet)).trim() : "";
      return snippet
        ? `${index + 1}. ${cleanTitle}\n${cleanHref}\n${snippet}`
        : `${index + 1}. ${cleanTitle}\n${cleanHref}`;
    });

    if (lines.length === 0) {
      return "No web results were found for that query.";
    }

    return lines.join("\n\n");
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return `Search failed: ${message}`;
  }
}

async function gatherWebContext(
  userText: string,
): Promise<{ searchContext: string | null; statusMessages: string[] }> {
  const parts: string[] = [];
  const statusMessages: string[] = [];
  const urls = extractUrls(userText);

  for (const url of urls) {
    if (isAllowedFetchUrl(url)) {
      statusMessages.push(`*🌐 Fetching:* \`${url}\``);
      parts.push(await fetchAllowedUrl(url));
    }
  }

  if (userText.toLowerCase().includes("webmd") && !urls.some((url) => url.includes("webmd.com"))) {
    const webmdUrl = "https://www.webmd.com/";
    statusMessages.push(`*🌐 Fetching:* \`${webmdUrl}\``);
    parts.push(await fetchAllowedUrl(webmdUrl));
  }

  const query = userText.trim();
  if (needsWebSearch(query)) {
    statusMessages.push(`*🔍 Searching the web for:* \`${query}\``);
    parts.push(await webSearch(query));
  }

  return {
    searchContext: parts.length > 0 ? parts.join("\n\n") : null,
    statusMessages,
  };
}

async function buildSystemPrompt(): Promise<string> {
  const knowledge = await loadKnowledgeContext();
  return (
    "You are Waelio's personal AI agent with live internet search.\n" +
    "When web search results are provided, use them and cite what you found.\n" +
    "Never say you lack internet access when search results are included.\n" +
    "For medical or health content from WebMD, summarize carefully and remind the " +
    "user that WebMD is general information only, not medical advice.\n" +
    "Use the following personal knowledge base about Waelio when relevant:\n" +
    `${knowledge}\n`
  );
}

function buildUserMessage(userText: string, searchContext: string | null): string {
  if (!searchContext) {
    return userText;
  }
  return (
    `${userText}\n\n` +
    "[Live web search results]\n" +
    `${searchContext}\n\n` +
    "Answer using the live web search results above when they are relevant."
  );
}

const WEB_SEARCH_TOOL = {
  type: "function",
  function: {
    name: "web_search",
    description:
      "Search the web for current events, news, or fresh information not in your knowledge base.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "The exact search query to look up",
        },
      },
      required: ["query"],
    },
  },
} as const;

function applyCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  res.setHeader("Access-Control-Allow-Origin", origin ?? "*");
  if (origin) {
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Credentials", "true");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    req.headers["access-control-request-headers"] ?? "Content-Type, ngrok-skip-browser-warning",
  );
}

function sendJson(req: IncomingMessage, res: ServerResponse, status: number, payload: unknown): void {
  applyCorsHeaders(req, res);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function writeSseEvent(res: ServerResponse, payload: unknown): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    return {} as T;
  }
  return JSON.parse(text) as T;
}

async function handleModels(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const response = await fetch(`${OLLAMA_HOST}/api/tags`);
    if (!response.ok) {
      throw new Error(`Ollama returned HTTP ${response.status}`);
    }
    const payload = (await response.json()) as OllamaTagsResponse;
    const models = (payload.models ?? [])
      .map((entry) => entry.model ?? entry.name ?? "")
      .filter((name) => name.length > 0);
    sendJson(req, res, 200, { models, default: DEFAULT_MODEL });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    sendJson(req, res, 200, { models: [], default: DEFAULT_MODEL, error: message });
  }
}

async function handleRunSse(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body: RunSseBody;
  try {
    body = await readJsonBody<RunSseBody>(req);
  } catch {
    sendJson(req, res, 400, { error: "Invalid JSON request body." });
    return;
  }

  const parts = body.new_message?.parts ?? [];
  const userText = parts
    .map((part) => part.text ?? "")
    .join("\n")
    .trim();
  const model = body.model?.trim() || DEFAULT_MODEL;

  applyCorsHeaders(req, res);
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  try {
    const { searchContext, statusMessages } = await gatherWebContext(userText);

    for (const status of statusMessages) {
      writeSseEvent(res, { content: { parts: [{ text: `\n${status}\n\n` }] } });
    }

    const messages: OllamaMessage[] = [
      { role: "system", content: await buildSystemPrompt() },
      { role: "user", content: buildUserMessage(userText, searchContext) },
    ];

    const initialResponse = await fetch(`${OLLAMA_HOST}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages,
        tools: [WEB_SEARCH_TOOL],
        stream: false,
      }),
    });

    if (!initialResponse.ok) {
      const errorBody = await initialResponse.text();
      throw new Error(`HTTP ${initialResponse.status}: ${errorBody.slice(0, 300)}`);
    }

    const initialData = (await initialResponse.json()) as OllamaChatResponse;
    const assistantMsg = initialData.message;
    const toolCalls = assistantMsg?.tool_calls ?? [];

    if (assistantMsg && toolCalls.length > 0) {
      messages.push(assistantMsg);

      for (const tool of toolCalls) {
        if (tool.function?.name === "web_search") {
          const args = parseToolArguments(tool.function.arguments);
          const query = typeof args.query === "string" ? args.query.trim() : "";
          if (query) {
            writeSseEvent(res, {
              content: { parts: [{ text: `\n*🔍 Searching the web for:* \`${query}\`\n\n` }] },
            });
            const searchRes = await webSearch(query);
            messages.push({
              role: "tool",
              content: searchRes,
              name: "web_search",
            });
          }
        }
      }

      const streamResponse = await fetch(`${OLLAMA_HOST}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          messages,
          stream: true,
        }),
      });

      if (!streamResponse.ok) {
        const errorBody = await streamResponse.text();
        throw new Error(`HTTP ${streamResponse.status}: ${errorBody.slice(0, 300)}`);
      }

      if (streamResponse.body) {
        const reader = streamResponse.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) {
              continue;
            }
            try {
              const chunk = JSON.parse(trimmed) as OllamaChatResponse;
              const content = chunk.message?.content ?? "";
              if (content) {
                writeSseEvent(res, { content: { parts: [{ text: content }] } });
              }
            } catch {
              // Ignore malformed NDJSON chunks.
            }
          }
        }

        const remaining = buffer.trim();
        if (remaining) {
          try {
            const chunk = JSON.parse(remaining) as OllamaChatResponse;
            const content = chunk.message?.content ?? "";
            if (content) {
              writeSseEvent(res, { content: { parts: [{ text: content }] } });
            }
          } catch {
            // Ignore malformed trailing chunk.
          }
        }
      }
    } else {
      const content = assistantMsg?.content ?? "";
      if (content) {
        writeSseEvent(res, { content: { parts: [{ text: content }] } });
      }
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    writeSseEvent(res, {
      error: `Ollama error (${model}): ${message}. Make sure Ollama is running and the model is pulled!`,
    });
  } finally {
    res.end();
  }
}

const server = createServer(async (req, res) => {
  const method = req.method ?? "GET";
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  if (method === "OPTIONS") {
    applyCorsHeaders(req, res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (method === "GET" && url.pathname === "/") {
    sendJson(req, res, 200, {
      status: "online",
      message: `Agent API is running on port ${PORT}! Paste this URL into your frontend.`,
    });
    return;
  }

  if (method === "GET" && url.pathname === "/health") {
    sendJson(req, res, 200, { status: "ok" });
    return;
  }

  if (method === "GET" && url.pathname === "/models") {
    await handleModels(req, res);
    return;
  }

  if (method === "GET" && url.pathname === "/knowledge") {
    sendJson(req, res, 200, { files: await readKnowledgeFiles() });
    return;
  }

  if (method === "POST" && SESSION_PATH_PATTERN.test(url.pathname)) {
    sendJson(req, res, 200, { id: `session-${randomUUID()}` });
    return;
  }

  if (method === "POST" && url.pathname === "/run_sse") {
    await handleRunSse(req, res);
    return;
  }

  sendJson(req, res, 404, { error: "Not found." });
});

server.listen(PORT, HOST, () => {
  console.log(`@waelio/agent-server listening on http://${HOST}:${PORT}`);
});
