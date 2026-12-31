import { observeWrite, verifyCoverage } from "./history-window";
import type { LlmRequestPayload } from "./llm-provider-adapter";
import type { DiagnosticRequestSource, ProactiveDiagnostic } from "./chat-diagnostic-trace";
import { createDiagnosticRoundBuffer, nextDiagnosticOrder, type DiagnosticRoundHandle } from "./diagnostic-round-buffer";

export const PREFIX_ROUND_LIMIT = 15;
export const OPUS_ROUND_LIMIT = 10;
const PREFIX_BODY_BUDGET = 8_000_000;
type ComparisonBasis = "previous_initial" | "round_initial" | "previous_unclassified" | "manual";
export type CacheDifference = {
    type: "same" | "tools" | "fields" | "text" | "structure" | "added" | "removed";
    messageIndex?: number;
    module?: "system" | "history" | "tools" | "other";
    beforeRole?: "system" | "user" | "assistant" | "tool" | "model";
    afterRole?: "system" | "user" | "assistant" | "tool" | "model";
    sharedChars: number;
    messageOffset?: number;
    beforeChars?: number;
    afterChars?: number;
    toolsChanged: boolean;
    fieldsChanged: boolean;
};

export type CacheSnapshot = {
    previousCycleRequest?: string;
    opusRound?: string;
    history?: import("./history-window").HistoryWindowDiagnostic;
    id: string; previousRequestId?: string; time: string; session: string; endpoint: string;
    diagnosticRoundId?: string;
    sentOrder: number;
    requestNumber?: number;
    toolStepIds?: string[];
    trigger?: ProactiveDiagnostic["kind"];
    model?: string;
    bodyChars: number;
    bodyReleased?: boolean;
    providerKind: LlmRequestPayload["providerKind"];
    source?: DiagnosticRequestSource;
    previousSource?: DiagnosticRequestSource;
    basis?: ComparisonBasis;
    difference?: CacheDifference;
    body?: Record<string, unknown>; markers: (string | undefined)[]; summary: string;
    response?: { completedAt: string; elapsedMs: number; status?: number; outcome: string;
        cachedTokens?: number; inputTokens?: number; cacheReported: boolean };
};
let enabled = true;
export const cacheDiagnosticsEvent = "cache-diagnostics-change";
function notify() { if (typeof window !== "undefined") window.dispatchEvent(new Event(cacheDiagnosticsEvent)); }
const prefixBuffer = createDiagnosticRoundBuffer<CacheSnapshot>(PREFIX_ROUND_LIMIT, notify);
export function getCacheDiagnostics() {
    return { enabled, snapshots: prefixBuffer.items(), groups: prefixBuffer.groups() };
}
export function hasCacheRequestBody(id?: string) {
    return id !== undefined && !!prefixBuffer.get(id)?.body;
}
export function setCacheDiagnostics(enabledValue: boolean) { enabled = enabledValue; if (!enabled) prefixBuffer.clear(); notify(); }
export function clearCacheDiagnostics() { prefixBuffer.clear(); notify(); }
const serialize = (value: unknown) => JSON.stringify(value) ?? "";
function messageText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.map(part => typeof part?.text === "string" ? part.text : "").join("");
}
function requestMessages(body: Record<string, unknown>): { role?: string; content?: unknown; parts?: unknown }[] {
    const items = body.messages ?? body.contents;
    return Array.isArray(items) ? items : [];
}
function wireText(message?: { content?: unknown; parts?: unknown }) {
    return messageText(message?.content ?? message?.parts);
}
function role(value: unknown): CacheDifference["beforeRole"] {
    return value === "system" || value === "user" || value === "assistant" || value === "tool" || value === "model" ? value : undefined;
}
function moduleCategory(mark: string | undefined, messageRole?: string): CacheDifference["module"] {
    if (messageRole === "tool" || mark?.includes("tool")) return "tools";
    if (mark?.includes("history") || mark?.includes("shortTermMemory")) return "history";
    return messageRole === "system" ? "system" : "other";
}
export function measureCacheDifference(previous: CacheSnapshot, current: CacheSnapshot): CacheDifference | undefined {
    const before = previous.body;
    const after = current.body;
    if (!before || !after) return;
    const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])]
        .filter(key => key !== "messages" && key !== "contents" && serialize(before[key]) !== serialize(after[key]));
    const fieldsChanged = changed.some(key => key !== "tools" && key !== "tool_choice");
    const toolsChanged = changed.some(key => key === "tools" || key === "tool_choice");
    const aMessages = requestMessages(before);
    const bMessages = requestMessages(after);
    let same = 0;
    for (let i = 0; i < Math.max(aMessages.length, bMessages.length); i++) {
        const a = aMessages[i], b = bMessages[i];
        if (serialize(a) === serialize(b)) { same += wireText(a).length; continue; }
        const aText = wireText(a);
        const bText = wireText(b);
        let offset = 0;
        if (a && b && a.role === b.role) while (offset < Math.min(aText.length, bText.length) && aText[offset] === bText[offset]) offset++;
        return { type: !a ? "added" : !b ? "removed" : aText === bText ? "structure" : "text",
            messageIndex: i + 1, module: moduleCategory(current.markers[i] ?? previous.markers[i], b?.role ?? a?.role),
            beforeRole: role(a?.role), afterRole: role(b?.role), sharedChars: same + offset, messageOffset: offset,
            beforeChars: aText.length, afterChars: bText.length, toolsChanged, fieldsChanged };
    }
    return { type: toolsChanged ? "tools" : fieldsChanged ? "fields" : "same", sharedChars: same, toolsChanged, fieldsChanged };
}
function formatCacheComparison(previous: CacheSnapshot, current: CacheSnapshot): string {
    const diff = current.difference;
    if (!diff) return "正文因内存预算释放，无法重新比较。";
    const types = { same: "消息与请求字段一致", tools: "工具定义变化", fields: "请求字段变化", text: "文本变化",
        structure: "消息结构变化", added: "新增消息", removed: "移除消息" };
    const context = [diff.toolsChanged && diff.type !== "tools" ? "工具定义也发生变化" : "",
        diff.fieldsChanged && diff.type !== "fields" ? "其他请求字段也发生变化" : ""].filter(Boolean).join(" · ");
    const prefix = `共同正文前缀 ${diff.sharedChars} 字符（UTF-16 代码单元）`;
    if (!diff.messageIndex) return `${types[diff.type]} · ${prefix}${context ? " · " + context : ""}`;
    const index = diff.messageIndex - 1;
    const before = wireText(requestMessages(previous.body!)[index]);
    const after = wireText(requestMessages(current.body!)[index]);
    const offset = diff.messageOffset ?? 0;
    const mark = current.markers[index] || previous.markers[index];
    const position = diff.type === "text" && diff.beforeRole === diff.afterRole ? ` · 本条正文开头 ${offset} 字符一致` : "";
    return `第 ${diff.messageIndex} 条 · ${types[diff.type]} · ${diff.beforeRole ?? "—"} → ${diff.afterRole ?? "—"}${mark ? " · " + mark : ""}${position} · ${prefix}${context ? " · " + context : ""}\n上次：${before.slice(Math.max(0, offset - 60), offset + 140) || "（无文字正文）"}\n本次：${after.slice(Math.max(0, offset - 60), offset + 140) || "（无文字正文）"}`;
}
export function formatCacheRequestSource(source?: DiagnosticRequestSource) {
    if (!source) return "来源未记录";
    const kind = { initial: "本轮首个请求", tool_result: "工具结果回传", follow_up: "本轮后续请求" }[source.kind];
    return `${source.mode === "online" ? "线上" : "线下"} · ${kind}`;
}

export function describeCacheComparison(snapshot: CacheSnapshot) {
    if (!snapshot.previousRequestId) return;
    const crossesMode = snapshot.source && snapshot.previousSource && snapshot.source.mode !== snapshot.previousSource.mode;
    const basis = snapshot.basis === "manual" ? "手选样本" : snapshot.basis === "round_initial" ? "本轮首个请求"
        : snapshot.basis === "previous_initial" ? "同会话、接口、模型、聊天模式和触发来源的上一同类首请求"
        : "同会话、接口和模型的上一份未关联样本";
    return `对照${basis}（${formatCacheRequestSource(snapshot.previousSource)}${crossesMode ? "，跨聊天模式" : ""}）`;
}

function setComparison(current: CacheSnapshot, previous?: CacheSnapshot, basis?: ComparisonBasis) {
    current.previousRequestId = previous?.id;
    current.previousSource = previous?.source;
    current.basis = basis;
    current.difference = previous ? measureCacheDifference(previous, current) : undefined;
    current.summary = previous ? formatCacheComparison(previous, current)
        : current.bodyReleased ? "正文因内存预算释放。" : "暂无符合条件的对照样本。";
}

function defaultComparison(current: CacheSnapshot) {
    const candidates = prefixBuffer.items().filter(item => item.sentOrder < current.sentOrder && item.session === current.session
        && item.endpoint === current.endpoint && item.providerKind === current.providerKind && item.model === current.model);
    if (current.diagnosticRoundId && current.source?.kind !== "initial") {
        const first = candidates.find(item => item.diagnosticRoundId === current.diagnosticRoundId && item.source?.kind === "initial");
        setComparison(current, first, first && "round_initial");
        return;
    }
    const previous = candidates.filter(item => current.source ? item.source?.kind === "initial" && item.source.mode === current.source.mode
        && item.trigger === current.trigger : !item.source).sort((a, b) => b.sentOrder - a.sentOrder)[0];
    setComparison(current, previous, previous && (current.source ? "previous_initial" : "previous_unclassified"));
}

export function selectCacheComparison(requestId: string, comparisonId?: string) {
    const item = prefixBuffer.get(requestId);
    if (!item) return;
    if (!comparisonId) defaultComparison(item);
    else {
        const comparison = prefixBuffer.get(comparisonId);
        if (!comparison || comparison.id === item.id || comparison.session !== item.session) return;
        setComparison(item, comparison, "manual");
    }
    notify();
}

type CaptureContext = { trace?: DiagnosticRoundHandle; requestNumber?: number; toolStepIds?: string[]; trigger?: ProactiveDiagnostic["kind"]; bodyText?: string };

function releasePrefixBodies() {
    let retained = 0;
    for (const item of prefixBuffer.items().sort((a, b) => b.sentOrder - a.sentOrder)) {
        if (!item.body) continue;
        if (retained + item.bodyChars <= PREFIX_BODY_BUDGET) {
            retained += item.bodyChars;
            continue;
        }
        item.body = undefined;
        item.markers = [];
        item.bodyReleased = true;
        item.summary = "正文及差异片段因内存预算释放，已计算的差异指标仍可查看。";
    }
}

export function captureCacheRequest(payload: LlmRequestPayload, session?: string, requestId?: string, source?: DiagnosticRequestSource, context?: CaptureContext) {
    if (!enabled || !session) return;
    // Do not retain headers, credentials in URLs, or background requests.
    const endpoint = payload.url.split(/[?#]/)[0].replace(/\/\/[^/]*@/, "//");
    const bodyText = context?.bodyText ?? JSON.stringify(payload.body);
    const bodyReleased = bodyText.length > PREFIX_BODY_BUDGET;
    const body = bodyReleased ? undefined : JSON.parse(bodyText) as Record<string, unknown>;
    const coverage = payload.opusCachePolicy?.history?.coverage;
    if (coverage && body) verifyCoverage(coverage, payload.url, body);
    const current: CacheSnapshot = { opusRound: payload.opusRound, history: payload.opusCachePolicy?.history,
        id: requestId ?? crypto.randomUUID(), time: new Date().toISOString(), session, endpoint, body,
        diagnosticRoundId: context?.trace?.id, requestNumber: context?.requestNumber, toolStepIds: context?.toolStepIds,
        trigger: context?.trigger, sentOrder: nextDiagnosticOrder(), model: typeof payload.body.model === "string" ? payload.body.model : undefined,
        bodyChars: bodyText.length, bodyReleased, providerKind: payload.providerKind, source,
        markers: bodyReleased ? [] : payload.messagesForLog.map(message => message.marker), summary: "" };
    // The mutable UI comparison can point to an arbitrary sample. Keep a separate
    // link to the actual preceding main, including failed and unsaved attempts.
    const cycle = current.history?.cycleId;
    if (cycle && coverage) {
        current.previousCycleRequest = prefixBuffer.items()
            .filter(p => p.history?.cycleId === cycle && p.session === session &&
                p.source?.kind !== "tool_result" && p.source?.kind !== "follow_up")
            .sort((a,b) => b.sentOrder-a.sentOrder)[0]?.id;
    }
    if (!prefixBuffer.add(current, context?.trace)) return;
    defaultComparison(current);
    releasePrefixBodies();
    notify();
    return current.id;
}

export function finishCacheRequest(id: string, outcome: string, status?: number, usage?: Record<string, unknown>) {
    const item = prefixBuffer.get(id);
    if (!item) return;
    const details = usage?.prompt_tokens_details as Record<string, unknown> | undefined;
    const cached = details?.cached_tokens ?? usage?.cachedContentTokenCount ?? usage?.cache_read_input_tokens;
    const input = usage?.prompt_tokens ?? usage?.promptTokenCount ?? (typeof usage?.input_tokens === "number"
        ? usage.input_tokens + Number(usage.cache_creation_input_tokens ?? 0) + Number(usage.cache_read_input_tokens ?? 0) : undefined);
    item.response = { completedAt: new Date().toISOString(), elapsedMs: Date.now() - Date.parse(item.time), status, outcome,
        cachedTokens: typeof cached === "number" ? cached : undefined,
        inputTokens: typeof input === "number" ? input : undefined, cacheReported: typeof cached === "number" };
    prefixBuffer.finish(id);
    notify();
}

/** Read a clone only when diagnostics are enabled; never consume the caller's response. */
export async function captureCacheResponse(id: string, response: Response, ticket?: OpusTicket,
    onOutcome?: (outcome: string, usage?: Record<string, unknown>) => void) {
    let generation: string | undefined, provider: string | undefined, model: string | undefined;
    let ended = false, failed = false;
    const finish = (outcome: string) => {
        if (id) finishCacheRequest(id, outcome, response.status, usage);
        if (ticket) recordOpus(ticket, outcome, usage, generation, provider, model);
        onOutcome?.(outcome, usage);
    };
    let usage: Record<string, unknown> | undefined;
    const inspect = (text: string) => {
        try {
            if (text === "[DONE]") { ended = true; return; }
            const value = JSON.parse(text);
            if (value.error) failed = true;
            if (typeof value.id === "string") generation = value.id;
            if (typeof value.provider === "string") provider = value.provider;
            if (typeof value.model === "string") model = value.model;
            const found = value.usage ?? value.usageMetadata;
            if (found && typeof found === "object") usage = { ...usage, ...found };
        } catch { /* SSE markers and incomplete/error payloads have no usage. */ }
    };
    const reader = response.body?.getReader();
    if (!reader) { finish("empty"); return; }
    const decoder = new TextDecoder();
    const streaming = response.headers.get("content-type")?.includes("text/event-stream");
    let buffer = "";
    try {
        while (true) {
            const { done, value } = await reader.read();
            buffer += decoder.decode(value, { stream: !done });
            if (streaming) {
                const lines = buffer.split(/\r?\n/); buffer = lines.pop() || "";
                for (const line of lines) if (line.startsWith("data:")) inspect(line.slice(5).trim());
            }
            if (buffer.length > 2_000_000) {
                void reader.cancel().catch(() => undefined);
                finish("diagnostic_limit"); return;
            }
            if (done) break;
        }
        if (streaming) { if (buffer.startsWith("data:")) inspect(buffer.slice(5).trim()); }
        else inspect(buffer);
        finish(!response.ok || failed ? "http_error" : ticket && streaming && !ended ? "interrupted" : "complete");
    } catch { finish("interrupted"); }
    finally { reader.releaseLock(); }
}

export type OpusTicket = { continuation?: boolean; round: string; status: string; time: number; id: string;
    session?: string; source?: DiagnosticRequestSource; trigger?: ProactiveDiagnostic["kind"]; requestNumber?: number;
    toolStepIds?: string[]; policy?: LlmRequestPayload["opusCachePolicy"]; modelName?: string };
export type OpusEntry = OpusTicket & {
    outcome: string; generation?: string; provider?: string; model?: string;
    input?: number; output?: number; read?: number; write?: number; normal?: number;
    cost?: number; estimate?: number; thinking?: number;
};
const opusBuffer = createDiagnosticRoundBuffer<OpusEntry>(OPUS_ROUND_LIMIT, notify);
const completedTickets = new WeakSet<OpusTicket>();
const seenGenerations = new Set<string>();
export function startOpusCapture(ticket: OpusTicket, trace?: DiagnosticRoundHandle) {
    opusBuffer.add({ ...ticket, outcome: "pending" }, trace, ticket.round);
    notify();
}
export function clearOpusLedger() { opusBuffer.clear(); notify(); }
export function getOpusLedger() {
    return opusBuffer.groups().filter(group => group.entries.length).map(group => ({
        ...group,
        total: !group.inFlight && group.entries.every(e => e.cost != null && e.outcome === "complete")
            ? group.entries.reduce((sum,e)=>sum+(e.cost??0),0) : undefined,
    }));
}

// Keep only billing metadata, even when full prompt diagnostics are disabled.
export function recordOpus(ticket: OpusTicket, outcome: string, usage?: Record<string, unknown>,
    generation?: string, provider?: string, model?: string) {
    if (completedTickets.has(ticket)) return;
    completedTickets.add(ticket);
    if (generation && seenGenerations.has(generation)) {
        opusBuffer.remove(ticket.id);
        notify();
        return;
    }
    if (generation) {
        seenGenerations.add(generation);
        if (seenGenerations.size > 1024) seenGenerations.delete(seenGenerations.values().next().value!);
    }
    const number = (v: unknown) => typeof v==="number" && Number.isFinite(v) && v>=0 ? v : undefined;
    const details = usage?.prompt_tokens_details as Record<string, unknown> | undefined;
    const input = number(usage?.prompt_tokens), output = number(usage?.completion_tokens);
    const read = number(details?.cached_tokens), write = number(details?.cache_write_tokens);
    if (outcome === "complete" && !ticket.continuation) observeWrite(ticket.round,write,read);
    const thinking = number((usage?.completion_tokens_details as Record<string,unknown>)?.reasoning_tokens);
    const normal = input!=null && read!=null && write!=null && input>=read+write ? input-read-write : undefined;
    const rate = ticket.status.endsWith("1h") ? 8 : ticket.status.endsWith("5m") ? 5 : undefined;
    const estimate = normal!=null && output!=null && (write===0 || rate!=null) && outcome==="complete"
        ? (normal*4 + (read??0)*0.2 + (write??0)*(rate??0) + output*20)/1e6 : undefined;
    const item = opusBuffer.get(ticket.id);
    if (item) Object.assign(item, {outcome,generation,provider,model,input,output,read,write,normal,thinking,estimate,cost:number(usage?.cost)});
    opusBuffer.finish(ticket.id);
    notify();
}
