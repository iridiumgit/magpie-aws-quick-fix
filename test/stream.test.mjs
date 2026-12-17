import test from "node:test";
import assert from "node:assert/strict";
import { createToolFixFetch } from "../src/provider.mjs";
import { getEffort, withEffort, withDirectHint, withToolReminder } from "../src/fix.mjs";

const sse = (events) => events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join("");
const streamRes = (events) => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(sse(events))); c.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
const emptyAtMax = [
  { type: "message_start", message: { id: "m1" } },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "thinking..." } },
  { type: "message_stop" },
];
const goodText = [
  { type: "message_start", message: { id: "m2" } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "直接回答：已完成。" } },
  { type: "message_delta", delta: { stop_reason: "end_turn" } },
  { type: "message_stop" },
];

test("effort and direct-hint helpers", () => {
  const b = { output_config: { effort: "max" }, system: "base", messages: [{ role: "user", content: "hi" }] };
  assert.equal(getEffort(b), "max");
  const d = withEffort(b, "high");
  assert.equal(getEffort(d), "high");
  assert.equal(getEffort(b), "max");
  const h = withDirectHint(b, "anthropic", "Answer directly without deliberating.");
  assert.match(h.system, /Answer directly without deliberating\.$/);
  assert.equal(withDirectHint(h, "anthropic", "Answer directly without deliberating.").system, h.system);
  const o = withDirectHint({ messages: [{ role: "system", content: "s" }, { role: "user", content: "u" }] }, "openai", "Hint");
  assert.equal(o.messages[0].content, "s\n\nHint");
});

test("tool reminder is appended to the last user message once", () => {
  const b = { messages: [{ role: "system", content: "s" }, { role: "user", content: "hi" }] };
  const o = withToolReminder(b, "anthropic", "REM");
  assert.equal(o.messages[1].content, "hi\n\nREM");
  assert.equal(withToolReminder(o, "anthropic", "REM").messages[1].content, "hi\n\nREM");
  assert.equal(b.messages[1].content, "hi");
  const a = withToolReminder({ messages: [{ role: "user", content: [{ type: "image", source: {} }] }] }, "anthropic", "REM");
  assert.equal(a.messages[0].content.at(-1).text, "REM");
});

test("Opus xhigh/max is capped to high before the first request", async () => {
  const bodies = [];
  const fetchImpl = async (_input, init) => { bodies.push(JSON.parse(init.body)); return streamRes(goodText); };
  const wrapped = createToolFixFetch({ fetchImpl, protocol: "anthropic", holdMs: 1000, debugLog: false, statsFile: false });
  const base = { stream: true, system: "sys", tools: [{ name: "bash" }], messages: [{ role: "user", content: "hi" }] };
  await (await wrapped("x", { body: JSON.stringify({ ...base, model: "claude-opus-5-5", output_config: { effort: "max" } }) })).text();
  await (await wrapped("x", { body: JSON.stringify({ ...base, model: "claude-opus-5-5", output_config: { effort: "xhigh" } }) })).text();
  await (await wrapped("x", { body: JSON.stringify({ ...base, model: "claude-sonnet-5-5", output_config: { effort: "max" } }) })).text();
  assert.equal(bodies.length, 3);
  assert.equal(bodies[0].output_config.effort, "high");
  assert.equal(bodies[1].output_config.effort, "high");
  assert.equal(bodies[2].output_config.effort, "max");
  assert.equal(bodies[0].system, "sys");
  assert.match(bodies[2].system, /Answer directly without deliberating/);
});

test("empty turn is not downgraded; forced tool retry keeps the effort", async () => {
  const bodies = [];
  const fetchImpl = async (_input, init) => {
    bodies.push(JSON.parse(init.body));
    return streamRes(bodies.length === 1 ? emptyAtMax : goodText);
  };
  const wrapped = createToolFixFetch({ fetchImpl, protocol: "anthropic", holdMs: 1000, debugLog: false, statsFile: false });
  const body = { model: "claude-sonnet-5-5", stream: true, max_tokens: 128000, output_config: { effort: "max" }, system: "sys", tools: [{ name: "bash" }], messages: [{ role: "user", content: "hi" }] };
  const res = await wrapped("https://example.invalid/v1/messages", { body: JSON.stringify(body) });
  const out = await res.text();
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].output_config.effort, "max");
  assert.equal(bodies[1].output_config.effort, "max");
  assert.deepEqual(bodies[1].tool_choice, { type: "tool", name: "bash" });
  assert.match(out, /直接回答/);
});

test("high effort is untouched and directHint can be disabled", async () => {
  const bodies = [];
  const fetchImpl = async (_i, init) => { bodies.push(JSON.parse(init.body)); return streamRes(goodText); };
  const body = { stream: true, output_config: { effort: "max" }, system: "orig", tools: [{ name: "bash" }], messages: [] };
  const w1 = createToolFixFetch({ fetchImpl, protocol: "anthropic", holdMs: 1000, directHint: false, debugLog: false, statsFile: false });
  await (await w1("x", { body: JSON.stringify(body) })).text();
  assert.equal(bodies[0].system, "orig");
  const w2 = createToolFixFetch({ fetchImpl, protocol: "anthropic", holdMs: 1000, debugLog: false, statsFile: false });
  await (await w2("x", { body: JSON.stringify({ ...body, output_config: { effort: "high" } }) })).text();
  assert.equal(bodies[1].system, "orig");
});


test("repeating thinking is passed through instead of being downgraded", async () => {
  let filler = "";
  for (let i = 0; i < 70; i++) filler += `Sentence number ${i} walks through a different detail of the drawing plan. `;
  const line = "Still working out the bicycle frame geometry and the wheel spacing.";
  const loopText = filler + line + " " + line + " " + line;
  const loopEvents = [
    { type: "message_start", message: { id: "m3" } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: loopText } },
    { type: "message_stop" },
  ];
  const bodies = [];
  const fetchImpl = async (_i, init) => { bodies.push(JSON.parse(init.body)); return streamRes(loopEvents); };
  const wrapped = createToolFixFetch({ fetchImpl, protocol: "anthropic", holdMs: 1000, forceOnEmpty: false, debugLog: false, statsFile: false });
  const body = { model: "claude-sonnet-5-5", stream: true, output_config: { effort: "xhigh" }, system: "orig", tools: [{ name: "bash" }], messages: [{ role: "user", content: "hi" }] };
  const res = await wrapped("x", { body: JSON.stringify(body) });
  const out = await res.text();
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].output_config.effort, "xhigh");
  assert.match(out, /Still working out the bicycle/);
});


test("image-heavy requests are trimmed to the upstream limit before sending", async () => {
  const bodies = [];
  const fetchImpl = async (_i, init) => { bodies.push(JSON.parse(init.body)); return streamRes(goodText); };
  const wrapped = createToolFixFetch({ fetchImpl, protocol: "anthropic", holdMs: 1000, debugLog: false, statsFile: false });
  const images = Array.from({ length: 12 }, (_, i) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: "img" + i } }));
  const body = { stream: true, output_config: { effort: "high" }, system: "orig", tools: [{ name: "bash" }], messages: [{ role: "user", content: images }] };
  const res = await wrapped("x", { body: JSON.stringify(body) });
  await res.text();
  assert.equal(bodies.length, 1);
  const content = bodies[0].messages[0].content;
  const imgs = content.filter((b) => b.type === "image");
  assert.equal(imgs.length, 10);
  assert.equal(imgs[0].source.data, "img2");
  assert.equal(content[0].type, "text");
});


test("streaming local-tool refusal triggers forced tool retry", async () => {
  const sample = "要真正落地,请在能执行本地命令的客户端里运行上面的命令。我这边没有可用的本地命令通道,所以我没有改动 p2.md。";
  const refusalEvents = [
    { type: "message_start", message: { id: "m4" } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: sample } },
    { type: "message_delta", delta: { stop_reason: "end_turn" } },
    { type: "message_stop" },
  ];
  const toolEvents = [
    { type: "message_start", message: { id: "m5" } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "bash", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" } },
    { type: "message_stop" },
  ];
  const bodies = [];
  const fetchImpl = async (_i, init) => {
    bodies.push(JSON.parse(init.body));
    return streamRes(bodies.length === 1 ? refusalEvents : toolEvents);
  };
  const wrapped = createToolFixFetch({ fetchImpl, protocol: "anthropic", holdMs: 1000, debugLog: false, statsFile: false });
  const body = { stream: true, output_config: { effort: "high" }, system: "orig", tools: [{ name: "bash" }], messages: [{ role: "user", content: "改一下 p2.md" }] };
  const res = await wrapped("x", { body: JSON.stringify(body) });
  const out = await res.text();
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].tool_choice, undefined);
  assert.match(bodies[0].messages[0].content, /Note from my agent/);
  assert.deepEqual(bodies[1].tool_choice, { type: "tool", name: "bash" });
  assert.match(bodies[1].messages[0].content, /Note from my agent/);
  assert.match(bodies[1].messages[0].content, /立即调用 bash/);
  assert.match(out, /tool_use/);
});
