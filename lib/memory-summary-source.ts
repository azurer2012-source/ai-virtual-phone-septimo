import { recordMemoryEvents } from "./memory-storage";
import { beginMemoryChatActivity } from "./memory-summary-activity";
import { chatDb } from "./chat-db";
import { confirmedChatWrites, hydrateChatStorage } from "./chat-storage";
import { kvReadPersisted } from "./kv-db";
import { parseChatOfflineTurns, loadChatOfflineProjectionEntries, type ChatOfflineTurn } from "./chat-offline-storage";
import { loadNativeTimeline } from "./short-term-assembler";

/** Only the summarizer consumes this fresh snapshot; chat/A/B/editor caches remain untouched. */
export async function loadFreshSummaryTimeline(characterId: string) {
    await hydrateChatStorage();
    const sessions = (await chatDb.sessions.toArray()).filter(s => s.isGroup ? s.participantIds?.includes(characterId) : s.contactId === characterId);
    const messages = sessions.length ? await chatDb.messages.where("sessionId").anyOf(sessions.map(s => s.id)).toArray() : [];
    const turnsBySession: Record<string, ChatOfflineTurn[]> = {};
    for (const session of sessions) turnsBySession[session.id] = parseChatOfflineTurns(await kvReadPersisted("ai_phone_chat_offline_turns:" + session.id));
    const offlineEntries = loadChatOfflineProjectionEntries(characterId, { sessions, turnsBySession });
    return loadNativeTimeline(characterId, { forSummarization: true, chatSnapshot: { sessions, messages, offlineEntries } });
}


export async function settlePrivateEvents(characterId: string, run: string, inputs: string[], outputs: string[], active: () => boolean) {
    if (!outputs.length || !active()) return;
    const finish = beginMemoryChatActivity(characterId);
    try {
        const ids = [...inputs, ...outputs];
        if (!await confirmedChatWrites(ids)) return;
        const saved = await chatDb.messages.bulkGet(ids);
        const valid = new Set(saved.filter(m => m && !m.isRetracted && !m.nativeToolCalls?.length && (m.content?.trim() || m.mediaType)
            && (!outputs.includes(m.id) || m.content?.trim() !== "[静默]")
            && m.mediaType !== "tool_notice" && m.mediaType !== "memory_write_request"
            && m.mediaType !== "tool_call" && m.mediaType !== "tool_result").map(m => m!.id));
        const keys = (members: string[]) => members.filter(id => valid.has(id)).map(id => "chat:" + id);
        const replies = keys(outputs);
        if (replies.length && active()) await recordMemoryEvents(characterId, {
            ["user:" + run]: keys(inputs), ["reply:" + run]: replies,
        }, active);
    } catch { finish(false); }
    finally { finish(); }
}

export async function settleGroupEvents(participants: string[], last: {role: string; id: string} | undefined,
    batches: Map<string, string[]>, active: () => boolean) {
    const groups: Record<string,string[]> = {};
    for (const [batch, ids] of batches) groups["group:" + batch] = ids.map(id => "chat:" + id);
    const ids = [...batches.values()].flat();
    if (last?.role === "user") {
        groups["group-user:" + last.id] = ["chat:" + last.id];
        ids.push(last.id);
    }
    if (!ids.length || !await confirmedChatWrites(ids) || !active()) return;
    await Promise.all([...new Set(participants)].map(async id => {
        const finish = beginMemoryChatActivity(id);
        try { await recordMemoryEvents(id, groups, active); }
        catch { finish(false); }
        finally { finish(); }
    }));
}
