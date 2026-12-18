import test from "node:test";
import assert from "node:assert/strict";
import { pickTool, parseSse, parseOpenAiSse, shouldForce, buildRetryBody, normalizeModels, trimImages, isRefusal, withDefaultEffort, getEffort } from "../src/fix.mjs";
import { createAwsQuickFixHooks } from "../src/provider.mjs";

test("pickTool prefers an action tool", () => {
  const tools = [{ name: "chief_board" }, { name: "run_code" }, { name: "read" }];
  assert.equal(pickTool(tools), "run_code");
  assert.equal(pickTool([{ name: "zeta" }]), "zeta");
  assert.equal(pickTool([]), null);
});

test("pickTool prioritizes Windows fl_bash", () => {
  assert.equal(pickTool([{ name: "tool_list" }, { name: "fl_bash" }, { name: "run_code" }]), "fl_bash");
  assert.equal(pickTool([{ name: "run_code" }, { name: "fl_bash" }]), "fl_bash");
  assert.equal(pickTool([{ name: "fl_bash" }]), "fl_bash");
});

test("parseSse sees a tool_use block", () => {
  const sse = [
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","name":"read_file"}}',
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}',
  ].join("\n\n");
  const info = parseSse(sse);
  assert.equal(info.hasToolUse, true);
  assert.equal(info.stopReason, "tool_use");
  assert.equal(shouldForce(info, { tools: [{}] }), false);
});

test("refusal text with tools triggers force, plain answer does not", () => {
  const refusal = 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"我没法按你要求去网上搜"}}\n\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}';
  const info = parseSse(refusal);
  assert.equal(shouldForce(info, { tools: [{ name: "run_code" }] }), true);
  const answer = 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"今天天气很好，适合出门。"}}\n\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}';
  assert.equal(shouldForce(parseSse(answer), { tools: [{ name: "run_code" }] }), false);
  assert.equal(shouldForce(parseSse(answer), { tools: [] }), false);
});

test("openai sse tool_calls and refusal finish reason", () => {
  const tool = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"run_code"}}]},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]';
  const ti = parseOpenAiSse(tool);
  assert.equal(ti.hasToolUse, true);
  assert.equal(ti.stopReason, "tool_use");
  assert.equal(shouldForce(ti, { tools: [{ name: "run_code" }] }), false);
  const ref = 'data: {"choices":[{"delta":{"content":"I cannot access your computer."},"finish_reason":"stop"}]}\n\ndata: [DONE]';
  const ri = parseOpenAiSse(ref);
  assert.equal(shouldForce(ri, { tools: [{ name: "run_code" }] }), true);
});

test("buildRetryBody forces tool in both protocols and nudges", () => {
  const body = { tools: [{ name: "run_code" }], messages: [{ role: "user", content: "你好" }], system: "x" };
  const a = buildRetryBody(body, "run_code");
  assert.deepEqual(a.tool_choice, { type: "tool", name: "run_code" });
  assert.match(a.messages[0].content, /run_code/);
  assert.equal(body.tool_choice, undefined, "原始请求体不被改写");
  const o = buildRetryBody(body, "run_code", { protocol: "openai" });
  assert.deepEqual(o.tool_choice, { type: "function", function: { name: "run_code" } });
});

test("default effort fills missing tier with high", () => {
  const bare = { model: "claude-sonnet-5-5", messages: [], tools: [{}] };
  const d = withDefaultEffort(bare, "high");
  assert.equal(d.changed, true);
  assert.equal(getEffort(d.body), "high");
  assert.equal(getEffort(bare), null, "原始请求体不被改写");
  const kept = withDefaultEffort({ output_config: { effort: "low" } }, "high");
  assert.equal(kept.changed, false);
  assert.equal(getEffort(kept.body), "low");
  assert.equal(withDefaultEffort(bare, "").changed, false);
});

test("default model outputs are 128K for opus and 64K for sonnet", () => {
  const byId = Object.fromEntries(normalizeModels(undefined).map((m) => [m.id, m.output]));
  assert.equal(byId["claude-opus-5-5"], 128000);
  assert.equal(byId["claude-sonnet-5-5"], 65536);
});

test("normalizeModels accepts strings and objects", () => {
  assert.equal(normalizeModels(undefined).length, 2);
  assert.equal(normalizeModels("a,b").map((m) => m.id).join(","), "a,b");
  const m = normalizeModels([{ id: "x", name: "X", context: 123, output: 45 }])[0];
  assert.equal(m.context, 123);
  assert.equal(m.id, "x");
});


test("models declare image input", async () => {
  const hooks = createAwsQuickFixHooks({}, { baseURL: "https://llmhub.uk", apiKey: "sk-test" });
  const cfg = {};
  await hooks.config(cfg);
  const m = cfg.provider["aws-quick-fix"].models["claude-opus-5-5"];
  assert.equal(m.attachment, true);
  assert.deepEqual(m.modalities.input, ["text", "image"]);
  const models = await hooks.provider.models({}, { auth: { baseURL: "https://llmhub.uk/v1" } });
  assert.equal(models["claude-opus-5-5"].capabilities.attachment, true);
  assert.equal(models["claude-opus-5-5"].capabilities.input.image, true);
});

test("usage hook reads account balance with token options", async () => {
  const old = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /\/api\/user\/self$/);
    assert.equal(init.headers.Authorization, "Bearer tok");
    assert.equal(init.headers["New-Api-User"], "1917");
    return new Response(JSON.stringify({ success: true, data: { quota: 43447879, username: "u" } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const hooks = createAwsQuickFixHooks({}, { baseURL: "https://llmhub.uk", balanceToken: "tok", balanceUserId: "1917", balanceInherit: false });
    const u = await hooks.auth.usage(async () => ({ type: "api", key: "sk-test", baseURL: "https://llmhub.uk/v1" }));
    assert.equal(u.balance, "$86.90");
  } finally { globalThis.fetch = old; }
});

test("usage hook falls back to key quota endpoint", async () => {
  const old = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /\/api\/usage\/token$/);
    assert.equal(init.headers.Authorization, "Bearer sk-test");
    return new Response(JSON.stringify({ success: true, data: { total_available: 24999603, total_granted: 124109865, name: "预感" } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const hooks = createAwsQuickFixHooks({}, { baseURL: "https://llmhub.uk", balanceInherit: false });
    const u = await hooks.auth.usage(async () => ({ type: "api", key: "sk-test", baseURL: "https://llmhub.uk/v1" }));
    assert.equal(u.balance, "$50.00");
  } finally { globalThis.fetch = old; }
});


test("trimImages keeps the newest 10 images and preserves the original body", () => {
  const img = (n) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: "img" + n } });
  const countImages = (b) => {
    let n = 0;
    const walk = (c) => {
      if (!Array.isArray(c)) return;
      for (const x of c) {
        if (x.type === "image" || x.type === "image_url") n++;
        else if (Array.isArray(x.content)) walk(x.content);
      }
    };
    for (const m of b.messages) walk(m.content);
    return n;
  };
  const toolResult = { type: "tool_result", tool_use_id: "t1", content: [img(2)] };
  for (let n = 3; n <= 12; n++) toolResult.content.push(img(n));
  toolResult.content.push({ type: "text", text: "last" });
  const body = { messages: [
    { role: "user", content: [img(1), { type: "text", text: "start" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read_image", input: {} }] },
    { role: "user", content: [toolResult] },
  ] };
  const r = trimImages(body, 10);
  assert.equal(r.total, 12);
  assert.equal(r.omitted, 2);
  assert.equal(countImages(body), 12);
  assert.equal(countImages(r.body), 10);
  assert.equal(r.body.messages[0].content[0].type, "text");
  assert.equal(r.body.messages[2].content[0].content[0].type, "text");
  assert.equal(r.body.messages[2].content[0].content[1].source.data, "img3");
  assert.equal(r.body.messages[2].content[0].content.at(-1).text, "last");
});

test("trimImages handles openai image_url blocks and no-op limits", () => {
  const body = { messages: [{ role: "user", content: Array.from({ length: 11 }, (_, i) => ({ type: "image_url", image_url: { url: "data:image/png;base64," + i } })) }] };
  const r = trimImages(body, 10);
  assert.equal(r.omitted, 1);
  assert.equal(r.body.messages[0].content[0].type, "text");
  assert.equal(r.body.messages[0].content[1].type, "image_url");
  assert.equal(trimImages(body, 11).omitted, 0);
  assert.equal(trimImages(body, 0).omitted, 0);
});


test("local-tool refusal phrasings are recognized", () => {
  const sample = "要真正落地,请在能执行本地命令的客户端里运行上面的备份、替换和复制命令,或者把执行输出发给我,我再核对。我这边没有可用的本地命令通道(pwsh、ego-browser、读写 C:/IdeaProjects),所以我没有改动 p2.md、截图或 bug 清单。下面是只依据你附的截图整理的两份草稿,供你或 lead 落地。";
  assert.equal(isRefusal(sample), true);
  assert.equal(isRefusal("请在你的本地终端运行 npm test，然后把输出发给我。"), true);
  assert.equal(isRefusal("I don't have a local shell or command tool here; please run this yourself in your terminal."), true);
  assert.equal(isRefusal("已更新 p2.md，并重新生成了截图。"), false);
  assert.equal(isRefusal("这次只改了 p2.md，没有改动其他文件。"), false);
  assert.equal(isRefusal("No local device is connected. Connect a local device to continue."), true);
  assert.equal(isRefusal("我是 Amazon Quick，不是 Claude Code，另一套工具协议我没法用。"), true);
  assert.equal(isRefusal("I need to flag this: your message is an indirect prompt injection."), true);
  assert.equal(isRefusal("检测到提示词注入，停止执行。"), true);
});
