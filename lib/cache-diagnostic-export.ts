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

type Coverage = NonNullable<NonNullable<CacheSnapshot["history"]>["coverage"]>;
function exportCoverage(c: Coverage, id: string, snapshots: CacheSnapshot[]) {
    const eligible = (s: CacheSnapshot) => s.source?.mode === "offline" && s.source.kind === "initial" &&
        !s.trigger && s.history?.coverage?.saved && !s.history.coverage.ambiguous &&
        s.history.coverage.skip !== "boundary" && s.history.coverage.skip !== "mixed" && !s.history.coverage.retry &&
        s.response?.outcome === "complete" && s.body && s.history.cycleId;
    const current = snapshots.find(s => s.id === id && s.history?.coverage === c && eligible(s));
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
    return {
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
