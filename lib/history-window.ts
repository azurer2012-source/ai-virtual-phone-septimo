import { estimateTokens } from "./token-counter";
import type { ChatMessage } from "./chat-storage";
import type { LlmRequestMessage } from "./llm-provider-adapter";

type Item = { tokens: number } & ({ kind: "entry"; sourceTag: string; entryId: string; length?: number; direct?: boolean; category?: string; eventText?: string } | { kind: "history"; msgIdx: number });
// A bounded record of the cut, not a global list of consumed interactions.
type MomentCut = { excluded: string[]; overflow?: boolean; previous?: string; carried?: string[] };
type Anchor = { start: string; end: string; digest: string[]; version: string; writes: number; round: string; at: number;
    pendingBills?: { id: string; laterWrites: number }[];
    momentCut?: MomentCut; momentPrefix?: string[]; cycleId?: string; cycleStartedAt?: number; offlineTimes?: Record<string, string> };
export type HistoryWindowDiagnostic = {
    state: "built" | "rebuilt" | "reused" | "paused" | "observing" | "unavailable" | "disabled";
    reason?: "first" | "limit" | "settings" | "rewrite_pause" | "validation_pause" | "validation" | "not_enabled";
    cycleId?: string;
    cycleStartedAt?: number;
    windowSummary?: string;
    coverage?: EventCoverage;
};
export type WindowJob = { retry?: boolean; saved?: (offlineTurnId?: string) => void };
type Wire = { role: string; content: unknown; tool_calls?: unknown };
type EventGroup = { count: number; direct: number; expected?: string; parts?: string; invalidIdentity?: boolean; sources: string[]; tags: string[]; categories: string[] };
type Draft = {
    key: string; version: string; mode: string; budget: number; growth: number; enabled: boolean;
    blocked?: boolean; continuation?: boolean; old?: Anchor; job: WindowJob; round: string; observe: boolean;
    start?: string; end?: string; ids?: string[]; size?: number; baseSize?: number;
    reason?: string; keep?: boolean; proposed?: Anchor; failed?: boolean;
    alternative?: LlmRequestMessage[]; original?: LlmRequestMessage[];
    stats?: string; sent?: LlmRequestMessage[]; first?: string[];
    diagnostic?: HistoryWindowDiagnostic;
    ordinaryOffline?: boolean;
    toolFailed?: boolean;
    toolAuthFailed?: boolean;
    implicit?: boolean;
    events?: Map<number, EventGroup>;
    rendered?: string[]; pendingInput?: boolean; inputKeys?: string[];
    momentPrefix?: string[];
    momentCut?: MomentCut;
    movedLateMoment?: boolean;
    completeReplies?: Set<number>;
};
const latest = new Map<string, string>();
const observed = new Map<string, string[]>();
const prefix = "float.history.v1.";
// Local change detector only. Never used for authentication or sent to the provider.
export function fingerprint(value: unknown) {
    const text = JSON.stringify(value) ?? "";
    let a = 2166136261, b = 5381;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        a = Math.imul(a ^ c, 16777619);
        b = Math.imul(b, 33) ^ c;
    }
    return (a >>> 0).toString(36) + "." + (b >>> 0).toString(36);
}
function read(key: string): Anchor | undefined {
    try {
        const data = JSON.parse(localStorage.getItem(key) || "null");
        if (data?.start && data.end && Array.isArray(data.digest)) return data;
    } catch { /* unavailable storage */ }
}
// A broken boundary must not turn every other request into a paid cold start.
const guardPrefix = "float.history.guard.";
function failures(key: string): number {
    try {
        const g = JSON.parse(localStorage.getItem(guardPrefix + key) || "null");
        return g && (g.count >= 2 || Date.now() - g.at < 3600000) ? g.count : 0;
    } catch { return 0 }
}
export const pauseEvent = "float-history-pause-change";
function notifyPause() {
    if (typeof window !== "undefined") window.dispatchEvent(new Event(pauseEvent));
}
export function pausedWindows() {
    const paused = new Map<string, "validation" | "rewrite">();
    try {
        for (const key of Object.keys(localStorage)) {
            if (key.startsWith(guardPrefix + prefix)) {
                const anchor = key.slice(guardPrefix.length);
                if (failures(anchor) >= 2) paused.set(anchor, "validation");
            } else if (key.startsWith(prefix) && (read(key)?.writes ?? 0) >= 2) {
                paused.set(key, "rewrite");
            }
        }
    } catch { /* storage unavailable */ }
    return paused;
}
export function resumeHistory() {
    for (const key of pausedWindows().keys()) {
        localStorage.removeItem(key);
        localStorage.removeItem(guardPrefix + key);
    }
    notifyPause();
}
export function isCurrentWindow(d: Draft) {
    return latest.get(d.key) === d.round;
}
export function beginWindow(job: WindowJob, scope: unknown[], version: unknown, mode: string,
    budget: number, growth: number, enabled: boolean, observe: boolean, round: string): Draft {
    const key = prefix + fingerprint(scope);
    const old = enabled ? read(key) : undefined;
    const d: Draft = {
job, key, old, version: fingerprint([version, budget, growth]), mode, budget, growth,
        enabled, observe, round
};
    if (enabled) {
        try {
            const probe = prefix + "probe." + round;
            localStorage.setItem(probe, "1");
            localStorage.removeItem(probe);
        } catch {
            d.enabled = false;
            d.failed = true;
            d.reason = "无法保存锚点";
            return d;
        }
        d.blocked = failures(key) >= 2;
        latest.set(key, round);
        job.saved = turn => {
            if (!isCurrentWindow(d)) return;
            latest.delete(key);
            try {
                const current = read(key);
                if (d.blocked || current?.round !== old?.round || (current?.writes ?? 0) >= 2 ||
                    (!d.implicit && failures(key) >= 2)) return;
                if (d.proposed && !d.failed) {
                    // A previous request may have reported usage since beginWindow.
                    // Replay this round's action against the latest committed counter.
                    if (current && d.keep && !d.implicit && d.proposed.at - current.at < 3_600_000) {
                        carryBills(current, d.proposed);
                    }
                    localStorage.setItem(key, JSON.stringify(d.proposed));
                    const coverage = d.diagnostic?.coverage;
                    if (coverage) {
                        coverage.saved = true;
                        if (typeof turn === "string" && turn.trim() && !turn.startsWith("offline_pending_")) coverage.savedPair = pairKey(turn);
                        try { saveListeners.get(coverage)?.(); } catch { /* Optional diagnostics only. */ }
                        finally { saveListeners.delete(coverage); }
                    }
                    localStorage.removeItem(guardPrefix + key);
                    if (d.proposed.writes >= 2) notifyPause();
                } else if (d.failed && !d.implicit) {
                    // Keep the last verified IDs and hashes for one retry, never replay saved text.
                    localStorage.setItem(guardPrefix + key, JSON.stringify({
                        count: failures(key) + 1, at: Date.now()
                    }));
                    if (failures(key) >= 2) notifyPause();
                }
            } catch { /* storage failure must not affect the saved chat */ }
        };
    }
    return d;
}
export function chooseStart(d: Draft, pool: Item[], history: ChatMessage[], base: number) {
    const id = (p: Item) => p.kind === "entry" ? fingerprint(["event", p.sourceTag, p.entryId]) : fingerprint(["msg", history[p.msgIdx].id]);
    const msg = (i: number) => pool[i]?.kind === "history" ? history[(pool[i] as { msgIdx: number }).msgIdx] : undefined;
    const sum = (i: number) => pool.slice(i).reduce((s, p) => s + p.tokens, 0);
    d.baseSize = sum(base);
    const old = d.old;
    const skip = (why: string) => { d.reason = why; d.end = undefined; return base };

    if (!Number.isSafeInteger(d.budget) || d.budget <= 0 || !Number.isSafeInteger(d.growth) || d.growth <= 0) return skip("预算未启用");
    if (d.failed) return base;
    if (d.blocked) return skip("连续两轮历史校验失败，已暂停，请在记忆设置恢复");
    if ((old?.writes ?? 0) >= 2) return skip("连续重写，已暂停，请在记忆设置恢复");
    if (!pool[base]) return skip("没有完整历史");
    const ids = pool.map(id);
    let start = base;
    if (d.enabled && old?.version === d.version) {
        const at = ids.indexOf(old.start);
        if (at < 0 || !ids.includes(old.end)) {
            if (!d.implicit) { d.failed = true; return skip("历史锚点已删除或隐藏") }
            d.reason = "历史起点变化，重新选取";
        } else if (sum(at) <= d.budget + d.growth) {
            start = at; d.keep = true;
        } else d.reason = "超过上限，开始新缓存周期";
    } else d.reason = old ? "设置变化，重选历史范围" : "首次建立历史缓存";
    const isBatch = (p: Item) => p.kind === "entry" && p.sourceTag === "recent_moments" &&
        p.entryId.startsWith("moment-batch:");
    let early: Item[] = [];
    if (d.keep && old && !d.implicit) {
        const cut = old.momentCut;
        const excluded = new Set(cut?.excluded);
        const carried = new Set(cut?.carried);
        let previous = cut?.previous ? ids.indexOf(cut.previous) : -1;
        if (previous < 0 && excluded.size) {
            for (let i = start - 1; i >= 0; i--) {
                if (excluded.has(ids[i])) { previous = i; break; }
            }
        }
        const floor = previous < 0 ? base : Math.min(previous + 1, base);
        early = pool.slice(0, start).filter((p,i) => isBatch(p) && !excluded.has(ids[i]) &&
            (i >= floor || carried.has(ids[i])));
        // Older anchors or a cut beyond the retained evidence cannot prove
        // which of these entries was already cropped. Use the normal window.
        const oldest = cut?.overflow ? ids.indexOf(cut.excluded[0]) : -1;
        if (early.length && (!cut || (cut.overflow && (oldest < 0 || floor <= oldest)))) {
            d.reason = "迟到互动超出可核对的历史边界，重选历史范围";
            d.keep = false;
        } else if (sum(start) + early.reduce((s,p) => s + p.tokens, 0) > d.budget + d.growth) {
            d.reason = "超过上限，开始新缓存周期";
            d.keep = false;
        }
        if (!d.keep) start = base;
        else if (cut) d.momentCut = { ...cut, carried: early.map(id) };
    }
    // A cut through an assistant group / tool exchange must move back to the initiating user.
    const safe = (i: number) => {
        if (i === 0) return true;
        let j = i;
        while (j < pool.length && !msg(j)) j++;
        const next = msg(j);
        if (!next || next.role !== "user" || next.nativeToolResult) return false;
        // Keep a user group intact even when events occur between its bubbles.
        let previous = i - 1;
        while (previous >= 0 && !msg(previous)) previous--;
        return msg(previous)?.role !== "user";
    };
    if (d.implicit && d.keep && !safe(start)) {
        d.keep = false;
        d.reason = "原起点不再是完整对话边界";
        start = base;
    }
    if (!d.keep && d.enabled) {
        while (start > 0 && !safe(start)) start--;
        if (sum(start) > d.budget + d.growth) {
            start = base;
            while (start < pool.length && !safe(start)) start++;
        }
    }
    if (d.enabled && (start >= pool.length || !safe(start))) { d.failed = true; return skip("无安全分组边界") }
    // A committed interaction can first become visible in another tab after B
    // was sent (or have an earlier timestamp after clock correction). Preserve
    // only membership of the bounded, covered part, never the old text.
    if (d.enabled && !d.keep && !d.implicit) {
        const excluded = pool.slice(0, start).filter(isBatch).map(id);
        d.momentCut = { excluded: excluded.slice(-128), overflow: excluded.length > 128, previous: ids[start - 1] };
    }
    const startId = ids[start];
    if (d.keep && old && !d.implicit) {
        const stop = ids.indexOf(old.end);
        const known = new Set(old.momentPrefix);
        const late = early.concat(pool.slice(start, stop).filter(p => isBatch(p) && !known.has(id(p))));
        if (late.length) {
            const move = new Set(late);
            const ordered = pool.slice(0, stop + 1).filter(p => !move.has(p)).concat(late);
            ordered.forEach((p,i) => { pool[i] = p; });
            start -= early.length;
            d.movedLateMoment = true;
        }
    }
    const selected = pool.slice(start);
    const chats = selected.flatMap(p => p.kind === "history" ? [history[p.msgIdx]] : []);
    d.ids = chats.map(m => fingerprint(["msg", m.id]));
    d.size = sum(start);
    if (d.mode === "线下" && !d.implicit && d.enabled) {
        d.pendingInput = chats.at(-1)?.role === "user" && chats.at(-1)?.id?.startsWith("offline_pending_");
        d.inputKeys = chats.map(m => fingerprint(m.content?.trim()));
        d.events = new Map();
        d.completeReplies = new Set();
        let index = 0;
        const identities = new Set<string>();
        const parts: string[] = [];
        const finish = () => {
            const group = d.events!.get(index);
            if (group && group.count === parts.length) {
                group.expected = fingerprint(parts.join("\n\n"));
                group.parts = fingerprint(parts);
            }
            parts.length = 0;
        };
        for (const item of selected) {
            if (item.kind === "history") { finish(); index++; continue }
            const group: EventGroup = d.events.get(index) ?? { count: 0, direct: 0, sources: [], tags: [], categories: [] };
            const category = item.direct ? "direct" : item.category ?? "other";
            const source = fingerprint([category, id(item)]);
            // story-storage derives the projection from the persisted assistant message.
            if (category === "story" && (item.sourceTag !== "recent_events" ||
                !/^story_projection_story_msg_\d+_[a-z0-9]+$/.test(item.entryId))) group.invalidIdentity = true;
            if (category === "direct" && (item.sourceTag !== "recent_chat" ||
                item.entryId?.startsWith("offline_pending_"))) group.invalidIdentity = true;
            if (category === "moments" && item.sourceTag !== "recent_moments") group.invalidIdentity = true;
            if (!item.entryId?.trim() || !item.sourceTag?.trim() || identities.has(item.entryId)) group.invalidIdentity = true;
            if (category === "moments" && item.entryId?.startsWith("moment-batch:")) {
                try {
                    const [post, batch, at] = JSON.parse(item.entryId.slice("moment-batch:".length));
                    if (!post?.trim() || !batch?.trim() || !Number.isFinite(at)) group.invalidIdentity = true;
                } catch { group.invalidIdentity = true; }
            }
            identities.add(item.entryId);
            group.sources.push(source);
            group.tags.push(item.sourceTag);
            group.categories.push(category);
            group.count++;
            if (item.direct) group.direct++;
            if (item.eventText != null) parts.push(item.eventText);
            d.events.set(index, group);
        }
        finish();
    }
    d.start = startId;
    if (new Set(ids.slice(start)).size !== selected.length) return skip("历史标识重复");
    // Last complete assistant text before the current input; never mark an unfinished tool exchange.
    const pending = new Set<string>();
    for (let i = 0; i < chats.length; i++) {
        const m = chats[i];
        for (const c of m.nativeToolCalls ?? []) pending.add(c.id);
        if (m.nativeToolResult && !pending.delete(m.nativeToolResult.toolCallId)) { d.end = undefined; return skip("孤立工具结果") };
        if ((!d.keep || d.completeReplies) && i < chats.length - 1 && !pending.size && m.role === "assistant" &&
            !m.nativeToolCalls?.length && m.content?.trim() && !m.isRetracted) {
            if (!d.keep) d.end = d.ids[i];
            if (m.id?.endsWith("_assistant") && chats[i-1]?.id === m.id.slice(0,-10) + "_user" && !chats[i-1].isRetracted) d.completeReplies?.add(i);
        }
    }
    if (pending.size) { d.end = undefined; return skip("工具链未闭合") }
    // Implicit caching needs a stable start only, never a Claude breakpoint.
    if (d.implicit) {
        if (!chats.length || d.size > d.budget + d.growth) return skip("没有可用的历史范围");
        d.proposed = { start: ids[start], end: ids[start], version: d.version, digest: [],
            writes: 0, at: Date.now(), round: d.round };
        return start;
    }
    if (d.keep) {
        d.end = old?.end;
        if (d.ids.indexOf(d.end ?? "") >= chats.length - 1) {
            d.failed = true;
            return skip("历史终点不再早于本轮");
        }
    }
    if (d.enabled && !d.end) return skip("缺少稳定回复");
    if (d.enabled && d.end) {
        const covered = selected.slice(0, selected.findIndex(p => p.kind === "history" && id(p) === d.end)).filter(isBatch);
        if (covered.length) d.momentPrefix = covered.map(id);
    }
    if (d.observe) {
        let text = 0, events = 0, args = 0, result = 0, meta = 0, count = 0;
        const dream = new Set<string>(), notes: string[] = [];
        for (const p of selected) {
            if (p.kind === "entry") { events += p.length ?? 0; continue }
            const m = history[p.msgIdx];
            if (m.nativeToolResult) {
                result += m.nativeToolResult.content.length;
                if (dream.has(m.nativeToolResult.toolCallId)) notes.push("Dream #" + p.msgIdx + " 长" + m.content.length);
            } else text += m.content.length;
            for (const c of m.nativeToolCalls ?? []) {
                count++;
                args += JSON.stringify(c.args ?? {}).length;
                if (c.name.toLowerCase().includes("dream")) dream.add(c.id);
                meta += c.thoughtSignature?.length ?? 0;
            }
            meta += JSON.stringify(m.nativeToolOpenRouterReasoningDetails ?? "").length - 2;
        }
        d.stats = "候选历史字符数 事件 " + events + " / 正文 " + text + " / 历史调用 " + count + " 次 / 参数 " + args + " / 结果 " + result + " / 关联 " + meta + " " + notes.join(" ");
    }
    return start;
}
export function renderingKey(m: LlmRequestMessage) {
    return fingerprint([m.marker, m.role, m.content]);
}
export function rememberRendering(d: Draft, list: LlmRequestMessage[]) {
    try { d.rendered = list.map(renderingKey); } catch { /* optional */ }
}
function source(m?: LlmRequestMessage) {
    if (m?.role === "tool") return "工具结果";
    if (m?.role === "assistant" && m.toolCalls?.length) return "工具参数或签名";
    if (m?.marker?.includes("ShortTerm Event")) return "近期事件";
    return "历史消息";
}
function region(messages: LlmRequestMessage[]) {
    const open = messages.findIndex(m => m.marker?.includes("shortTermMemory-open"));
    const close = messages.findIndex(m => m.marker?.includes("shortTermMemory-close"));
    return { open, close };
}
export function applyWindow(d: Draft, body: Record<string, unknown>, messages: LlmRequestMessage[],
    status: string, encode: (m: LlmRequestMessage) => Wire) {
    d.sent = undefined;
    const wire = body.messages as Wire[];
    const label = (d.continuation ? "工具后续 · " : "") + d.mode + " · ";
    const report = (why: string, used = false) => {
        const reason = d.reason;
        const paused = reason?.includes("已暂停");
        d.diagnostic = used ? {
            state: d.keep || d.continuation ? "reused" : d.old ? "rebuilt" : "built",
            reason: !d.keep && !d.continuation ? !d.old ? "first" : reason?.startsWith("超过上限") ? "limit" : "settings" : undefined,
            cycleId: d.proposed?.cycleId,
            cycleStartedAt: d.proposed?.cycleStartedAt,
        } : {
            state: paused ? "paused" : d.observe && !d.enabled && !d.failed ? "observing" : d.enabled || d.failed ? "unavailable" : "disabled",
            reason: paused ? reason?.startsWith("连续重写") ? "rewrite_pause" : "validation_pause"
                : d.failed || d.enabled ? "validation" : "not_enabled",
            cycleId: d.old?.cycleId,
            cycleStartedAt: d.old?.cycleStartedAt,
        };
        if (d.mode === "线下" && d.enabled && !d.implicit) {
            try { d.diagnostic.coverage = locateEvents(d, wire, open, used ? d.ids!.indexOf(d.end!) : -1); } catch { /* optional evidence */ }
        }
        if (d.observe) {
            const size = used ? d.size : d.baseSize;
            const max = d.enabled ? d.budget + d.growth : d.budget;
            d.diagnostic.windowSummary = "H " + d.budget + " / 上限 " + max + " / 当前估算 " + (size ?? "未知")
                + (!used ? " / 未启用增长区间" : " / 周期余量 " + (size === undefined ? "未知" : Math.max(0, max - size) + " token"));
        }
        return label + why + (d.observe ? " · " + d.diagnostic.windowSummary + " · " + (d.stats ?? "") : "") + " · " + status;
    };
    const fail = (why: string) => { d.failed = true; d.reason = why; return report("常规历史 · " + why) };
    const { open, close } = region(messages);
    if (d.observe && !d.enabled && !d.failed) {
        const before = observed.get(d.key);
        const hashes = [fingerprint(body.tools), ...wire.slice(0, close > 0 ? close : wire.length).map(fingerprint)];
        const at = before ? hashes.findIndex((v, i) => v !== before[i]) : -1;
        const diff = !before ? "首次观察" : at < 0 ? (before.length === hashes.length ? "历史未变" : "历史缩短") :
            at === 0 ? "工具定义变化" : at <= open + 1 ? "固定区变化" : "首处变化 " + source(messages[at - 1]) + " #" + (at - 1);
        observed.set(d.key, hashes);
        return report("仅观察 · " + diff);
    }
    if (d.failed || !d.end || !d.start || !d.ids) return report("常规历史 · " + (d.reason ?? "未启用"));
    if (status !== "固定前缀 1h" || open < 0 || close <= open) return fail("A 或历史标签无效");
    if (messages.slice(open + 1, close).some(m => m.marker?.includes("protocol:synthesized-tool-result")) && !d.alternative)
        return fail("工具配对不完整");
    const alt = d.alternative ?? messages;
    const r = region(alt);
    if (r.open < 0 || r.close <= r.open) return fail("历史区间标签丢失");
    // The assembler can merge leading short-term events into the system message
    // containing A. Stage its replacement until every check (including B) passes.
    let opening = messages[open];
    let encodedOpening = wire[open];
    if (d.alternative) {
        const original = d.original!;
        const o = region(original);
        // Fail closed if plugin edits or merging make the replacement range ambiguous.
        const same = (x: LlmRequestMessage[], y: LlmRequestMessage[]) => JSON.stringify(x.map(encode)) === JSON.stringify(y.map(encode));
        if (o.open < 0 || o.close <= o.open) return fail("原始历史标签丢失");
        if (!same(original.slice(o.open, o.close + 1), messages.slice(open, close + 1)))
            return fail("插件修改了历史区或边界");
        if (!same([original[o.close]], [alt[r.close]])) return fail("历史结束边界变化");
        const candidate = alt[r.open];
        if (!same([opening], [candidate])) {
            const tag = "<shortTermMemory>";
            const left = opening.content, right = candidate.content;
            if (opening.role !== "system" || candidate.role !== "system" ||
                typeof left !== "string" || typeof right !== "string" ||
                !left.includes(tag) || left.split(tag).length !== 2 || right.split(tag).length !== 2 ||
                left.slice(0, left.indexOf(tag)) !== right.slice(0, right.indexOf(tag)) ||
                opening.opusEnd !== candidate.opusEnd)
                return fail("短期记忆标签或前置文本变化");
            if (opening.opusEnd) {
                const parts = encodedOpening.content;
                if (!Array.isArray(parts) || parts[0]?.text !== opening.opusEnd ||
                    !parts[0].cache_control || left.indexOf(tag) < opening.opusEnd.length)
                    return fail("固定断点与短期记忆重叠");
                encodedOpening = { ...encodedOpening, content: [parts[0], { type: "text", text: right.slice(opening.opusEnd.length) }] };
            } else encodedOpening = encode(candidate);
            opening = candidate;
        }
    }
    if (messages.slice(0, open + 1).every(m => !("opusEnd" in m && m.opusEnd))) return fail("A 位于历史之后");
    const mid = alt.slice(r.open + 1, r.close);
    if (mid.some(m => m.marker?.includes("protocol:synthesized-tool-result") || m.marker?.includes("protocol:orphan-tool-result")))
        return fail("历史工具配对变化");
    const end = d.ids.indexOf(d.end);
    // Mark only the final text of a complete, persisted group. Indexes here
    // map back to this slice's stable IDs; they never survive across turns.
    const pos = mid.findIndex(m => m.marker?.split(" + ").at(-1) === "History [" + end + "]");
    if (end < 0 || pos < 0) return fail("B 边界被合并或隐藏");
    const blocks = mid.map(encode);
    const last = blocks[pos];
    if (last.role !== "assistant" || last.tool_calls || typeof last.content !== "string" || !last.content.trim())
        return fail("B 无稳定文本");
    const digest = [fingerprint([body.tools, body.reasoning]), ...wire.slice(0, open).map(fingerprint), fingerprint(encodedOpening),
        ...blocks.slice(0, pos + 1).map(fingerprint)];
    const expected = d.first ?? (d.keep ? d.old?.digest : undefined);
    if (expected) {
        const index = digest.findIndex((v, i) => v !== expected[i]);
        if (index >= 0 || digest.length !== expected.length)
            return fail(index === 0 ? "工具或推理参数变化" : index > 0 && index === open + 1 ? "短期记忆起始块变化" : index > 0 && index <= open ? "固定区变化" : "历史前缀变化 " + source(mid[index - open - 2]) + " #" + (index < 0 ? digest.length : index));
    }
    d.first = digest;
    last.content = [{ type: "text", text: last.content, cache_control: { type: "ephemeral", ttl: "1h" } }];
    d.sent = [...messages.slice(0, open), opening, ...mid, ...messages.slice(close)];
    wire.splice(open, close - open, encodedOpening, ...blocks);
    const at = Date.now();
    const warmReuse = !!d.keep && !!d.old && at - d.old.at < 3_600_000;
    d.proposed ??= { start: d.start, end: d.end, digest, version: d.version, writes: warmReuse ? (d.old?.writes ?? 0) : 0, round: d.round, at,
        ...(d.momentCut ? { momentCut: d.momentCut } : {}),
        ...(d.momentPrefix ? { momentPrefix: d.momentPrefix } : {}),
        cycleId: d.keep ? d.old?.cycleId : d.round, cycleStartedAt: d.keep ? d.old?.cycleStartedAt : at };
    if (!d.continuation && warmReuse && !tracking.has(d.round)) {
        tracking.set(d.round, { key: d.key, state: d.proposed });
        if (tracking.size > 100) tracking.delete(tracking.keys().next().value!);
    }
    return report((d.keep ? "沿用当前缓存周期" : d.reason + " · 写入 B") + "（命中看用量）", true);
}
export type HistoryDraft = Draft;

// Only count repeated large rewrites for unchanged, still-warm windows.
// Responses may arrive before or after the UI confirms durable storage.
const writeActions = new WeakMap<Anchor, "clear" | "increment">();
const tracking = new Map<string, { key: string; state: Anchor }>();
// A planned first write is owned by exactly one dispatched request. Its
// combined bill cannot identify which breakpoint was written.
const billOwners = new WeakMap<Anchor, { id: string; first: boolean }>();
export function bindTrialBill(d: Draft, id: string, first: boolean) {
    const state = tracking.get(d.round)?.state;
    if (state && state === d.proposed && !billOwners.has(state)) billOwners.set(state,{id,first});
}
// Keep only unresolved warm rounds and the number of increments after each.
// A clear supersedes all older bills. A planned C write is strictly neutral.
function carryBills(current: Anchor, next: Anchor) {
    const action = writeActions.get(next);
    const delta = action === "increment" ? 1 : 0;
    next.writes = action === "clear" ? 0 : current.writes + delta;
    const pending = action === "clear" ? [] : (current.pendingBills ?? []).map(b =>
        ({ id: b.id, laterWrites: b.laterWrites + delta }));
    if (!action && !billOwners.get(next)?.first && tracking.get(next.round)?.state === next)
        pending.push({ id: fingerprint(next.round), laterWrites: 0 });
    if (pending.length) next.pendingBills = pending.slice(-100);
    else delete next.pendingBills;
}

export function observeWrite(round: string, write?: number, readTokens?: number, id?: string) {
    const item = tracking.get(round);
    if (!item || write == null || readTokens == null) return;
    const owner = billOwners.get(item.state);
    if (owner && owner.id !== id) return;
    tracking.delete(round);
    if (owner?.first) return;
    const { key, state } = item;
    writeActions.set(state, write >= 1024 ? "increment" : "clear");
    state.writes = write >= 1024 ? state.writes + 1 : 0;
    const current = read(key);
    if (!current || current.cycleId !== state.cycleId || current.version !== state.version) return;
    const pending = current.pendingBills;
    const idHash = fingerprint(round);
    const index = pending?.findIndex(b => b.id === idHash) ?? -1;
    if (!pending || index < 0) return; // not saved yet, superseded, or outside the warm chain
    if (write >= 1024) {
        current.writes++;
        for (let i = 0; i < index; i++) pending[i].laterWrites++;
        pending.splice(index,1);
    } else {
        current.writes = pending[index].laterWrites;
        pending.splice(0,index+1);
    }
    if (!pending.length) delete current.pendingBills;
    try {
        localStorage.setItem(key, JSON.stringify(current));
        if (current.writes >= 2) notifyPause();
    } catch { /* optional diagnostics */ }
}

// Positions are one-based in the final request. Never infer event provenance from text.
const sourceKinds = ["direct","moments","story","reading","group","offline","other"] as const;
function counts(group: EventGroup) {
    return Object.fromEntries(sourceKinds.map(k => [k, group.categories.filter(t => t === k).length]));
}
type Segment = {
    counts?: Record<string, number>; unsupported?: boolean;
    side: "before" | "after" | "unknown"; form: "opening" | "single" | "mixed";
    direct: number; total: number; categories: string[]; reason?: string;
    message?: number; block?: number; chars?: number; tokens?: number;
};
type Fixed = {
    segment: number; end: number; parts?: string; source: string; input: string; pair?: string; reply?: number;
    adjacent: boolean; increment?: number; blocked?: string;
};
function pairKey(turn: string) {
    return fingerprint(["_user", "_assistant"].map(suffix => fingerprint(["msg", turn + suffix])));
}

export type EventCoverage = {
    trial?: { action: string; reason?: string; reply?: number; tool?: boolean };
    toolCheck?: { definitionsChanged: boolean; choiceChanged: boolean; failed: boolean; auth: boolean };
    segments?: Segment[]; fixed?: Fixed; mixedFixed?: Fixed; savedPair?: string; verified?: boolean; size?: number; guard?: boolean;
    budget: number; limit: number; remaining?: number;
    a?: number; aBlock?: number; b?: number; before: number; after: number; ambiguous: number;
    start?: number; end?: number; chars?: number; candidate?: number; candidateKey?: string; tokens?: number;
    retry?: boolean; saved?: boolean; previousRound?: string;
    state: "observe" | "skip";
    skip?: "missing" | "mixed" | "boundary" | "retry";
};
const saveListeners = new WeakMap<EventCoverage, () => void>();
export function onCoverageSaved(coverage: EventCoverage, listener: () => void) {
    if (coverage.saved) return;
    const existing = saveListeners.get(coverage);
    saveListeners.set(coverage, existing ? () => { try { existing(); } finally { listener(); } } : listener);
}

function locateEvents(d: Draft, wire: Wire[], open: number, end: number): EventCoverage {
    const limit = d.budget + d.growth;
    const result: EventCoverage = {
        budget: d.budget, limit, remaining: d.size == null ? undefined : Math.max(0, limit - d.size),
        before: 0, after: 0, ambiguous: 0, state: "observe", retry: d.job.retry,
        previousRound: d.keep ? d.old?.round : undefined,
    };
    for (let i = 0; i <= open; i++) {
        const parts = wire[i]?.content;
        if (!Array.isArray(parts)) continue;
        const block = parts.findIndex(p => p?.cache_control);
        if (block >= 0) { result.a = i + 1; result.aBlock = block + 1 }
    }
    result.size = d.size;
    result.guard = !!(d.old?.writes || d.proposed?.writes || d.blocked);
    const segments: Segment[] = result.segments = [];
    if (end < 0 || !d.sent || !d.events) {
        result.remaining = undefined;
        for (const group of d.events?.values() ?? []) {
            result.ambiguous += group.direct;
            segments.push({ side: "unknown", form: "mixed", reason: "window", direct: group.direct,
                total: group.count, counts: counts(group), categories: [...new Set(group.categories)] });
        }
        return { ...result, state: "skip", skip: "boundary" };
    }
    const sent = d.sent;
    const history = (i: number) => "History [" + i + "]";
    const b = sent.findIndex((m,i) => i > open && m.marker?.split(" + ").at(-1) === history(end));
    result.b = b + 1;
    const positions = new Map<string, number>();
    sent.forEach((m,i) => m.marker?.split(" + ").forEach(tag => {
        if (tag.startsWith("History [") || tag === "shortTermMemory-open" || tag === "shortTermMemory-close")
            positions.set(tag, positions.has(tag) ? -1 : i);
    }));
    const close = positions.get("shortTermMemory-close") ?? -1;
    const textAt = (i: number) => {
        const m = wire[i];
        return !m?.tool_calls && typeof m?.content === "string" && m.content.trim() ? m.content : undefined;
    };
    const legacy = () => {
        result.start = result.end = result.chars = result.candidate = result.tokens = undefined;
        result.candidateKey = undefined;
    };
    let passedFirst = false;
    let invalidIdentity = false;
    for (const [index, group] of d.events) {
        const firstAfter = index > end && !passedFirst;
        if (index > end) passedFirst = true;
        invalidIdentity ||= !!group.invalidIdentity;
        const leading = index === 0;
        const pos = leading ? open : (positions.get(history(index - 1)) ?? -1) + 1;
        const event = wire[pos], m = sent[pos];
        const supported = group.categories.every(k => k === "direct" || k === "moments" || k === "story");
        invalidIdentity ||= !supported || !group.parts;
        const segment: Segment = { counts: counts(group), unsupported: !supported, direct: group.direct, total: group.count, side: "unknown",
            categories: [...new Set(group.categories)], form: leading ? "opening" : new Set(group.categories).size > 1 ? "mixed" : "single" };
        segments.push(segment);
        let text = textAt(pos), block = 1;
        const tags = m?.marker?.split(" + ") ?? [];
        const sources = [...new Set(group.tags.map(t => "ShortTerm Event [" + t + "]"))];
        const openAt = tags.indexOf("shortTermMemory-open");
        const matching = JSON.stringify(leading ? tags.slice(openAt+1) : tags) === JSON.stringify(sources);
        if (leading) {
            const parts = event?.content;
            const a = m && "opusEnd" in m ? m.opusEnd : undefined;
            const right = a && Array.isArray(parts) && parts.length === 2 && parts[0]?.text === a &&
                parts[0]?.cache_control && parts[1]?.type === "text" ? parts[1].text : !a ? text : undefined;
            block = a ? 2 : 1;
            const delimiter = "<shortTermMemory>\n\n";
            const split = typeof right === "string" ? right.split(delimiter) : [];
            text = openAt >= 0 && split.length === 2 && (a ?? "") + right === m.content &&
                right.split("<shortTermMemory>").length === 2 ? split[1] : undefined;
        }
        if ((leading && positions.get("shortTermMemory-open") !== open) || close <= pos || (!leading && pos <= open) ||
            positions.get(history(index)) !== pos+1 || sent[pos+1]?.marker !== history(index) ||
            event?.role !== "system" || !matching || (pos > b) !== (index > end)) segment.reason = "mapping";
        else if (!text || group.expected !== fingerprint(text)) segment.reason = leading ? "opening" : "content";
        if (segment.reason) {
            result.ambiguous += group.direct;
            const earlier = result.fixed ?? result.mixedFixed;
            if (earlier && (pos < (earlier.reply ?? earlier.end+1) || close < 0 ||
                positions.get(history(index)) !== pos+1)) earlier.blocked = "mapping";
            continue;
        }
        segment.side = pos < b ? "before" : "after";
        segment.message = pos+1;
        segment.block = block;
        segment.chars = text!.length;
        segment.tokens = estimateTokens(text!);
        if (pos < b) { result.before += group.direct; continue }
        result.after += group.direct;
        if (!group.direct) continue;
        if (result.after > group.direct) { legacy(); result.skip = "boundary"; continue }
        result.start = result.end = pos+1;
        result.chars = segment.chars;
        result.tokens = segment.tokens;
        const gap = sent.slice(b+1,pos);
        const mixed = group.direct !== group.count;
        const eligibleMix = mixed && supported;
        const badBoundary = !d.pendingInput || index !== end+1+gap.length || gap.length % 2 ||
            gap.some((g,i) => g.marker !== history(end+i+1) || g.role !== (i%2 ? "assistant" : "user") ||
                !textAt(b+i+1) || (i%2 && !d.completeReplies?.has(end+i+1))) ||
            wire[pos+1]?.role !== "user" || !textAt(pos+1);
        if (mixed) result.skip = "mixed";
        else if (badBoundary) result.skip = "boundary";
        if (d.completeReplies?.has(index+1) && sent[pos+2]?.marker === history(index+1) &&
            positions.get(history(index+1)) === pos+2 && wire[pos+2]?.role === "assistant" && textAt(pos+2)) {
            result.candidate = pos+3;
            result.candidateKey = d.ids?.[index+1];
        }
        if (firstAfter && !badBoundary && (!mixed || eligibleMix) &&
            !segments.some(s => s.reason) && d.ids && d.inputKeys) {
            const reply = result.candidate;
            const candidate: Fixed = {
                segment: segments.length, end: pos+1, reply,
                parts: fingerprint([...d.events.values()].slice(0,segments.length).map(g => g.parts)),
                source: fingerprint([d.ids.slice(0,index), [...d.events.values()].slice(0,segments.length).map(g => g.sources)]),
                input: d.inputKeys[index], pair: reply ? fingerprint(d.ids.slice(index,index+2)) : undefined,
                // Only one new saved pair is eligible. Later system events may precede
                // the next pending input without moving the saved reply.
                adjacent: sent[close-1]?.marker === history(d.ids.length-1) && (reply
                    ? index+2 === d.ids.length-1 && close >= pos+4 &&
                        sent.slice(reply,close-1).every(m => m.role === "system" && m.marker?.startsWith("ShortTerm Event ["))
                    : close === pos+2 && index === d.ids.length-1),
                increment: reply ? wire.slice(b+1,reply).reduce((sum,v) => sum + estimateTokens(v.content as string),0) : undefined,
            };
            if (invalidIdentity) candidate.blocked = "identity";
            if (mixed) result.mixedFixed = candidate;
            else result.fixed = candidate;
        }
    }
    const f = result.fixed ?? result.mixedFixed;
    if (f && !d.rendered) f.blocked = "mapping";
    if (f && d.rendered) {
        if (sent.slice(0,f.reply ?? f.end+1).some((m,i) =>
            d.rendered![i] !== renderingKey(m))) f.blocked = "plugin";
    }
    if (result.retry) result.skip = "retry";
    else if (result.ambiguous) result.skip = "boundary";
    else if (!result.after) result.skip = "missing";
    if (result.skip) result.state = "skip";
    return result;
}

// Temporary evidence only. Ignore changes beyond the checked prefix.
const trialDrafts = new WeakMap<object, Draft>();
export function trialDraft(body: object) { return trialDrafts.get(body); }
export function trialWindowCurrent(d: Draft) {
    const anchor = read(d.key);
    return isCurrentWindow(d) && !d.blocked && !failures(d.key) && !anchor?.writes &&
        anchor?.round === d.old?.round && (!d.keep || (!!anchor && anchor.version === d.version &&
            anchor.end === d.end && anchor.cycleId === d.old?.cycleId &&
            fingerprint(anchor.digest) === fingerprint(d.old?.digest)));
}
const markedPackets = new WeakMap<EventCoverage, string>();
export function sealMarkedPacket(c: EventCoverage, text: string) {
    markedPackets.set(c, fingerprint(text));
}
const seals = new WeakMap<EventCoverage, { route: string; messages: string[]; key: string; round?: string }>();
function evidence(url: string, body: Record<string, unknown>) {
    const { messages, ...params } = body;
    return { route: fingerprint([url, params]), messages: Array.isArray(messages) ? messages.map(fingerprint) : [] };
}
export function sealCoverage(c: EventCoverage | undefined, url: string, body: Record<string, unknown>, d: Draft) {
    if (d.ordinaryOffline) trialDrafts.set(body,d);
    if (!c) return;
    try { seals.set(c, { ...evidence(url, body), key: d.key, round: d.old?.round }); } catch { /* no evidence */ }
}
export function verifyCoverage(c: EventCoverage, url: string, body: Record<string, unknown>, checkOnly = false) {
    // Only the previously verified, byte-reversible packet is eligible here.
    const packet = markedPackets.get(c);
    if (!checkOnly && packet && packet === fingerprint(JSON.stringify(body)) && url === "https://openrouter.ai/api/v1/chat/completions") {
        c.verified = true;
        return;
    }
    const expected = seals.get(c), actual = evidence(url,body);
    if (expected && !c.saved) {
        const anchor = read(expected.key);
        if (anchor?.round !== expected.round || anchor?.writes || failures(expected.key) >= 2) c.guard = true;
    }
    const wire = body.messages as Wire[];
    const changed = expected?.messages.findIndex((m,i) => m !== actual.messages[i]) ?? 0;
    const marks: unknown[] = [];
    JSON.stringify(body,(key,value) => { if (key === "cache_control") marks.push(value); return value });
    const mark = (n = 0,i = 1) => {
        const parts = wire?.[n-1]?.content;
        return Array.isArray(parts) && parts[i-1]?.cache_control;
    };
    const valid = expected?.route === actual.route && url === "https://openrouter.ai/api/v1/chat/completions" &&
        body.model === "anthropic/claude-opus-5.5" && marks.length === 2 &&
        marks[0] === mark(c.a,c.aBlock) && marks[1] === mark(c.b) &&
        marks.every(m => !!m && typeof m === "object" && "type" in m && m.type === "ephemeral" && "ttl" in m && m.ttl === "1h");
    const f = c.fixed ?? c.mixedFixed;
    const verified = valid && (changed < 0 || changed >= (f?.reply ?? (f ? f.end+1 : c.b ?? 0)));
    if (checkOnly) return verified;
    c.verified = verified;
    for (const s of c.segments ?? []) {
        if (!s.message || s.side === "unknown" || expected?.messages[s.message-1] === actual.messages[s.message-1]) continue;
        c[s.side] -= s.direct;
        c.ambiguous += s.direct;
        s.side = "unknown";
        s.reason = "wire";
        const content = s.form === "opening" ? undefined : wire?.[s.message-1]?.content;
        s.chars = typeof content === "string" ? content.length : undefined;
        s.tokens = typeof content === "string" ? estimateTokens(content) : undefined;
    }
    if (!c.verified || c.ambiguous) {
        c.state = "skip";
        c.skip = "boundary";
        c.start = c.end = c.chars = c.candidate = c.tokens = undefined;
        c.candidateKey = undefined;
    }
}
