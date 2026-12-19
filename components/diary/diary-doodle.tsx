export function hashText(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash;
}

export function DiaryDoodle({ kind }: { kind: "smile" | "leaf" | "star" | "seedling" }) {
  return (
    <svg className={`diary-paper-doodle diary-paper-doodle-${kind}`} viewBox="0 0 48 48" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" strokeLinejoin="round">
      {kind === "smile" ? <><circle cx="16" cy="19" r="1" fill="currentColor" /><circle cx="28" cy="18" r="1" fill="currentColor" /><path d="M15 26 Q22 34 30 25 M35 13 l5 -5 M38 18 l6 -2" /></> : null}
      {kind === "star" ? <><path d="M23 8 L25 19 36 23 25 26 22 38 18 26 8 23 19 19 Z M36 10 l2 -4 M40 14 l5 -1" /></> : null}
      {kind === "leaf" ? <><path d="M7 43 Q17 25 39 7 M17 27 Q7 24 10 12 Q20 17 17 27 M25 20 Q21 9 34 5 Q34 15 25 20 M18 29 Q29 20 37 27 Q28 34 18 29" /><path d="M10 15 l7 12 M27 18 l5 -9 M20 28 l13 -1" opacity=".55" /></> : null}
      {kind === "seedling" ? <><path d="M24 40 Q24 27 23 18 M23 26 Q10 28 8 14 Q20 14 23 26 M23 20 Q27 8 40 10 Q37 23 23 20 M12 41 Q23 38 36 41" /></> : null}
    </svg>
  );
}
