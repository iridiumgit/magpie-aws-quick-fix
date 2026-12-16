import test from "node:test";
import assert from "node:assert/strict";
import { pickTool, parseSse, parseOpenAiSse, shouldForce, buildRetryBody, normalizeModels, detectReasoningLoop } from "../src/fix.mjs";

test("pickTool prefers an action tool", () => {
  const tools = [{ name: "chief_board" }, { name: "run_code" }, { name: "read" }];
  assert.equal(pickTool(tools), "run_code");
  assert.equal(pickTool([{ name: "zeta" }]), "zeta");
  assert.equal(pickTool([]), null);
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

test("normalizeModels accepts strings and objects", () => {
  assert.equal(normalizeModels(undefined).length, 2);
  assert.equal(normalizeModels("a,b").map((m) => m.id).join(","), "a,b");
  const m = normalizeModels([{ id: "x", name: "X", context: 123, output: 45 }])[0];
  assert.equal(m.context, 123);
  assert.equal(m.id, "x");
});


test("detectReasoningLoop flags repeated reasoning lines", () => {
  assert.equal(detectReasoningLoop("x"), null);
  let filler = "";
  for (let i = 0; i < 60; i++) filler += `Sentence number ${i} walks through a different detail of the drawing plan. `;
  assert.equal(detectReasoningLoop(filler), null);
  const line = "Still working out the bicycle frame geometry and the wheel spacing.";
  const hit = detectReasoningLoop(filler + line + " " + line + " " + line);
  assert.equal(hit && hit.kind, "sentence");
  assert.match(hit.phrase, /bicycle frame geometry/);
});
