import type { ChatFavorite } from "@/lib/chat-favorites";
import { DiaryDoodle, hashText } from "./diary-doodle";
import { favoritePreview } from "./favorite-content";
import "./favorite-scrap.css";

const doodles = ["smile", "leaf", "star", "seedling"] as const;
const stamp = new Intl.DateTimeFormat("sv-SE", {
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export function FavoriteScrap({ item, onOpen }: { item: ChatFavorite; onOpen: () => void }) {
  const first = item.messages[0];
  const preview = favoritePreview(first?.content || "").trim();
  const date = new Date(item.createdAt);
  const sender = first?.senderName || item.title;
  return (
    <button className="favorite-scrap" type="button" onClick={onOpen}>
      <span className="scrap-paper">
        <span className="scrap-stamp">
          {Number.isFinite(date.getTime()) && (
            <time dateTime={item.createdAt}>{stamp.format(date).replaceAll("-", ".")}</time>
          )}
          <DiaryDoodle kind={doodles[hashText(item.id) % doodles.length]} />
        </span>
        <span className="scrap-excerpt">{preview || (first?.mediaType ? "媒体消息" : "（空消息）")}</span>
        <span className="scrap-footer">
          <span>{item.mode === "offline" ? "线下" : "线上"} · {item.messages.length} 条</span>
          <span className="scrap-signature">— {sender}</span>
        </span>
      </span>
    </button>
  );
}
