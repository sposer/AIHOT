import { useState } from "react";
import { sourceInitial } from "../../lib/format";

const SWATCHES = ["#1d5561", "#4b463f", "#7a3b2e", "#2b5e4c", "#5e4930"] as const;

/** Round avatar for X accounts (or a source icon); a muted editorial initial when there is no image. */
export function SourceAvatar({ name, iconUrl, avatarUrl, iconSrcSet, avatarSrcSet, size = 18 }: { name: string; iconUrl?: string | null; avatarUrl?: string | null; iconSrcSet?: string; avatarSrcSet?: string; size?: number }) {
  const [failed, setFailed] = useState(false);
  const src = avatarUrl ?? iconUrl;
  if (src && !failed) {
    return (
      <img
        src={src}
        srcSet={avatarUrl ? avatarSrcSet : iconSrcSet}
        sizes={`${size}px`}
        decoding="async"
        alt=""
        width={size}
        height={size}
        loading="lazy"
        onError={() => setFailed(true)}
        className="shrink-0 rounded-full bg-bg-sunk object-cover"
        style={{ width: size, height: size }}
      />
    );
  }
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % SWATCHES.length;
  return (
    <span
      aria-hidden="true"
      className="inline-flex shrink-0 items-center justify-center rounded-full font-semibold text-white ring-1 ring-inset ring-black/10 dark:ring-white/10"
      style={{ width: size, height: size, fontSize: Math.max(9, Math.round(size * 0.5)), background: SWATCHES[h] }}
    >
      {sourceInitial(name)}
    </span>
  );
}
