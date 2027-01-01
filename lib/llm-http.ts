import { summarizeUsage, type ChatDiagnosticTrace, type DiagnosticStepHandle } from "./chat-diagnostic-trace";
// lib/llm-http.ts
// LLM 请求的统一 fetch 出口。所有走 buildProviderRequest 的调用点统一经它发请求：
//  - 普通 provider：浏览器直连（现状不变）；
//  - serverProxy 标记（OpenCode 网关）：改发本站 /api/llm-proxy，由服务端转发，
//    绕过 opencode.ai 未开放浏览器 CORS 的问题。

import { recordOpus, captureCacheRequest, captureCacheResponse, finishCacheRequest, hasCacheRequestBody, startOpusCapture, type OpusTicket } from "./cache-diagnostics";
import { associateSentRequest, LATEST_REQUEST_BODY_LIMIT } from "./debug-store";
import { trialDraft } from "./history-window";
import { failTrial, fixedCEpoch, noteTrialTools, prepareFixedC } from "./fixed-c";
import type { LlmRequestPayload } from "./llm-provider-adapter";

export type FetchLlmPayloadOptions = {
    signal?: AbortSignal;
    diagnosticSessionId?: string;
    trace?: ChatDiagnosticTrace;
    promptSnapshotId?: string;
    onSerialized?: (request: LlmRequestPayload, chars: number) => void;
};

const requestSteps = new WeakMap<Response, DiagnosticStepHandle>();
export const diagnosticRequestId = (response: Response) => requestSteps.get(response)?.id;
export const markDiagnosticResponseCaptured = (response: Response) => requestSteps.get(response)?.markResponseCaptured();

export async function fetchLlmPayload(
    payload: LlmRequestPayload,
    options: FetchLlmPayloadOptions = {},
): Promise<Response> {
    let bodyText = JSON.stringify(payload.body);
    const step = options.trace?.startStep("request", payload.opusStatus);
    const context = {
        trace: options.trace, requestNumber: step?.requestNumber, toolStepIds: step?.toolStepIds,
        trigger: options.trace?.proactiveKind,
    };
    const draft = trialDraft?.(payload.body);
    try { if (draft) noteTrialTools(draft,payload.body); } catch { /* optional */ }
    const epoch = draft && fixedCEpoch();
    const requestId = step?.id ?? (epoch ? crypto.randomUUID() : undefined);
    if (draft && epoch && requestId && !context.trigger && (!step?.requestSource ||
        (step.requestSource.mode === "offline" && step.requestSource.kind === (payload.opusContinuation ? "tool_result" : "initial")))) {
        const packet = await prepareFixedC(payload,draft,bodyText,requestId,epoch,options.signal);
        if (packet) {
            payload = { ...payload, body: packet.body };
            bodyText = packet.text;
        }
    }
    try { options.onSerialized?.(payload,bodyText.length); } catch { /* optional */ }
    let diagnosticId: string | undefined;
    try { diagnosticId = captureCacheRequest(payload, options.diagnosticSessionId, requestId, step?.requestSource, { ...context, bodyText }); } catch { /* Diagnostics must never interrupt a request. */ }
    if (step) {
        try {
            associateSentRequest(step.id, bodyText, options.promptSnapshotId);
            step.markRequestBody(bodyText.length <= LATEST_REQUEST_BODY_LIMIT || hasCacheRequestBody(diagnosticId) ? "temporary" : "over_budget");
        } catch { /* No effect on delivery. */ }
    }
    const ticket: OpusTicket | undefined = payload.opusRound && payload.opusStatus
        ? { round: payload.opusRound, status: payload.opusStatus, continuation: payload.opusContinuation,
            time: Date.now(), id: requestId ?? diagnosticId ?? crypto.randomUUID(), session: options.diagnosticSessionId,
            source: step?.requestSource, policy: payload.opusCachePolicy, trigger: context.trigger,
            requestNumber: context.requestNumber, toolStepIds: context.toolStepIds,
            modelName: typeof payload.body.model === "string" ? payload.body.model : undefined }
        : undefined;
    if (ticket) {
        try { startOpusCapture(ticket, options.trace); } catch { /* No effect on delivery. */ }
    }
    const observe = (pending: Promise<Response>): Promise<Response> => {
        try { step?.recordMemory(payload.body, !options.signal?.aborted); } catch { /* Optional diagnostic. */ }
        return pending.then(response => {
            if (!response.ok && !payload.opusContinuation) failTrial(payload.opusCachePolicy?.history?.coverage);
            if (step) requestSteps.set(response, step);
            if (diagnosticId || ticket || step) {
                try { void captureCacheResponse(diagnosticId || "", response.clone(), ticket,
                    step ? (result, usage) => step.finish(options.signal?.aborted ? "cancelled" : result,
                        { http: response.status, usage: summarizeUsage(usage) }) : undefined).catch(() => undefined); } catch { /* No effect on delivery. */ }
            }
            return response;
        }, error => {
            if (!payload.opusContinuation) failTrial(payload.opusCachePolicy?.history?.coverage);
            step?.finish(options.signal?.aborted ? "cancelled" : "network_error");
            if (ticket) recordOpus(ticket, options.signal?.aborted ? "aborted" : "network_error");
            if (diagnosticId) finishCacheRequest(diagnosticId, options.signal?.aborted ? "aborted" : "network_error");
            throw error;
        });
    };
    if (payload.serverProxy) {
        return observe(fetch("/api/llm-proxy", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                url: payload.url,
                headers: payload.headers,
                body: bodyText,
            }),
            signal: options.signal,
        }));
    }
    return observe(fetch(payload.url, {
        method: "POST",
        headers: payload.headers,
        body: bodyText,
        signal: options.signal,
    }));
}
