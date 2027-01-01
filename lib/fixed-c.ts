import type { LlmRequestPayload } from "./llm-provider-adapter";
import { bindTrialBill, sealMarkedPacket, fingerprint, onCoverageSaved, trialWindowCurrent, verifyCoverage,
    type HistoryDraft, type EventCoverage } from "./history-window";

export const fixedCSetting = "float.offline.fixedC.v1";
export function fixedCEpoch() {
    try {
        const value = localStorage.getItem(fixedCSetting) || "";
        return /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value) ? value : "";
    } catch { return ""; }
}
export function setFixedC(enabled: boolean) {
    if (enabled) localStorage.setItem(fixedCSetting, crypto.randomUUID());
    else localStorage.removeItem(fixedCSetting);
    active.clear();
}

// Keep the local preference, but revoke every proof (including other tabs'
// in-flight saves) when the underlying B setting is switched off.
export function invalidateFixedC() {
    active.clear();
    if (!fixedCEpoch()) return;
    try { setFixedC(true); } catch {
        try { setFixedC(false); } catch { /* unavailable storage */ }
    }
}

// The durable part is only a one-use ownership token. Neither a refreshed tab
// nor restored diagnostics can reconstruct the in-memory proof of a winning save.
type Proof = {
    epoch: string; cycle: string; owner: string; round: string; at: number;
    phase: "waiting" | "observed" | "fixed"; size: number;
    source?: string; input?: string; pair?: string; event?: string; prefix?: string;
    end?: number; reply?: number; tools: string; choice: string;
};
const active = new Map<string, Proof>();
const mainProof = new WeakMap<object, Proof>();
// Saved proofs never capture the draft or request body. A late failure may
// invalidate this receipt, never a newer one belonging to another round.
const failed = new WeakSet<EventCoverage>();
const invalidate = new WeakMap<EventCoverage, () => void>();
export function failTrial(c?: EventCoverage) {
    if (c && !c.trial?.tool) {
        failed.add(c);
        invalidate.get(c)?.();
    }
}
function advanceOnSave(c: EventCoverage, key: string, next: Proof) {
    invalidate.set(c, () => {
        if (active.get(key) === next) active.delete(key);
    });
    onCoverageSaved(c, () => {
        if (failed.has(c) || !c.savedPair || fixedCEpoch() !== next.epoch) return;
        const anchor = JSON.parse(localStorage.getItem(key) || "null");
        if (anchor?.round !== next.round || anchor.writes) return;
        if (next.phase === "observed") next.pair = c.savedPair;
        active.set(key,next);
    });
}
export function noteOfflineObResult(d: HistoryDraft, success: boolean, detail: string) {
    if (success && !/OB-E\d+/.test(detail)) return;
    d.toolFailed = true;
    if (/\b(401|403)\b|unauthori[sz]ed|鉴权失败/i.test(detail)) d.toolAuthFailed = true;
}
const toolBasis = new WeakMap<object, { tools: string; choice: string }>();
export function noteTrialTools(d: HistoryDraft, body: Record<string, unknown>) {
    const c = d.diagnostic?.coverage;
    if (!c) return;
    const tools = fingerprint(body.tools), choice = fingerprint(body.tool_choice);
    if (!d.continuation) {
        toolBasis.set(d.job,{tools,choice});
        return;
    }
    const main = toolBasis.get(d.job);
    if (main) c.toolCheck = { definitionsChanged: main.tools !== tools, choiceChanged: main.choice !== choice,
        failed: !!d.toolFailed, auth: !!d.toolAuthFailed };
}

type Receipt = Pick<Proof, "cycle" | "owner" | "round">;

// IndexedDB serializes readwrite transactions across pages. Never release a
// claim by elapsed time. A new B can replace the single receipt for this scope.
function claim(d: HistoryDraft, epoch: string, cycle: string, owner: string, prior?: Proof) {
    return new Promise<boolean>((resolve) => {
        let done = false;
        let db: IDBDatabase | undefined;
        const finish = (ok: boolean) => {
            done = true;
            clearTimeout(timeout);
            db?.close();
            resolve(ok);
        };
        const timeout = setTimeout(() => finish(false), 1500);
        const open = indexedDB.open("FloatOfflineFixedC", 1);
        open.onerror = open.onblocked = () => finish(false);
        open.onupgradeneeded = () => open.result.createObjectStore("receipts");
        open.onsuccess = () => {
            db = open.result;
            if (done) return db.close();
            try {
                const tx = db.transaction("receipts", "readwrite", { durability: "strict" });
                const store = tx.objectStore("receipts");
                let accepted = false;
                tx.onabort = () => finish(false);
                tx.oncomplete = () => finish(accepted);
                const read = store.get(d.key);
                read.onsuccess = () => {
                    if (done || fixedCEpoch() !== epoch || !trialWindowCurrent(d)) return;
                    const row = read.result as Receipt | undefined;
                    if (d.keep) {
                        if (!row || row.cycle !== cycle || row.round !== fingerprint(d.old?.round)) return;
                        // Consume the previous token even when this page lacks
                        // proof. An interrupted or competing attempt cannot retry.
                        accepted = !!prior && prior.owner === row.owner && fingerprint(prior.round) === row.round &&
                            prior.cycle === cycle && prior.epoch === epoch;
                    } else {
                        if (row?.cycle === cycle || d.proposed?.cycleId !== d.round) return;
                        accepted = true;
                    }
                    store.put({ cycle, owner, round: fingerprint(d.round) }, d.key);
                };
            } catch { finish(false); }
        };
    });
}

type Body = Record<string, unknown>;
type Wire = { role: string; content: unknown; tool_calls?: unknown };
export type Packet = { body: Body; text: string };
function marked(original: string, reply: number): Packet | undefined {
    const body = JSON.parse(original);
    const message = body.messages[reply-1];
    if (message?.role !== "assistant" || message.tool_calls ||
        typeof message.content !== "string" || !message.content.trim()) return;
    message.content = [{ type: "text", text: message.content, cache_control: { type: "ephemeral", ttl: "1h" } }];
    const text = JSON.stringify(body);
    // The input has already passed the exact two-mark check. Validate the
    // serialized third block and prove that this is the only change.
    const inverse = JSON.parse(text);
    const target = inverse.messages[reply-1];
    const [block] = target.content;
    if (target.content.length !== 1 || block.type !== "text" || block.cache_control?.type !== "ephemeral" ||
        block.cache_control.ttl !== "1h") return;
    target.content = block.text;
    if (JSON.stringify(inverse) === original) return { body, text };
}

export async function prepareFixedC(payload: LlmRequestPayload, d: HistoryDraft, original: string,
    id: string, epoch: string, signal?: AbortSignal): Promise<Packet | undefined> {
    const h = payload.opusCachePolicy?.history, c = h?.coverage;
    if (d.ordinaryOffline && !d.enabled && !d.continuation) {
        invalidateFixedC();
        return;
    }
    if (!c || !d.ordinaryOffline || !d.enabled || d.implicit || d.mode !== "线下" ||
        payload.opusRound !== d.round || h !== d.diagnostic) return;
    const tool = !!payload.opusContinuation;
    const stop = (reason: string) => {
        c.trial = { action: tool ? "skip" : "exit", reason, tool };
        if (!tool) bindTrialBill(d,id,false);
        return undefined;
    };
    const previous = tool ? mainProof.get(d.job) : d.keep ? active.get(d.key) : undefined;
    if (!tool) active.delete(d.key);
    try {
        if (!h.cycleId) return stop("window");
        const cycle = fingerprint([d.version,h.cycleId]);
        const owner = crypto.randomUUID();
        const { messages, ...params } = JSON.parse(original) as Body;
        const tools = fingerprint(params.tools), choice = fingerprint(params.tool_choice);
        if (tool) {
            if (d.toolFailed) return stop("tool_failed");
            if (!previous || previous.phase !== "fixed" || previous.round !== d.round ||
                previous.epoch !== epoch || previous.cycle !== cycle) return stop("no_main");
            if (previous.tools !== tools) return stop("tools");
            if (previous.choice !== choice) return stop("choice");
        }
        // Consume even a failed main's old receipt so another page cannot
        // resume it when B recovers. A tool-only failure never consumes it.
        if (!tool && d.old?.cycleId === h.cycleId && (d.failed || d.job.retry || !c.b))
            await claim(d,epoch,cycle,owner,previous);
        if (!c.b || d.failed || !d.proposed || d.job.retry || payload.opusCachePolicy?.fixed !== "1h" ||
            payload.serverProxy || d.proposed.cycleId !== h.cycleId || tool !== !!d.continuation)
            return stop(d.job.retry ? "retry" : "window");
        if (!tool && !await claim(d,epoch,cycle,owner,previous)) return stop("ownership");
        if (fixedCEpoch() !== epoch || signal?.aborted || !trialWindowCurrent(d)) return stop("guard");
        if (JSON.stringify(payload.body) !== original || !Array.isArray(messages)) return stop("wire");
        if (!verifyCoverage(c,payload.url,JSON.parse(original),true) || c.guard || !d.rendered || d.size == null) return stop(c.guard ? "guard" : "wire");
        const now = Date.now();
        const next: Proof = { epoch,cycle,owner,round:d.round,at:now,phase:"waiting",size:d.size,tools,choice };
        const f = c.fixed ?? c.mixedFixed;
        const prefix = (end: number) => fingerprint([payload.url,params,(messages as Wire[]).slice(0,end)]);
        let packet: Packet | undefined;
        let action = "wait";
        if (!f) {
            if (tool || previous && previous.phase !== "waiting" || c.skip !== "missing" ||
                !c.segments?.every(s => s.side === "before")) return stop("boundary");
        } else {
            if (f.blocked) return stop(f.blocked);
            if (!f.parts) return stop("identity");
            const event = fingerprint([prefix(f.end),f.parts]);
            const tokens = c.segments?.[f.segment-1]?.tokens;
            Object.assign(next,{ event,source:f.source,input:f.input,end:f.end });
            if (!previous || previous.phase === "waiting") {
                if (tool || f.reply || !f.adjacent) return stop("sequence");
                next.phase = "observed";
                action = "observe";
            } else {
                if (!tool && (!d.keep || h.state !== "reused")) return stop("window");
                const interval = now-previous.at;
                if (!(interval >= 0 && interval < 3600000) ||
                    !tool && (!d.old || now < d.old.at || now-d.old.at >= 3600000)) return stop("interval");
                if (!f.pair || previous.pair !== f.pair || previous.input !== f.input ||
                    previous.source !== f.source) return stop("identity");
                if (!f.reply || previous.end !== f.end || previous.event !== event) return stop("prefix");
                const hash = prefix(f.reply);
                if (previous.phase === "observed") {
                    const growth = d.size-previous.size;
                    if (tool || !f.adjacent || f.reply !== f.end+2) return stop("sequence");
                    if (!(tokens != null && tokens >= 4000 && growth > 0 && c.remaining != null &&
                        c.remaining >= 2*growth)) return stop("capacity");
                    action = "first";
                } else {
                    if (previous.reply !== f.reply || previous.prefix !== hash) return stop("prefix");
                    action = "reuse";
                }
                packet = marked(original,f.reply);
                if (!packet) return stop("wire");
                Object.assign(next,{ phase:"fixed",prefix:hash,reply:f.reply,pair:f.pair });
            }
        }
        if (packet) sealMarkedPacket(c,packet.text);
        if (!tool) {
            advanceOnSave(c,d.key,next);
            if (packet) mainProof.set(d.job,next);
            bindTrialBill(d,id,action === "first");
        }
        c.trial = { action, reply: next.reply, tool };
        return packet;
    } catch { return stop("storage"); }
}
