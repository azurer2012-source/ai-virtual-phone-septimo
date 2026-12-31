import { isToolAnomaly, type ChatDiagnostic, type DiagnosticStep } from "./chat-diagnostic-trace";
import type { ObRetryTask } from "./ob-write-guard";
import type { ImageDiagnostic } from "./image-diagnostics";

export const MODEL_ROUND_LIMIT = 80;

export function recentIssues<T extends { at: number }>(events: T[], now = Date.now()) {
    return events.filter(event => event.at >= now - 5 * 86400_000).sort((a, b) => b.at - a.at);
}

export function failedStep(step: DiagnosticStep) {
    if (step.result === "cancelled" || step.result === "skipped") return false;
    if (step.kind === "tool") return isToolAnomaly(step);
    return (step.http ?? 0) >= 400 ||
        ["failed", "http_error", "network_error", "interrupted", "empty", "no_output"].includes(step.result ?? "");
}

// A round-level failure is only a fallback. Never infer a second failure from a successful sibling.
export function roundIssues(round: ChatDiagnostic): (DiagnosticStep | undefined)[] {
    if (round.outcome === "cancelled") return [];
    const failures = round.steps.filter(step => failedStep(step) ||
        (step.kind === "tool" && step.ob?.state === "queued" && !!step.mcpErrors?.length));
    if (failures.length) return failures;
    // Partial is derived from step results, including cancellations and diagnostic read limits.
    return round.outcome === "failed" || round.outcome === "no_output" ? [undefined] : [];
}

export function linkedRetry(roundId: string, step: DiagnosticStep, tasks: ObRetryTask[]) {
    if (!step.ob?.retryId) return;
    return tasks.find(task => task.id === step.ob?.retryId && task.source?.roundId === roundId &&
        task.source.stepId === step.id);
}

export function unresolvedImages(images: ImageDiagnostic[]) {
    const byId = new Map(images.map(image => [image.id, image]));
    const superseded = new Set<string>();
    for (const image of images) {
        if (image.outcome !== "complete" && image.outcome !== "failed" && image.outcome !== "unconfirmed") continue;
        let parent = image.retryOf;
        while (parent && !superseded.has(parent)) {
            const previous = byId.get(parent);
            if (!previous || previous.kind !== image.kind || previous.sessionId !== image.sessionId ||
                previous.objectId !== image.objectId || previous.attempt >= image.attempt) break;
            superseded.add(parent);
            parent = previous.retryOf;
        }
    }
    return images.filter(image => (image.outcome === "failed" || image.outcome === "unconfirmed") && !superseded.has(image.id));
}
