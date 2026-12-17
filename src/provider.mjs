import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { inspectReply, pickTool, shouldForce, buildRetryBody, normalizeModels, DEFAULT_PREFER, REFUSAL_RE, openAiFinish, getEffort, withEffort, withDirectHint, DEEP_EFFORTS, detectReasoningLoop, classifyUpstreamError, parseUpstreamError, parseRetryAfterMs, backoffMs, trimImages } from "./fix.mjs";

export const PROVIDER_ID = "aws-quick-fix";
export const PROVIDER_NAME = "AWS Quick Fix";
const NPM_ANTHROPIC = "@ai-sdk/anthropic";
const NPM_OPENAI = "@ai-sdk/openai-compatible";
const DEFAULT_BASE = "https://llmhub.uk";

function configModel(m) {
  return {
    id: m.id,
    name: m.name,
    attachment: true,
    reasoning: Boolean(m.reasoning),
    temperature: true,
    tool_call: true,
    limit: { context: m.context, output: m.output },
    modalities: { input: ["text", "image"], output: ["text"] },
  };
}

function runtimeModel(m, api, npm) {
  return {
    id: m.id,
    providerID: PROVIDER_ID,
    api: { id: m.id, url: api, npm },
    name: m.name,
    capabilities: {
      temperature: true,
      reasoning: Boolean(m.reasoning),
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: m.context, output: m.output },
    status: "active",
    options: {},
    headers: {},
  };
}

/** https://llmhub.uk -> https://llmhub.uk/v1（SDK 会自己拼 /messages 或 /chat/completions）。 */
export function normalizeBase(raw, fallback = DEFAULT_BASE) {
  let base = String(raw || fallback).trim().replace(/\/+$/, "");
  if (!base) base = fallback;
  if (!/^https?:\/\//i.test(base)) base = "https://" + base;
  if (!/\/v1$/i.test(base)) base += "/v1";
  return base;
}

function streamFromReader(reader, held, pending) {
  let i = 0;
  return new ReadableStream({
    async pull(controller) {
      if (held && i < held.length) { controller.enqueue(held[i++]); return; }
      try {
        const first = pending; pending = null;
        const { done, value } = first ? await first : await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (e) { try { controller.error(e); } catch {} }
    },
    cancel(reason) { try { reader.cancel(reason).catch(() => {}); } catch {} },
  });
}

// 读流事件，返回 "pass" | "retry" | "error" | null（还不能决定）。
function streamDecision(protocol, j, st) {
  if (!j || typeof j !== "object") return null;
  // 上游错误事件（event: error / {"error":{...}}）：这不是「模型拒绝调工具」，绝不能走强制工具重试。
  if (j.type === "error" || (j.error && !j.choices && !j.content_block)) {
    const nested = j.error && typeof j.error === "object" ? j.error : null;
    st.upstreamError = {
      type: String((nested && nested.type) || (j.type && j.type !== "error" ? j.type : "") || (nested ? "error" : "") || ""),
      message: String((nested && nested.message) || (typeof j.error === "string" ? j.error : "") || j.message || ""),
      status: Number((nested && nested.status) || j.status || 0) || 0,
    };
    return "error";
  }
  if (protocol === "openai") {
    if (j.error) return null;
    for (const ch of (Array.isArray(j.choices) ? j.choices : [])) {
      const d = ch && ch.delta ? ch.delta : {};
      if (typeof d.reasoning_content === "string" && d.reasoning_content) st.thinking = (st.thinking || "") + d.reasoning_content;
      else if (typeof d.reasoning === "string" && d.reasoning) st.thinking = (st.thinking || "") + d.reasoning;
      if (Array.isArray(d.tool_calls) && d.tool_calls.length) return "pass";
      if (typeof d.content === "string" && d.content) {
        st.text += d.content;
        if (REFUSAL_RE.test(st.text)) return "retry";
        if (st.text.trim().length >= 16 && !st.textReady) { st.textReady = true; st.textReadyAt = Date.now(); }
      }
      if (ch && ch.finish_reason) {
        st.stopReason = openAiFinish(ch.finish_reason);
        if (st.stopReason === "refusal") return "retry";
        if (!st.hasToolUse && !st.text.trim()) return "retry";
        return "pass";
      }
    }
    return null;
  }
  if (j.type === "content_block_start" && j.content_block) {
    const cb = j.content_block;
    if (cb.type === "tool_use") { st.hasToolUse = true; return "pass"; }
    if (cb.type === "text" && typeof cb.text === "string") {
      st.text += cb.text;
      if (REFUSAL_RE.test(st.text)) return "retry";
      if (st.text.trim().length >= 16 && !st.textReady) { st.textReady = true; st.textReadyAt = Date.now(); }
    }
  }
  if (j.type === "content_block_delta" && j.delta) {
    if (j.delta.type === "thinking_delta" && typeof j.delta.thinking === "string") {
      st.thinking = (st.thinking || "") + j.delta.thinking;
    } else if (j.delta.type === "text_delta" && typeof j.delta.text === "string") {
      st.text += j.delta.text;
      if (REFUSAL_RE.test(st.text)) return "retry";
      if (st.text.trim().length >= 16 && !st.textReady) { st.textReady = true; st.textReadyAt = Date.now(); }
    }
  }
  if (j.type === "message_delta" && j.delta && typeof j.delta.stop_reason === "string") {
    st.stopReason = j.delta.stop_reason;
    if (st.stopReason === "refusal") return "retry";
    if (["end_turn", "stop_sequence", "max_tokens"].includes(st.stopReason) && !st.hasToolUse && !st.text.trim()) return "retry";
    if (["end_turn", "stop_sequence", "max_tokens"].includes(st.stopReason)) return "pass";
  }
  if (j.type === "message_stop") {
    if (!st.hasToolUse && !st.text.trim()) return "retry";
    return "pass";
  }
  return null;
}

export function createToolFixFetch(options = {}, log = () => {}) {
  const baseFetch = options.fetchImpl || globalThis.fetch;
  const prefer = Array.isArray(options.preferTools) && options.preferTools.length ? options.preferTools : DEFAULT_PREFER;
  const maxRetries = Number.isInteger(options.maxRetries) ? options.maxRetries : 1;
  const mode = options.mode === "off" ? "off" : "auto";
  const protocol = options.protocol === "openai" ? "openai" : "anthropic";
  const holdMs = Number.isFinite(options.holdMs) ? Number(options.holdMs) : 15000;
  const emptyDowngrade = options.emptyDowngrade !== false;
  const emptyEffortTo = typeof options.emptyEffortTo === "string" && options.emptyEffortTo.trim() ? options.emptyEffortTo.trim() : "high";
  const directHint = options.directHint !== false;
  const directHintText = String(options.directHintText || "Answer directly without deliberating.");
  const repeatDetect = options.repeatDetect !== false;
  const rawMaxImages = options.maxImages;
  const maxImages = rawMaxImages === undefined ? 10 : rawMaxImages === false || rawMaxImages === null ? 0 : Math.max(0, Math.floor(Number(rawMaxImages) || 0));
  const stats = { requests: 0, forced: 0, forcedOk: 0, passthrough: 0, downgraded: 0, loopStops: 0, errors: 0, errorRetries: 0, errorRetryOk: 0, errorGaveUp: 0, imagesTrimmed: 0 };
  const maxErrorRetries = Number.isInteger(options.maxErrorRetries) ? Math.max(0, options.maxErrorRetries) : 2;
  const graceMs = Number.isFinite(options.graceMs) ? Math.max(0, Number(options.graceMs)) : 400;
  const errorBaseMs = Number.isFinite(options.errorBaseMs) ? Number(options.errorBaseMs) : 700;
  const errorCapMs = Number.isFinite(options.errorCapMs) ? Number(options.errorCapMs) : 8000;
  const logDir = join(homedir(), ".config", "magpie", "logs");
  const debugLog = options.debugLog === false || options.debugLog === "off"
    ? ""
    : typeof options.debugLog === "string"
      ? options.debugLog
      : join(logDir, "aws-quick-fix.jsonl");
  const statsFile = options.statsFile === false ? "" : typeof options.statsFile === "string" ? options.statsFile : join(logDir, "aws-quick-fix-stats.json");
  const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms || 0)));
  let lastStatsWrite = 0;
  const writeStats = () => {
    if (!statsFile) return;
    const now = Date.now();
    if (now - lastStatsWrite < 5000) return;
    lastStatsWrite = now;
    try { mkdirSync(dirname(statsFile), { recursive: true }); writeFileSync(statsFile, JSON.stringify({ updatedAt: new Date().toISOString(), ...stats }) + "\n"); } catch {}
  };
  const dbg = (o) => {
    writeStats();
    if (!debugLog) return;
    try {
      mkdirSync(dirname(debugLog), { recursive: true });
      try { if (statSync(debugLog).size > 2 * 1024 * 1024) renameSync(debugLog, debugLog + ".1"); } catch {}
      appendFileSync(debugLog, JSON.stringify({ t: Date.now(), ...o }) + "\n");
    } catch {}
  };

  const rebuild = (res, text) => {
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(text, { status: res.status, statusText: res.statusText, headers });
  };

  // 读一个流式响应：在 holdMs 内等决定；决定 pass 则把已缓存的字节和后续流原样接上。
  async function holdStream(res, repeatCheck = false) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const held = [];
    const st = { text: "", hasToolUse: false, stopReason: null, thinking: "", loopChecked: 0, loop: null, upstreamError: null, raw: "", textReady: false, textReadyAt: 0 };
    let lineBuf = "";
    let ended = false;
    const started = Date.now();
    const pushLine = (line) => {
      if (!line.startsWith("data:")) return null;
      const raw = line.slice(5).trim();
      if (!raw || raw === "[DONE]") return null;
      let j; try { j = JSON.parse(raw); } catch { return null; }
      const d = streamDecision(protocol, j, st);
      if (d) return d;
      if (repeatCheck && st.thinking.length >= 4000 && st.thinking.length - st.loopChecked >= 800) {
        st.loopChecked = st.thinking.length;
        const hit = detectReasoningLoop(st.thinking);
        if (hit) { st.loop = hit; return "repeat"; }
      }
      return null;
    };
    let decision = null;
    let pending = null;
    while (decision === null) {
      let deadline = started + holdMs;
      if (st.textReady) deadline = Math.min(deadline, st.textReadyAt + graceMs);
      const remain = deadline - Date.now();
      if (remain <= 0) { decision = "pass"; break; }
      const readP = reader.read();
      const tick = new Promise((res2) => setTimeout(() => res2({ __timeout: true }), remain));
      const chunk = await Promise.race([readP, tick]);
      if (chunk && chunk.__timeout) { pending = readP; decision = "pass"; break; }
      const { done, value } = chunk;
      if (done) {
        ended = true;
        const tail = decoder.decode();
        if (tail) { lineBuf += tail; st.raw += tail; held.push(new TextEncoder().encode(tail)); }
        for (const line of lineBuf.split(/\r?\n/)) { const d = pushLine(line); if (d) { decision = d; break; } }
        if (decision === null) {
          decision = st.upstreamError
            ? "error"
            : shouldForce({ text: st.text, hasToolUse: st.hasToolUse, stopReason: st.stopReason, error: null }, { tools: [1] }, options)
              ? "retry"
              : "pass";
        }
        break;
      }
      held.push(value);
      const chunkText = decoder.decode(value, { stream: true });
      st.raw += chunkText;
      lineBuf += chunkText;
      let nl;
      while ((nl = lineBuf.indexOf("\n")) >= 0) {
        const line = lineBuf.slice(0, nl);
        lineBuf = lineBuf.slice(nl + 1);
        const d = pushLine(line);
        if (d) { decision = d; break; }
      }
    }
    return { decision, held, reader, st, pending, ended };
  }

  function passResponse(res, part) {
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    const stream = streamFromReader(part.reader, part.held, part.pending);
    return new Response(stream, { status: res.status, statusText: res.statusText, headers });
  }

  const cloneJson = (o) => JSON.parse(JSON.stringify(o));
  const isDeepEffort = (b) => DEEP_EFFORTS.has(String(getEffort(b) || "").toLowerCase());

  return async function toolfixFetch(input, init = {}) {
    if (mode === "off" || typeof init.body !== "string" || !init.body) return baseFetch(input, init);
    let body;
    try { body = JSON.parse(init.body); } catch { return baseFetch(input, init); }
    if (maxImages > 0) {
      const trimmed = trimImages(body, maxImages);
      if (trimmed.omitted > 0) {
        body = trimmed.body;
        init = { ...init, body: JSON.stringify(body) };
        stats.imagesTrimmed += trimmed.omitted;
        dbg({ phase: "image-trim", protocol, model: body.model, total: trimmed.total, kept: maxImages, omitted: trimmed.omitted });
      }
    }
    const tools = Array.isArray(body.tools) ? body.tools : [];
    if (!tools.length) return baseFetch(input, init);

    stats.requests++;
    const isStream = Boolean(body.stream);
    let firstInit = init;
    if (directHint && isDeepEffort(body)) {
      body = withDirectHint(body, protocol, directHintText);
      firstInit = { ...init, body: JSON.stringify(body) };
    }
    let firstRes = await baseFetch(input, firstInit);

    if (isStream && firstRes.body && firstRes.ok) {
      let res = firstRes, curBody = body, curTools = tools;
      let attempt = 0, downgradeLeft = emptyDowngrade ? 1 : 0, errAttempt = 0;
      while (true) {
        const deepNow = isDeepEffort(curBody);
        const part = await holdStream(res, repeatDetect && deepNow);
        const info = { text: part.st.text, hasToolUse: part.st.hasToolUse, stopReason: part.st.stopReason, error: part.st.upstreamError || null };
        if (part.decision === "error") {
          // 上游自己坏了：退避重试（不改请求体），重试用尽就把错误原样交给客户端。
          stats.errors++;
          const err = part.st.upstreamError || { type: "error" };
          const cls = classifyUpstreamError(err);
          const retryAfter = parseRetryAfterMs(res.headers && res.headers.get ? res.headers.get("retry-after") : "") || parseRetryAfterMs(err.message);
          dbg({ phase: "upstream-error", protocol, model: curBody.model, stream: true, errType: cls.type, errStatus: cls.status || res.status, message: cls.message, retryable: cls.retryable, attempt: errAttempt });
          if (cls.retryable && errAttempt < maxErrorRetries) {
            const delay = Math.max(backoffMs(errAttempt, errorBaseMs, errorCapMs), retryAfter);
            errAttempt++;
            stats.errorRetries++;
            try { part.reader.cancel().catch(() => {}); } catch {}
            await sleep(delay);
            dbg({ phase: "error-retry", protocol, model: curBody.model, attempt: errAttempt, delay, errType: cls.type });
            let eres;
            try {
              eres = await baseFetch(input, { ...init, body: JSON.stringify(curBody) });
            } catch (e) {
              stats.errorGaveUp++;
              dbg({ phase: "error-retry-failed", protocol, message: String((e && e.message) || e).slice(0, 200) });
              return rebuild(res, part.st.raw);
            }
            if (!eres.ok || !eres.body) {
              stats.errorGaveUp++;
              const etxt = await eres.text().catch(() => "");
              dbg({ phase: "error-retry-http", protocol, http: eres.status, bytes: etxt.length });
              return rebuild(eres, etxt || part.st.raw);
            }
            stats.errorRetryOk++;
            res = eres;
            continue;
          }
          stats.errorGaveUp++;
          stats.passthrough++;
          dbg({ phase: "error-give-up", protocol, errType: cls.type, message: cls.message });
          return passResponse(res, part);
        }
        const emptyReply = !info.hasToolUse && !String(info.text || "").trim();
        const curEffort = getEffort(curBody);
        const loopHit = part.decision === "repeat";
        if ((loopHit || (part.decision === "retry" && emptyReply)) && deepNow && downgradeLeft > 0) {
          try { part.reader.cancel().catch(() => {}); } catch {}
          downgradeLeft--;
          if (loopHit) stats.loopStops++;
          const nextBody = withEffort(curBody, emptyEffortTo);
          stats.downgraded++;
          dbg({ phase: loopHit ? "repeat-downgrade" : "downgrade", protocol, model: curBody.model, from: curEffort, to: emptyEffortTo, stop: info.stopReason, hasToolUse: info.hasToolUse, loop: part.st.loop || null, text: "", tools: curTools.map((t) => t && t.name) });
          try {
            const dres = await baseFetch(input, { ...init, body: JSON.stringify(nextBody) });
            if (!dres.body || !dres.ok) {
              log("downgrade http " + dres.status);
              const dtext = await dres.text().catch(() => "");
              return rebuild(dres.ok ? res : dres, dtext || part.st.raw);
            }
            res = dres; curBody = nextBody;
            continue;
          } catch (e) {
            log("downgrade failed: " + String(e && e.message || e));
            dbg({ phase: "downgrade-failed", protocol, message: String((e && e.message) || e).slice(0, 200) });
            return rebuild(res, part.st.raw);
          }
        }
        const forceFlag = part.decision === "retry" && shouldForce(info, { tools: curTools }, options);
        dbg({ phase: attempt ? "retry" : "first", protocol, model: curBody.model, stream: isStream, stop: info.stopReason, hasToolUse: info.hasToolUse, decision: part.decision, force: forceFlag, effort: curEffort, text: String(info.text || "").slice(0, 200), tools: curTools.map((t) => t && t.name) });
        if (!forceFlag) {
          stats.passthrough++;
          return passResponse(res, part);
        }
        const tool = pickTool(curTools, prefer);
        if (!tool) { stats.passthrough++; return passResponse(res, part); }
        if (attempt >= maxRetries) { stats.passthrough++; return passResponse(res, part); }
        try { part.reader.cancel().catch(() => {}); } catch {}
        stats.forced++;
        attempt++;
        const retryBody = buildRetryBody(curBody, tool, { ...options, protocol });
        try {
          const retryRes = await baseFetch(input, { ...init, body: JSON.stringify(retryBody) });
          if (!retryRes.body || !retryRes.ok) {
            log("retry http " + retryRes.status);
            const rtext = await retryRes.text().catch(() => "");
            dbg({ phase: "force-retry-http", protocol, http: retryRes.status, bytes: rtext.length });
            return rebuild(retryRes.ok ? res : retryRes, rtext || part.st.raw);
          }
          res = retryRes; curBody = retryBody;
        } catch (e) {
          log("retry failed: " + String(e && e.message || e));
          dbg({ phase: "force-retry-error", protocol, message: String((e && e.message) || e).slice(0, 200) });
          return rebuild(res, part.st.raw);
        }
      }
    }

    let firstText = await firstRes.text();
    let info = inspectReply(firstText, isStream, protocol);
    let nonstreamErrAttempt = 0;
    while (!firstRes.ok || (info && info.error)) {
      stats.errors++;
      const cls = parseUpstreamError(firstText, firstRes.status);
      const retryAfter = parseRetryAfterMs(firstRes.headers && firstRes.headers.get ? firstRes.headers.get("retry-after") : "") || parseRetryAfterMs(cls.message);
      dbg({ phase: "upstream-error", protocol, model: body.model, stream: isStream, errType: cls.type, errStatus: cls.status || firstRes.status, message: cls.message, retryable: cls.retryable, attempt: nonstreamErrAttempt });
      if (!cls.retryable || nonstreamErrAttempt >= maxErrorRetries) { stats.errorGaveUp++; return rebuild(firstRes, firstText); }
      const delay = Math.max(backoffMs(nonstreamErrAttempt, errorBaseMs, errorCapMs), retryAfter);
      nonstreamErrAttempt++;
      stats.errorRetries++;
      await sleep(delay);
      dbg({ phase: "error-retry", protocol, model: body.model, attempt: nonstreamErrAttempt, delay, errType: cls.type });
      let nres;
      try {
        nres = await baseFetch(input, { ...init, body: JSON.stringify(body) });
      } catch (e) {
        stats.errorGaveUp++;
        dbg({ phase: "error-retry-failed", protocol, message: String((e && e.message) || e).slice(0, 200) });
        return rebuild(firstRes, firstText);
      }
      firstRes = nres;
      firstText = await nres.text();
      info = inspectReply(firstText, isStream, protocol);
      if (firstRes.ok && !(info && info.error)) stats.errorRetryOk++;
    }
    if (!isStream && firstRes.ok && emptyDowngrade && isDeepEffort(body) && !info.hasToolUse && !String(info.text || "").trim()) {
      const nextBody = withEffort(body, emptyEffortTo);
      try {
        const dres = await baseFetch(input, { ...init, body: JSON.stringify(nextBody) });
        const dtext = await dres.text();
        if (!dres.ok) {
          log("downgrade http " + dres.status);
          dbg({ phase: "downgrade-http", protocol, http: dres.status, bytes: dtext.length });
          return rebuild(dres, dtext);
        }
        stats.downgraded++;
        dbg({ phase: "downgrade", protocol, model: body.model, from: getEffort(body), to: emptyEffortTo, stop: inspectReply(dtext, false, protocol).stopReason });
        firstRes = dres; firstText = dtext; info = inspectReply(firstText, false, protocol); body = nextBody;
      } catch (e) { log("downgrade failed: " + String(e && e.message || e)); }
    }
    const forceFlag = shouldForce(info, body, options);
    dbg({ phase: "first", protocol, model: body.model, stream: isStream, stop: info.stopReason, hasToolUse: info.hasToolUse, effort: getEffort(body), text: String(info.text || "").slice(0, 200), tools: tools.map((t) => t && t.name), force: forceFlag });
    if (!forceFlag) {
      stats.passthrough++;
      return rebuild(firstRes, firstText);
    }

    const tool = pickTool(tools, prefer);
    if (!tool) { stats.passthrough++; return rebuild(firstRes, firstText); }

    let lastRes = firstRes, lastText = firstText, lastInfo = info;
    for (let i = 0; i < maxRetries; i++) {
      stats.forced++;
      const retryBody = buildRetryBody(body, tool, { ...options, protocol });
      const retryInit = { ...init, body: JSON.stringify(retryBody) };
      let retryRes, retryText;
      try {
        retryRes = await baseFetch(input, retryInit);
        retryText = await retryRes.text();
      } catch (e) {
        log("retry failed: " + String(e && e.message || e));
        break;
      }
      const retryInfo = inspectReply(retryText, isStream, protocol);
      dbg({ phase: "retry", protocol, tool, http: retryRes.status, stop: retryInfo.stopReason, hasToolUse: retryInfo.hasToolUse, text: String(retryInfo.text || "").slice(0, 200) });
      if (retryRes.ok && retryInfo.hasToolUse) {
        stats.forcedOk++;
        return rebuild(retryRes, retryText);
      }
      if (!retryRes.ok) {
        dbg({ phase: "force-retry-http", protocol, http: retryRes.status, bytes: String(retryText || "").length });
        return rebuild(retryRes, retryText);
      }
      lastRes = retryRes; lastText = retryText; lastInfo = retryInfo;
      if (!shouldForce(retryInfo, retryBody, { ...options, forceOnEmpty: false })) break;
    }
    log("force retry gave no tool_use (stop=" + (lastInfo && lastInfo.stopReason) + ")");
    return rebuild(firstRes.ok ? firstRes : lastRes, firstRes.ok ? firstText : lastText);
  };
}

export function createAwsQuickFixHooks(input = {}, options = {}, log = () => {}) {
  const protocol = options.protocol === "openai" ? "openai" : "anthropic";
  const npm = protocol === "openai" ? NPM_OPENAI : NPM_ANTHROPIC;
  const optionBase = normalizeBase(options.baseURL);
  const apiKey = typeof options.apiKey === "string" ? options.apiKey.trim() : "";
  const models = normalizeModels(options.models);
  // Magpie 的 auth 只保存 { type: "api", key }，登录时填的 API 地址另存到本插件状态文件。
  const statePath = () => options.stateFile || process.env.AWS_QUICK_FIX_STATE || join(homedir(), ".config", "magpie", "aws-quick-fix.json");
  const readState = () => { try { return JSON.parse(readFileSync(statePath(), "utf8")) || {}; } catch { return {}; } };
  const writeState = (patch) => { try { const p = statePath(); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify({ ...readState(), ...patch, updatedAt: new Date().toISOString() }, null, 2) + "\n", { mode: 0o600 }); } catch {} };
  const authBaseOf = (auth) => {
    const raw = auth && (auth.baseURL || (auth.metadata && auth.metadata.baseURL));
    if (raw) return normalizeBase(String(raw));
    const saved = readState().baseURL;
    return saved ? normalizeBase(String(saved)) : optionBase;
  };

  // New-API/llmhub 的 sk- key 查不到账户级余额：需要系统访问令牌 + New-Api-User。
  // 优先用插件选项；否则复用 Magpie 里同主机供应商已配置的余额凭据（可用 balanceInherit:false 关闭）。
  const balanceAccount = (origin) => {
    const own = typeof options.balanceToken === "string" ? options.balanceToken.trim() : "";
    if (own) {
      return {
        token: own,
        userId: String(options.balanceUserId || "").trim(),
        url: typeof options.balanceURL === "string" && options.balanceURL ? options.balanceURL : origin + "/api/user/self",
      };
    }
    if (options.balanceInherit === false) return null;
    try {
      const raw = JSON.parse(readFileSync(join(homedir(), ".config", "magpie", "providers.json"), "utf8"));
      const list = Array.isArray(raw) ? raw : Array.isArray(raw && raw.providers) ? raw.providers : [];
      for (const p of list) {
        if (!p || typeof p.balanceURL !== "string" || typeof p.balanceToken !== "string" || !p.balanceToken) continue;
        let pOrigin = "";
        try { pOrigin = new URL(p.balanceURL).origin; } catch { continue; }
        if (pOrigin !== origin) continue;
        const headers = p.headers && typeof p.headers === "object" ? p.headers : {};
        const uid = headers["New-Api-User"] || headers["new-api-user"] || "";
        return { token: p.balanceToken, userId: String(uid), url: p.balanceURL };
      }
    } catch {}
    return null;
  };

  const fetchJson = async (url, headers) => {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 15000) : null;
    try {
      const res = await (options.fetchImpl || globalThis.fetch)(url, {
        headers: { Accept: "application/json", ...headers },
        ...(controller ? { signal: controller.signal } : {}),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error((body && body.message) || "HTTP " + res.status);
      return body;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  return {
    config: async (config) => {
      config.provider ??= {};
      const existing = config.provider[PROVIDER_ID] ?? {};
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm,
        api: optionBase,
        ...existing,
        models: { ...Object.fromEntries(models.map((m) => [m.id, configModel(m)])), ...(existing.models ?? {}) },
      };
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, ctx = {}) {
        const auth = ctx && ctx.auth;
        const api = authBaseOf(auth);
        return Object.fromEntries(models.map((m) => [m.id, runtimeModel(m, api, npm)]));
      },
    },

    auth: {
      provider: PROVIDER_ID,
      methods: [
        {
          type: "oauth",
          label: "API 地址 + API Key（第三方中转，Anthropic / OpenAI 兼容）",
          prompts: [
            { type: "text", key: "baseURL", message: "API 地址（Base URL，如 https://llmhub.uk 或 https://host/v1）", placeholder: "https://llmhub.uk" },
            { type: "password", key: "apiKey", message: "API Key", placeholder: "sk-..." },
          ],
          async authorize(inputs = {}) {
            const key = String((inputs && inputs.apiKey) || "").trim();
            const rawBase = String((inputs && inputs.baseURL) || "").trim();
            if (!key) return { type: "failed", error: "请输入 API Key" };
            if (rawBase && !/^https?:\/\//i.test(rawBase)) return { type: "failed", error: "API 地址需以 http:// 或 https:// 开头" };
            const baseURL = rawBase ? normalizeBase(rawBase) : "";
            return {
              url: "",
              instructions: "已收到 API 地址与 Key，确认后完成登录。",
              method: "auto",
              async callback() {
                writeState({ baseURL: baseURL || readState().baseURL || optionBase });
                return { type: "success", access: key, refresh: "", expires: 0, baseURL, metadata: { baseURL } };
              },
            };
          },
        },
        { type: "api", label: "只填 API Key（API 地址取插件选项）", placeholder: "sk-..." },
      ],
      async usage(getAuth) {
        const auth = await getAuth();
        const key = (auth && (auth.type === "api" ? auth.key : auth.access)) || apiKey;
        const base = authBaseOf(auth);
        let origin = "";
        try { origin = new URL(base).origin; } catch {}
        if (!origin) return { error: "无法确定 API 地址" };
        const unitRaw = Number(options.balanceQuotaPerUnit);
        const unit = Number.isFinite(unitRaw) && unitRaw > 0 ? unitRaw : 500000;
        const usd = (quota) => "$" + (Number(quota) / unit).toFixed(2);
        const acct = balanceAccount(origin);
        if (acct && acct.token) {
          try {
            const headers = { Authorization: "Bearer " + acct.token };
            if (acct.userId) headers["New-Api-User"] = acct.userId;
            const j = await fetchJson(acct.url || origin + "/api/user/self", headers);
            const quota = j && j.data ? Number(j.data.quota) : NaN;
            if (j && j.success !== false && Number.isFinite(quota)) {
              return { balance: usd(quota), ...(j.data.username ? { user: String(j.data.username) } : {}) };
            }
            throw new Error((j && j.message) || "余额接口返回异常");
          } catch (e) {
            return { error: "账户余额读取失败：" + String((e && e.message) || e) };
          }
        }
        if (!key) return { error: "尚未登录 API Key" };
        try {
          const j = await fetchJson(origin + "/api/usage/token", { Authorization: "Bearer " + key });
          const d = j && j.data;
          const avail = d ? Number(d.total_available) : NaN;
          if (j && j.success !== false && d && Number.isFinite(avail)) {
            if (avail === 0 && Number(d.total_granted) === 0) {
              return { error: "key 级余额为 0（可能是无限额度 key）；请在插件选项设置 balanceToken 与 balanceUserId" };
            }
            return { balance: usd(avail), ...(d.name ? { user: String(d.name) } : {}) };
          }
          throw new Error((j && j.message) || "余额接口返回异常");
        } catch (e) {
          return { error: "key 级余额读取失败：" + String((e && e.message) || e) };
        }
      },
      async loader(getAuth) {
        const auth = await getAuth();
        const key = (auth && (auth.type === "api" ? auth.key : auth.access)) || apiKey;
        return {
          baseURL: authBaseOf(auth),
          ...(key ? { apiKey: key } : {}),
          fetch: createToolFixFetch(options, log),
        };
      },
    },
  };
}
