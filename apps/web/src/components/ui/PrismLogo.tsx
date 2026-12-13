import { useId } from "react";

export function PrismLogo({ size = 18 }: { size?: number }) {
  const gradId = useId();
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="shrink-0">
      <defs>
        <linearGradient id={gradId} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FAFAFA" />
          <stop offset="55%" stopColor="#38BDF8" />
          <stop offset="100%" stopColor="#A78BFA" />
        </linearGradient>
      </defs>
      <path
        d="M12 2.75L21 18.75H3L12 2.75Z"
        stroke={`url(#${gradId})`}
        strokeWidth="1.65"
        strokeLinejoin="round"
      />
      <path d="M12 2.75V18.75" stroke={`url(#${gradId})`} strokeWidth="1.35" strokeLinecap="round" />
      <path d="M12 11.5L21 18.75" stroke={`url(#${gradId})`} strokeWidth="1.35" strokeLinecap="round" />
      <circle cx="12" cy="11.5" r="1.5" fill="#38BDF8" />
    </svg>
  );
}
