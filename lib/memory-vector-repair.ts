import { checkMissingEmbedding, loadMemoryConfig } from "./memory-storage";
import { generateEmbedding, resolveEmbeddingModel } from "./memory-embedding";
import { resolveAuxiliaryApiConfig } from "./settings-storage";
import type { MemoryEntry } from "./memory-types";

export function vectorBinding() {
    const api = resolveAuxiliaryApiConfig("embeddingApiConfigId");
    return api?.apiKey && resolveEmbeddingModel(api) ? api : null;
}

const pending = new Set<string>();

export async function fillMissingEmbedding(entry: MemoryEntry, expected = vectorBinding()) {
    if (pending.has(entry.id)) return "skipped";
    pending.add(entry.id);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
        if (!expected || !loadMemoryConfig().vectorRecallEnabled ||
            !await checkMissingEmbedding(entry)) return "skipped";
        const api = vectorBinding();
        if (!api || api.id !== expected.id || api.provider !== expected.provider ||
            api.baseUrl !== expected.baseUrl || api.defaultModel !== expected.defaultModel) return "skipped";
        const vector = await generateEmbedding(entry.content, api, { signal: controller.signal, throwOnError: true });
        if (!vector) return "failed";
        return await checkMissingEmbedding(entry, vector) ? "saved" : "skipped";
    } catch {
        return "failed";
    } finally {
        clearTimeout(timer);
        pending.delete(entry.id);
    }
}
