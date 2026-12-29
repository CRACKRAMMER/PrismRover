import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { once } from "node:events";

export interface RecordedLlmRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
  timestamp: number;
}

export type FakeLlmStep =
  | {
      kind: "json";
      waitBeforeReply?: Promise<void>;
      body: Record<string, unknown>;
      status?: number;
      headers?: Record<string, string>;
    }
  | {
      kind: "sse_text";
      chunks: string[];
      chunkDelayMs?: number;
      waitBeforeFinish?: Promise<void>;
      promptTokens?: number;
      completionTokens?: number;
    }
  | {
      kind: "sse_tool_call";
      waitBeforeEmit?: Promise<void>;
      id?: string;
      name: string;
      args: Record<string, unknown>;
      preface?: string;
    }
  | {
      kind: "rate_limit_429";
      retryAfterSec?: number;
      message?: string;
    };

export interface FakeLlmServer {
  readonly baseUrl: string;
  readonly port: number;
  readonly requests: RecordedLlmRequest[];
  enqueue(...steps: FakeLlmStep[]): void;
  setHandler(fn: (req: RecordedLlmRequest) => FakeLlmStep): void;
  resetRequests(): void;
  close(): Promise<void>;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) {
    chunks.push(typeof c === "string" ? Buffer.from(c) : c);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

async function writeStep(res: ServerResponse, step: FakeLlmStep, streamRequested: boolean): Promise<void> {
  if (step.kind === "json") {
    if (step.waitBeforeReply) await step.waitBeforeReply;
    res.writeHead(step.status ?? 200, { "Content-Type": "application/json", ...step.headers });
    res.end(JSON.stringify(step.body));
    return;
  }
  if (step.kind === "rate_limit_429") {
    const retrySec = step.retryAfterSec ?? 45;
    const msg = step.message ?? "Rate limit exceeded on local Fake LLM fixture";
    res.writeHead(429, {
      "Content-Type": "application/json",
      "Retry-After": String(retrySec),
    });
    res.end(
      JSON.stringify({
        error: {
          type: "rate_limit_error",
          code: "rate_limit_exceeded",
          message: msg,
        },
      }),
    );
    return;
  }

  if (step.kind === "sse_tool_call") {
    await step.waitBeforeEmit;
    const callId = step.id ?? "call_fake_1";
    const argStr = JSON.stringify(step.args);
    if (!streamRequested) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-fake-tool",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: step.preface ?? "",
                tool_calls: [
                  {
                    id: callId,
                    type: "function",
                    function: { name: step.name, arguments: argStr },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 24, completion_tokens: 16 },
        }),
      );
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    if (step.preface) {
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-fake-tool",
          choices: [{ index: 0, delta: { role: "assistant", content: step.preface } }],
        })}\n\n`,
      );
    }
    const splitAt = Math.max(1, Math.floor(argStr.length / 2));
    const part1 = argStr.slice(0, splitAt);
    const part2 = argStr.slice(splitAt);
    res.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-fake-tool",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: callId,
                  type: "function",
                  function: { name: step.name, arguments: part1 },
                },
              ],
            },
          },
        ],
      })}\n\n`,
    );
    if (part2) {
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-fake-tool",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    function: { arguments: part2 },
                  },
                ],
              },
            },
          ],
        })}\n\n`,
      );
    }
    res.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-fake-tool",
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 24, completion_tokens: 16 },
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  // sse_text
  const fullText = step.chunks.join("");
  if (!streamRequested) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: "chatcmpl-fake-text",
        object: "chat.completion",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content: fullText },
          },
        ],
        usage: {
          prompt_tokens: step.promptTokens ?? 20,
          completion_tokens: step.completionTokens ?? 14,
        },
      }),
    );
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  for (let i = 0; i < step.chunks.length; i++) {
    const chunk = step.chunks[i];
    const frame = Buffer.from(
      `data: ${JSON.stringify({
        id: "chatcmpl-fake-text",
        choices: [
          {
            index: 0,
            delta: i === 0 ? { role: "assistant", content: chunk } : { content: chunk },
          },
        ],
      })}\n\n`,
    );
    // Force a transport boundary inside each multi-byte scalar.
    let start = 0;
    for (let j=0; j<frame.length; j++) {
      if (frame[j] >= 0xc0) {
        res.write(frame.subarray(start,j+1));
        start=j+1;
        await new Promise(resolve=>setTimeout(resolve,8));
      }
    }
    res.write(frame.subarray(start));
    if (step.chunkDelayMs && i + 1 < step.chunks.length) {
      await new Promise((r) => setTimeout(r, step.chunkDelayMs));
    }
    if (i === 0 && step.waitBeforeFinish) {
      await step.waitBeforeFinish;
    }
  }
  res.write(
    `data: ${JSON.stringify({
      id: "chatcmpl-fake-text",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: {
        prompt_tokens: step.promptTokens ?? 20,
        completion_tokens: step.completionTokens ?? 14,
      },
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

export async function startFakeLlmServer(): Promise<FakeLlmServer> {
  const requests: RecordedLlmRequest[] = [];
  const queue: FakeLlmStep[] = [];
  let customHandler: ((req: RecordedLlmRequest) => FakeLlmStep) | null = null;

  const server: Server = createServer(async (req, res) => {
    try {
      const url = req.url ?? "/";
      if (req.method === "GET" && url.startsWith("/capture/")) {
        requests.push({ method: req.method, url, headers: req.headers, body: {}, timestamp: Date.now() });
        res.writeHead(403);
        res.end();
        return;
      }
      if (req.method === "GET" && (url === "/v1/models" || url === "/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [{ id: "fake-e2e-model", object: "model", owned_by: "prism-e2e" }],
          }),
        );
        return;
      }

      if (req.method === "POST" && ["/chat/completions", "/messages", ":generateContent"].some(part => url.includes(part))) {
        const body = await readJsonBody(req);
        const rec: RecordedLlmRequest = {
          method: req.method,
          url,
          headers: req.headers,
          body,
          timestamp: Date.now(),
        };
        requests.push(rec);

        let step: FakeLlmStep;
        if (queue.length > 0) {
          step = queue.shift()!;
        } else if (customHandler) {
          step = customHandler(rec);
        } else {
          const messages = Array.isArray(body.messages)
            ? (body.messages as Array<{ role?: string; content?: string }>)
            : [];
          const last = messages[messages.length - 1];
          step = {
            kind: "sse_text",
            chunks: [
              "FAKE_LLM_ACK: ",
              String(last?.content ?? "").slice(0, 120),
            ],
          };
        }

        await writeStep(res, step, body.stream === true);
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `unexpected route ${req.method} ${url}` }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: String(err) }));
    }
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("FakeLlmServer failed to bind");
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    port: addr.port,
    requests,
    enqueue(...steps: FakeLlmStep[]) {
      queue.push(...steps);
    },
    setHandler(fn) {
      customHandler = fn;
    },
    resetRequests() {
      requests.length = 0;
    },
    close() {
      // A failed assertion before a stream gate is released must not mask the
      // original failure by waiting on an outstanding keep-alive response.
      return new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections();
      });
    },
  };
}
