// Keep request and round ordering comparable after a page reload.
let order = Date.now() * 1000;
export const nextDiagnosticOrder = () => order = Math.max(order + 1, Date.now() * 1000);

export type DiagnosticRoundHandle = {
    id: string;
    order: number;
    whenFinished: (listener: () => void) => void;
};

export type StoredRound<T> = { round: string; order: number; diagnosticRoundId?: string; entries: T[] };
type Round<T> = { key: string; order: number; open: boolean; pending: Set<string>; entries: T[]; diagnosticRoundId?: string };

export function createDiagnosticRoundBuffer<T extends { id: string }>(limit: number, onChange: () => void) {
    const rounds = new Map<string, Round<T>>();
    const entries = new Map<string, Round<T>>();
    const dirty = new Set<string>();
    const seenTraces = new WeakSet<DiagnosticRoundHandle>();
    // Untraced Opus callers can still have multiple requests with the same Opus round.
    const retired = new Set<string>();
    const ordered = () => [...rounds.entries()].sort((a, b) => b[1].order - a[1].order);
    const discard = (key: string, round: Round<T>) => {
        rounds.delete(key);
        dirty.add(key);
        for (const item of round.entries) entries.delete(item.id);
        if (!round.diagnosticRoundId) {
            retired.add(key);
            if (retired.size > 512) retired.delete(retired.values().next().value!);
        }
    };
    const prune = () => {
        for (const [key, round] of ordered().slice(limit)) {
            if (!round.open && !round.pending.size) discard(key, round);
        }
    };
    return {
        restore(saved: StoredRound<T>[]) {
            for (const { round, order: savedOrder, diagnosticRoundId, entries: items } of saved) {
                if (rounds.has(round) || dirty.has(round) || !items.length) continue;
                order = Math.max(order, savedOrder);
                const group = { key: round, order: savedOrder, diagnosticRoundId, entries: items, open: false, pending: new Set<string>() };
                rounds.set(round, group);
                for (const item of items) entries.set(item.id, group);
            }
            prune();
        },
        touch(id: string) {
            const group = entries.get(id);
            if (group) dirty.add(group.key);
        },
        takeChanges() {
            const changes = [...dirty].map(round => {
                const group = rounds.get(round);
                return { round, order: group?.order, diagnosticRoundId: group?.diagnosticRoundId, entries: group?.entries ?? [] };
            });
            dirty.clear();
            return changes;
        },
        add(item: T, trace?: DiagnosticRoundHandle, fallbackKey = item.id) {
            const key = trace?.id ?? fallbackKey;
            let round = rounds.get(key);
            if (!round) {
                if ((trace && seenTraces.has(trace)) || (!trace && retired.has(key))) return false;
                round = { key, order: trace?.order ?? nextDiagnosticOrder(), open: !!trace,
                    pending: new Set(), entries: [], diagnosticRoundId: trace?.id };
                rounds.set(key, round);
            }
            dirty.add(key);
            round.pending.add(item.id);
            round.entries.push(item);
            entries.set(item.id, round);
            if (trace && !seenTraces.has(trace)) {
                seenTraces.add(trace);
                const captured = round;
                trace.whenFinished(() => {
                    captured.open = false;
                    prune();
                    onChange();
                });
            }
            prune();
            return true;
        },
        items: () => ordered().flatMap(([, round]) => round.entries),
        groups: () => ordered().map(([round, item]) => ({
            round, diagnosticRoundId: item.diagnosticRoundId, inFlight: item.open || !!item.pending.size, entries: [...item.entries],
        })),
        get(id: string) { return entries.get(id)?.entries.find(item => item.id === id); },
        finish(id: string) {
            this.touch(id);
            entries.get(id)?.pending.delete(id);
            prune();
        },
        remove(id: string) {
            const round = entries.get(id);
            if (!round) return;
            dirty.add(round.key);
            entries.delete(id);
            round.pending.delete(id);
            round.entries = round.entries.filter(item => item.id !== id);
            prune();
        },
        clear() { for (const [key, round] of rounds) discard(key, round); },
    };
}
