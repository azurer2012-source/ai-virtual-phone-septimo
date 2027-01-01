import { type CacheSnapshot, getCacheDiagnostics, getOpusLedger } from "./cache-diagnostics";
import type { ChatDiagnostic } from "./chat-diagnostic-trace";

type OpusGroup = ReturnType<typeof getOpusLedger>[number];
const aliases = new Map<string, string>();
function alias(kind: string, id?: string) {
    if (!id) return;
    const key = kind + ":" + id;
    let value = aliases.get(key);
    if (!value) {
        value = kind + "-" + crypto.randomUUID().slice(0, 12);
        aliases.set(key, value);
        if (aliases.size > 8192) aliases.delete(aliases.keys().next().value!);
    }
    return value;
}
function oneOf<T extends string>(value: unknown, choices: readonly T[]) {
    return choices.find(item => item === value);
}
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const timeOf = (value: string | number) => typeof value === "number" ? value : Date.parse(value);
const model = (value: unknown) => oneOf(value, ["anthropic/claude-opus-5.5", "claude-opus-5.5"]) ? "claude-opus-5.5" : value ? "other" : undefined;
const outcome = (value: unknown) => oneOf(value, ["pending", "complete", "http_error", "aborted", "network_error",
    "interrupted", "empty", "diagnostic_limit"]) ?? "unknown";
const mode = (value: unknown) => oneOf(value, ["online", "offline"]);
const requestType = (value: unknown) => oneOf(value, ["initial", "tool_result", "follow_up"]);
const trigger = (value: unknown) => oneOf(value, ["followup", "idle_wake"]);
const role = (value: unknown) => oneOf(value, ["system", "user", "assistant", "tool", "model"]);
const reference = (available: Set<string>, kind: string, id?: string) =>
    id ? (available.has(id) ? alias(kind, id) : "not_in_export") : undefined;

function originOf(times: (string | number)[]) {
    const valid = times.map(timeOf).filter(value => Number.isFinite(value));
    return valid.length ? Math.min(...valid) : 0;
}

function roundMetadata(rounds: ChatDiagnostic[], ids: Set<string>, id?: string) {
    const round = rounds.find(item => item.id === id);
    return {
        trigger: trigger(round?.proactive?.kind),
        retries: round?.retries.map(previous => reference(ids, "round", previous)) ?? [],
    };
}

export function exportPrefixDiagnostics(groups: { diagnosticRoundId?: string; inFlight: boolean; entries: CacheSnapshot[] }[],
    scope: "round" | "visible", diagnostics: ChatDiagnostic[] = [],
) {
    const requests = groups.flatMap(group => group.entries);
    const first = originOf(requests.map(item => item.time));
    const roundIds = new Set(groups.flatMap(group => group.diagnosticRoundId ? [group.diagnosticRoundId] : []));
    const requestIds = new Set(requests.map(request => request.id));
    return {
        schemaVersion: 1, category: "cache_prefix", scope, roundCount: roundIds.size,
        unlinkedCount: groups.filter(group => !group.diagnosticRoundId).length, requestCount: requests.length,
        incomplete: groups.some(group => group.inFlight || (group.entries[0]?.requestNumber ?? 1) > 1),
        rounds: groups.map(group => ({
            round: alias("round", group.diagnosticRoundId),
            session: alias("session", group.entries[0]?.session),
            linked: !!group.diagnosticRoundId,
            inFlight: group.inFlight === true,
            ...roundMetadata(diagnostics, roundIds, group.diagnosticRoundId),
            requests: group.entries.map(item => {
                const difference = item.difference;
                return {
                    request: alias("request", item.id), number: num(item.requestNumber),
                    elapsedFromStartMs: num(timeOf(item.time) - first), elapsedMs: num(item.response?.elapsedMs),
                    mode: mode(item.source?.mode), type: requestType(item.source?.kind), trigger: trigger(item.trigger),
                    http: num(item.response?.status), outcome: outcome(item.response?.outcome ?? "pending"),
                    toolResults: item.toolStepIds?.map(id => alias("tool", id)),
                    baseline: reference(requestIds, "request", item.previousRequestId),
                    baselineMode: mode(item.previousSource?.mode), baselineType: requestType(item.previousSource?.kind),
                    basis: oneOf(item.basis, ["previous_initial", "round_initial", "previous_unclassified", "manual"]),
                    bodyUnavailable: item.bodyReleased === true,
                    requestLength: num(item.bodyChars), charUnit: "utf16_code_units",
                    difference: difference && {
                        type: oneOf(difference.type, ["same", "tools", "fields", "text", "structure", "added", "removed"]),
                        module: oneOf(difference.module, ["system", "history", "tools", "other"]),
                        messageIndex: num(difference.messageIndex), beforeRole: role(difference.beforeRole), afterRole: role(difference.afterRole),
                        sharedChars: num(difference.sharedChars), beforeChars: num(difference.beforeChars), afterChars: num(difference.afterChars),
                        toolsChanged: difference.toolsChanged === true, fieldsChanged: difference.fieldsChanged === true,
                    },
                    usage: { input: num(item.response?.inputTokens), read: num(item.response?.cachedTokens) },
                };
            }),
        })),
    };
}

export function exportOpusDiagnostics(groups: OpusGroup[], scope: "round" | "visible", diagnostics: ChatDiagnostic[] = []) {
    const requests = groups.flatMap(group => group.entries);
    const first = originOf(requests.map(item => item.time));
    const roundIds = new Set(groups.flatMap(group => group.diagnosticRoundId ? [group.diagnosticRoundId] : []));
    const requestIds = new Set(requests.map(item => item.id));
    const snapshots = getCacheDiagnostics().snapshots.filter(s => requestIds.has(s.id));
    const cycleStarts = new Set(requests.flatMap(item => {
        const history = item.policy?.history;
        return history?.cycleId && (history.state === "built" || history.state === "rebuilt") ? [history.cycleId] : [];
    }));
    return {
        schemaVersion: 1, category: "opus_billing", scope, currency: "USD", roundCount: groups.length, requestCount: requests.length,
        incomplete: groups.some(group => group.total === undefined),
        rounds: groups.map(group => ({
            round: alias("round", group.diagnosticRoundId ?? group.round), linked: !!group.diagnosticRoundId,
            session: alias("session", group.entries[0]?.session), inFlight: group.inFlight === true, reportedTotal: num(group.total),
            ...roundMetadata(diagnostics, roundIds, group.diagnosticRoundId),
            requests: group.entries.map(item => {
                const history = item.policy?.history;
                return {
                    request: alias("request", item.id), number: num(item.requestNumber), elapsedFromStartMs: num(item.time - first),
                    toolResults: item.toolStepIds?.map(id => alias("tool", id)),
                    mode: mode(item.source?.mode), type: requestType(item.source?.kind), continuation: item.continuation === true, trigger: trigger(item.trigger),
                    model: model(item.model ?? item.modelName), provider: typeof item.provider === "string"
                        ? item.provider.toLowerCase() === "anthropic" ? "anthropic" : "other" : undefined,
                    outcome: outcome(item.outcome), fixed: oneOf(item.policy?.fixed, ["1h", "5m", "off", "unavailable"]),
                    history: history && {
                        state: oneOf(history.state, ["built", "rebuilt", "reused", "paused", "observing", "unavailable", "disabled"]),
                        reason: oneOf(history.reason, ["first", "limit", "settings", "rewrite_pause", "validation_pause", "validation", "not_enabled"]),
                        toolCheck: history.coverage?.toolCheck && {
                            definitionsChanged: history.coverage.toolCheck.definitionsChanged === true,
                            choiceChanged: history.coverage.toolCheck.choiceChanged === true,
                            failed: history.coverage.toolCheck.failed === true, auth: history.coverage.toolCheck.auth === true,
                        },
                        trial: history.coverage?.trial && {
                            action: oneOf(history.coverage.trial.action, ["wait","observe","first","reuse","skip","exit"]),
                            reason: oneOf(history.coverage.trial.reason, ["window","tool_failed","no_main","tools","choice","retry","ownership","guard","wire","boundary","mapping","identity","plugin","sequence","interval","prefix","capacity","storage"]),
                            reply: num(history.coverage.trial.reply), tool: history.coverage.trial.tool === true,
                            combinedWrite: history.coverage.trial.action === "first" && item.write != null ? num(item.write) : undefined,
                        },
                        coverage: history.coverage && exportCoverage(history.coverage, item.id, snapshots),
                        cycle: alias("cycle", history.cycleId), originIncluded: !!history.cycleId && cycleStarts.has(history.cycleId),
                    },
                    input: num(item.input), ordinaryInput: num(item.normal), read: num(item.read), write: num(item.write),
                    output: num(item.output), thinking: num(item.thinking), estimated: num(item.estimate), reported: num(item.cost),
                    usageMissing: num(item.input) === undefined || num(item.read) === undefined || num(item.write) === undefined || num(item.output) === undefined,
                    costMissing: num(item.cost) === undefined,
                };
            }),
        })),
    };
}

function exportCounts(counts?: Record<string, number>) {
    if (!counts) return;
    return { direct: num(counts.direct), moments: num(counts.moments), story: num(counts.story),
        reading: num(counts.reading), group: num(counts.group), offline: num(counts.offline), other: num(counts.other) };
}
type Coverage = NonNullable<NonNullable<CacheSnapshot["history"]>["coverage"]>;
function exportCoverage(c: Coverage, id: string, snapshots: CacheSnapshot[]) {
    // No final body was available. Keep window metadata, never expose assembly
    // measurements as verified wire facts. A later release preserves verification.
    if (c.verified === undefined) return {
        budget: num(c.budget), limit: num(c.limit), remaining: num(c.remaining),
        verified: false, state: "skip", skip: "unverified",
        opportunity: { action: "skip", reason: "evidence" },
    };
    const eligible = (s: CacheSnapshot) => s.source?.mode === "offline" && s.source.kind === "initial" &&
        !s.trigger && s.history?.coverage?.verified && s.history.coverage.saved && !s.history.coverage.ambiguous &&
        s.history.coverage.skip !== "boundary" && s.history.coverage.skip !== "mixed" && !s.history.coverage.retry &&
        s.response?.outcome === "complete" && s.body && s.history.cycleId;
    const current = snapshots.find(s => s.id === id && eligible(s));
    // previousRound comes from the last saved anchor of this exact scope and version.
    const previous = current && c.previousRound && snapshots.find(s => s.opusRound === c.previousRound &&
        s.sentOrder < current.sentOrder && s.session === current.session && s.endpoint === current.endpoint &&
        s.model === current.model && s.history?.cycleId === current.history?.cycleId && eligible(s));
    const prefix = (s: CacheSnapshot, field: "end" | "candidate") => {
        const end = s.history?.coverage?.[field];
        const { messages, ...params } = s.body!;
        if (end && Array.isArray(messages) && end <= messages.length) return JSON.stringify([params, messages.slice(0,end)]);
    };
    const compare = (field: "end" | "candidate") => {
        if (!previous || !current) return;
        const left = prefix(previous, field), right = prefix(current, field);
        if (left && right) return left === right;
    };
    const snapshot = snapshots.find(s => s.id === id);
    const predecessor = snapshot?.previousCycleRequest && snapshots.find(s => s.id === snapshot.previousCycleRequest);
    const mixed = c.mixedFixed || (predecessor && predecessor.history?.coverage?.mixedFixed);
    return {
        segments: c.segments?.map(g => ({
            side: oneOf(g.side, ["before","after","unknown"]), form: oneOf(g.form, ["opening","single","mixed"]),
            categories: g.categories.map(k => oneOf(k, ["direct","reading","group","moments","story","offline","other"])),
            counts: exportCounts(g.counts), unsupportedSource: g.unsupported === true || undefined,
            direct: num(g.direct), total: num(g.total), start: num(g.message), end: num(g.message),
            startBlock: num(g.block), endBlock: num(g.block), utf16: num(g.chars), estimatedTokens: num(g.tokens),
            reason: oneOf(g.reason, ["mapping","content","opening","wire","window"]),
        })),
        verified: c.verified, opportunity: opportunity(id,snapshots),
        mixedOpportunity: mixed ? { verified: c.verified, ...opportunity(id,snapshots,true) } : undefined,
        budget: num(c.budget), limit: num(c.limit), remaining: num(c.remaining),
        a: num(c.a), aBlock: num(c.aBlock), b: num(c.b), before: num(c.before), after: num(c.after),
        ambiguous: num(c.ambiguous), eventStart: num(c.start), eventEnd: num(c.end),
        eventUtf16: num(c.chars), candidate: num(c.candidate),
        eventEstimatedTokens: !c.ambiguous && c.skip !== "mixed" && c.skip !== "boundary" ? num(c.tokens) : undefined,
        equalThroughEvent: compare("end"),
        equalThroughCandidate: previous && c.candidateKey && previous.history?.coverage?.candidateKey === c.candidateKey
            ? compare("candidate") : undefined,
        state: oneOf(c.state, ["observe","skip"]),
        skip: oneOf(c.skip, ["missing","mixed","boundary","retry"]),
    };
}

// Reconstruct opportunities from the selected snapshots only. No durable C state.
function opportunity(id: string, snapshots: CacheSnapshot[], mixed = false) {
    const candidate = (c?: Coverage) => mixed ? c?.mixedFixed : c?.fixed;
    const current = snapshots.find(s => s.id === id);
    const usable = (s: CacheSnapshot) => s.body && !s.bodyReleased && s.source?.mode === "offline" &&
        !s.trigger && s.response?.outcome === "complete" && s.history?.cycleId &&
        s.history.coverage?.verified && !s.history.coverage.retry;
    if (!current || !usable(current)) return { action: "skip", reason:
        mixed && current?.history?.coverage?.verified === false ? "wire" : "evidence" };
    const main = (s: CacheSnapshot) => usable(s) && s.source?.kind === "initial" && s.history?.coverage?.saved;
    const prefix = (s: CacheSnapshot, end: number) => {
        const { messages, ...params } = s.body!;
        if (Array.isArray(messages) && messages.length >= end)
            return JSON.stringify([params, messages.slice(0,end)]);
    };
    const preceding = (s: CacheSnapshot, round?: string) => {
        if (!round || !s.previousCycleRequest) return;
        const p = snapshots.find(item => item.id === s.previousCycleRequest);
        if (p && p.opusRound === round && p.sentOrder < s.sentOrder &&
            p.session === s.session && p.endpoint === s.endpoint && p.model === s.model &&
            p.history?.cycleId === s.history?.cycleId && main(p) && p.history?.coverage?.savedPair) return p;
    };
    // Only a complete chain of empty saved windows back to B can precede the
    // first observation. A lost candidate, filtered round or conflict closes it.
    const emptyUntil = (s: CacheSnapshot) => {
        let cursor = s;
        while (cursor.history?.coverage?.previousRound) {
            const prior = preceding(cursor, cursor.history.coverage.previousRound);
            if (!prior || prior.history?.coverage?.skip !== "missing" ||
                prior.history.coverage.segments?.some(segment => segment.side !== "before")) return false;
            cursor = prior;
        }
        return cursor.history?.cycleId === cursor.opusRound &&
            (cursor.history?.state === "built" || cursor.history?.state === "rebuilt");
    };
    const assess = (s: CacheSnapshot): Record<string, unknown> => {
        const c = s.history!.coverage!, f = candidate(c);
        const tool = s.source?.kind === "tool_result";
        if (tool && c.toolCheck?.failed) return { action: "skip", reason: "tool_failed" };
        if (!tool && (!main(s) || !c.savedPair)) return { action: "skip", reason: "unsaved" };
        if (!tool && (c.skip === "missing" || (mixed && !f))) {
            const prior = preceding(s, c.previousRound);
            if (candidate(prior?.history?.coverage)) return { action: "exit", reason: "candidate_lost" };
            return { action: "skip", reason: emptyUntil(s) ? "empty" : "chain" };
        }
        if (!f || f.blocked || c.guard) return { action: "skip", reason: c.guard ? "guard" :
            f?.blocked === "identity" ? "identity" : f?.blocked === "plugin" ? "plugin" : c.skip === "mixed" ? "mixed" : "boundary" };
        const segment = c.segments?.[f.segment-1];
        const detail = { segment: f.segment, eventEnd: f.end, reply: f.reply,
            ...(mixed && segment ? { direct: segment.direct, moments: num(segment.counts?.moments), story: num(segment.counts?.story), remaining: c.remaining } : {}),
            eventEstimatedTokens: c.segments?.[f.segment-1].tokens, incrementEstimatedTokens: f.increment };
        const round = tool ? s.opusRound : c.previousRound;
        const prior = preceding(s,round);
        const old = prior?.history?.coverage, a = candidate(old);
        if (!tool && !f.reply && f.adjacent && c.savedPair)
            return emptyUntil(s) ? { ...detail, action: "observe" } : { ...detail, action: "skip", reason: "chain" };
        if (!prior || !old || !a) return { ...detail, action: "skip", reason: "missing_previous" };
        if (f.end !== a.end || a.reply && f.reply !== a.reply) return { ...detail, action: "exit", reason: "position" };
        const intervalMs = Date.parse(s.time)-Date.parse(prior.time);
        const growth = c.size != null && old.size != null ? c.size-old.size : undefined;
        const sameSource = f.source === a.source;
        const compare = (end: number) => {
            const left = prefix(prior,end), right = prefix(s,end);
            if (left !== undefined && right !== undefined) return left === right;
        };
        const sameEvent = (f.parts || a.parts) && f.parts !== a.parts ? false : compare(f.end);
        const sameInput = f.input === a.input;
        const sameReply = f.pair && (a.pair ?? old.savedPair) ? f.pair === (a.pair ?? old.savedPair) : undefined;
        const samePrefix = a.reply && f.reply ? compare(f.reply) : undefined;
        const facts = { ...detail, previous: alias("request",prior.id), intervalMs, growth, sameSource, sameEvent,
            sameReply, sameInput, samePrefix, laterSegmentsOnly: samePrefix && sameSource && sameReply && sameInput &&
                c.segments?.slice(f.segment).every(g => !!g.message && g.message > f.reply!) };
        const stop = (reason: string) => ({ ...facts, action: "exit", reason });
        if (sameEvent === undefined || sameReply === undefined || (a.reply && samePrefix === undefined))
            return { ...facts, action: "skip", reason: "evidence" };
        if (!sameSource || !sameReply || !sameInput) return stop("identity");
        if (!sameEvent || samePrefix === false) return stop("prefix");
        if (!(intervalMs >= 0 && intervalMs < 3600000)) return stop("interval");
        const previous = assess(prior).action;
        if (mixed && previous === "skip") return { ...facts, action: "skip", reason: "chain" };
        if (mixed && previous === "exit") return stop("closed");
        if (!a.reply) {
            if (tool || previous !== "observe" || !f.adjacent) return stop("sequence");
            if (!growth || growth < 0 || (c.remaining ?? -1) < 2*growth || (detail.eventEstimatedTokens ?? 0) < 4000)
                return stop("capacity");
            return { ...facts, action: "first" };
        }
        if (previous !== "first" && previous !== "reuse") return { ...facts, action: "skip", reason: "chain" };
        return { ...facts, action: "reuse" };
    };
    return assess(current);
}
