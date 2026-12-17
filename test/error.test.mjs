import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createToolFixFetch } from "../src/provider.mjs";
import { classifyUpstreamError, parseUpstreamError, parseRetryAfterMs, backoffMs } from "../src/fix.mjs";

const sse = (event, obj) => `event: ${event}\ndata: ${JSON.stringify(obj)}\n\n`;
const toolList = [{ name: "run_code", description: "x", input_schema: { type: "object", properties: {} } }];
const reqBody = (extra = {}) => JSON.stringify({ model: "m", max_tokens: 64, stream: true, tools: toolList, messages: [{ role: "user", content: "读我的文件" }], ...extra });

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try { return await fn(port); } finally { server.close(); }
}

test("classifyUpstreamError: 429/529/5xx retryable, context/auth fatal", () => {
  assert.equal(classifyUpstreamError({ type: "rate_limit_error", status: 429 }).retryable, true);
  assert.equal(classifyUpstreamError({ type: "overloaded_error", status: 529 }).retryable, true);
  assert.equal(classifyUpstreamError({ type: "api_error", status: 503 }).retryable, true);
  assert.equal(classifyUpstreamError({ type: "invalid_request_error", message: "prompt is too long: 300000 tokens", status: 400 }).retryable, false);
  assert.equal(classifyUpstreamError({ type: "authentication_error", status: 401 }).retryable, false);
  assert.equal(classifyUpstreamError({ type: "http_503", message: "no available channel for model", status: 503 }).retryable, false, "没有可用渠道不该重试");
});

test("classifyUpstreamError handles status-less stream error events", () => {
  assert.equal(classifyUpstreamError({ type: "error", message: "Upstream request failed." }).retryable, true);
  assert.equal(classifyUpstreamError({ type: "api_error", message: "Upstream request failed." }).retryable, true);
  assert.equal(classifyUpstreamError({ type: "invalid_request_error", message: "bad schema" }).retryable, false);
  assert.equal(parseUpstreamError('{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', 200).retryable, true);
  assert.equal(parseUpstreamError('{"error":{"type":"authentication_error","message":"bad key"}}', 401).retryable, false);
});

test("parseRetryAfterMs + backoffMs", () => {
  assert.equal(parseRetryAfterMs("2"), 2000);
  assert.equal(parseRetryAfterMs("retry after 20s"), 20000);
  assert.equal(parseRetryAfterMs(""), 0);
  const b = backoffMs(0, 700, 8000);
  assert.ok(b >= 525 && b <= 875, "first backoff within jitter band, got " + b);
  assert.ok(backoffMs(9, 700, 8000) <= 10000);
});

test("upstream error event triggers backoff retry with UNCHANGED body, then gives up with the error text", async () => {
  const bodies = [];
  await withServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      bodies.push(JSON.parse(raw));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sse("message_start", { type: "message_start", message: { id: "x", role: "assistant", content: [] } }));
      res.write(sse("error", { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }));
      res.end();
    });
  }, async (port) => {
    const f = createToolFixFetch({ holdMs: 4000, maxErrorRetries: 1, errorBaseMs: 60, debugLog: false, statsFile: false }, () => {});
    const started = Date.now();
    const res = await f("http://127.0.0.1:" + port + "/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: reqBody() });
    const txt = await res.text();
    assert.equal(bodies.length, 2, "上游错误被退避重试一次");
    assert.equal(bodies[0].tool_choice, undefined);
    assert.equal(bodies[1].tool_choice, undefined, "错误重试不改 tool_choice");
    assert.equal(bodies[1].messages[0].content, bodies[0].messages[0].content, "错误重试不给用户消息加提示");
    assert.ok(Date.now() - started >= 40, "确实等待过退避");
    assert.equal(res.status, 200);
    assert.match(txt, /overloaded/i, "客户端仍能看到上游错误");
    assert.equal(txt.includes("tool_use"), false);
  });
});

test("error retry that succeeds is passed through as a normal stream", async () => {
  let n = 0;
  await withServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      n++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (n === 1) {
        res.write(sse("error", { type: "error", error: { type: "overloaded_error", message: "busy" } }));
        return res.end();
      }
      res.write(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "这是一段足够长的正常回答文本。" } }));
      res.write(sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } }));
      res.write(sse("message_stop", { type: "message_stop" }));
      res.end();
    });
  }, async (port) => {
    const f = createToolFixFetch({ holdMs: 4000, maxErrorRetries: 2, errorBaseMs: 50, debugLog: false, statsFile: false }, () => {});
    const res = await f("http://127.0.0.1:" + port + "/v1/messages", { method: "POST", body: reqBody() });
    const txt = await res.text();
    assert.equal(n, 2);
    assert.match(txt, /正常回答文本/);
    assert.equal(txt.includes("overloaded"), false);
  });
});

test("429 with Retry-After is honoured before the retry", async () => {
  let n = 0;
  await withServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      n++;
      res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
      res.end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow down" } }));
    });
  }, async (port) => {
    const f = createToolFixFetch({ holdMs: 4000, maxErrorRetries: 1, errorBaseMs: 30, debugLog: false, statsFile: false }, () => {});
    const started = Date.now();
    const res = await f("http://127.0.0.1:" + port + "/v1/messages", { method: "POST", body: reqBody() });
    const txt = await res.text();
    const waited = Date.now() - started;
    assert.equal(n, 2, "429 也重试");
    assert.ok(waited >= 1000, "尊重 Retry-After: 1，实际等待 " + waited + "ms");
    assert.equal(res.status, 429, "重试用尽后状态码原样透出");
    assert.match(txt, /slow down|rate_limit/);
  });
});

test("forced tool retry hitting a hard 5xx exposes the error instead of an empty 200", async () => {
  let n = 0;
  await withServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      n++;
      if (n === 1) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(sse("message_start", { type: "message_start", message: { id: "x", role: "assistant", content: [] } }));
        res.write(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "我无法访问你的文件系统，没有工具可以调用。" } }));
        res.write(sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } }));
        res.write(sse("message_stop", { type: "message_stop" }));
        return res.end();
      }
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "still overloaded" } }));
    });
  }, async (port) => {
    const f = createToolFixFetch({ holdMs: 4000, maxErrorRetries: 0, debugLog: false, statsFile: false }, () => {});
    const res = await f("http://127.0.0.1:" + port + "/v1/messages", { method: "POST", body: reqBody() });
    const txt = await res.text();
    assert.equal(n, 2, "先拒绝回答 -> 强制工具重试一次");
    assert.equal(res.status, 503, "透出上游 5xx 而不是 200");
    assert.ok(txt.length > 0, "不再返回空 body");
    assert.match(txt, /still overloaded/);
  });
});

test("refusal text still triggers the forced-tool repair (regression)", async () => {
  let n = 0, forced = 0;
  await withServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      n++;
      const body = JSON.parse(raw);
      if (body.tool_choice) forced++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (!body.tool_choice) {
        res.write(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "我无法访问你的文件系统，也没有工具可以调用。" } }));
        res.write(sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } }));
      } else {
        res.write(sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "run_code", input: {} } }));
        res.write(sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" } }));
      }
      res.write(sse("message_stop", { type: "message_stop" }));
      res.end();
    });
  }, async (port) => {
    const f = createToolFixFetch({ holdMs: 4000, maxErrorRetries: 0, debugLog: false, statsFile: false }, () => {});
    const res = await f("http://127.0.0.1:" + port + "/v1/messages", { method: "POST", body: reqBody() });
    const txt = await res.text();
    assert.equal(n, 2);
    assert.equal(forced, 1);
    assert.equal(txt.includes("tool_use"), true);
  });
});

test("grace window: error arriving shortly after the first text still triggers a clean whole-request retry", async () => {
  let n = 0;
  await withServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      n++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (n === 1) {
        res.write(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "我先检查一下文件系统里的内容，然后再回答你。" } }));
        setTimeout(() => {
          res.write(sse("error", { type: "error", error: { type: "api_error", message: "upstream exploded" } }));
          res.end();
        }, 300);
        return;
      }
      res.write(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "这是重试之后的干净回答。" } }));
      res.write(sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } }));
      res.write(sse("message_stop", { type: "message_stop" }));
      res.end();
    });
  }, async (port) => {
    const f = createToolFixFetch({ holdMs: 5000, graceMs: 800, maxErrorRetries: 2, errorBaseMs: 40, debugLog: false, statsFile: false }, () => {});
    const res = await f("http://127.0.0.1:" + port + "/v1/messages", { method: "POST", body: reqBody() });
    const txt = await res.text();
    assert.equal(n, 2, "文本先到 + 300ms 后上游报错，仍应整体重试一次");
    assert.match(txt, /重试之后的干净回答/);
    assert.equal(txt.includes("upstream exploded"), false, "出错的半截回复不会漏给客户端");
  });
});

test("grace window does not delay a normal stream: message_stop passes immediately", async () => {
  await withServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "正常的完整回答，足够长。" } }));
      res.write(sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } }));
      res.write(sse("message_stop", { type: "message_stop" }));
      res.end();
    });
  }, async (port) => {
    const f = createToolFixFetch({ holdMs: 5000, graceMs: 5000, debugLog: false, statsFile: false }, () => {});
    const started = Date.now();
    const res = await f("http://127.0.0.1:" + port + "/v1/messages", { method: "POST", body: reqBody() });
    const txt = await res.text();
    const ms = Date.now() - started;
    assert.ok(ms < 1500, "收到 message_stop 立即放行，实际 " + ms + "ms");
    assert.match(txt, /正常的完整回答/);
  });
});


test("error retry keeps the forced-tool body when the forced retry itself errors", async () => {
  const bodies = [];
  let n = 0;
  await withServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      n++;
      bodies.push(JSON.parse(raw));
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (n === 1) {
        res.write(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "我无法访问你的文件系统，也没有工具可以调用。" } }));
        res.write(sse("message_stop", { type: "message_stop" }));
      } else if (n === 2) {
        res.write(sse("error", { type: "error", error: { type: "overloaded_error", message: "busy" } }));
      } else {
        res.write(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "工具现在可以用了，继续执行。" } }));
        res.write(sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } }));
        res.write(sse("message_stop", { type: "message_stop" }));
      }
      res.end();
    });
  }, async (port) => {
    const f = createToolFixFetch({ holdMs: 4000, maxErrorRetries: 1, errorBaseMs: 20, debugLog: false, statsFile: false }, () => {});
    const res = await f("http://127.0.0.1:" + port + "/v1/messages", { method: "POST", body: reqBody() });
    const txt = await res.text();
    assert.equal(bodies.length, 3);
    assert.equal(bodies[0].tool_choice, undefined);
    assert.deepEqual(bodies[1].tool_choice, { type: "tool", name: "run_code" });
    assert.deepEqual(bodies[2].tool_choice, bodies[1].tool_choice, "错误重试必须重发当前（强制工具）请求体");
    assert.deepEqual(bodies[2].messages, bodies[1].messages, "错误重试不能退回原始请求体");
    assert.match(txt, /工具现在可以用了/);
  });
});

test("non-stream 5xx retries up to maxErrorRetries and then succeeds", async () => {
  let n = 0;
  await withServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      n++;
      if (n <= 2) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "busy" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: [{ type: "text", text: "finally ok" }], stop_reason: "end_turn" }));
    });
  }, async (port) => {
    const f = createToolFixFetch({ maxErrorRetries: 2, errorBaseMs: 20, holdMs: 1000, debugLog: false, statsFile: false }, () => {});
    const res = await f("http://127.0.0.1:" + port + "/v1/messages", { method: "POST", body: reqBody({ stream: false }) });
    const txt = await res.text();
    assert.equal(n, 3, "503 两次后第三次成功");
    assert.equal(res.status, 200);
    assert.match(txt, /finally ok/);
  });
});

test("non-stream forced-tool retry failure exposes the upstream error instead of an empty 200", async () => {
  let n = 0;
  await withServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      n++;
      if (n === 1) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ content: [{ type: "text", text: "我无法访问你的文件系统，也没有工具可以调用。" }], stop_reason: "end_turn" }));
        return;
      }
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "still overloaded" } }));
    });
  }, async (port) => {
    const f = createToolFixFetch({ maxRetries: 1, maxErrorRetries: 0, holdMs: 1000, debugLog: false, statsFile: false }, () => {});
    const res = await f("http://127.0.0.1:" + port + "/v1/messages", { method: "POST", body: reqBody({ stream: false }) });
    const txt = await res.text();
    assert.equal(n, 2);
    assert.equal(res.status, 503);
    assert.match(txt, /still overloaded/);
  });
});
