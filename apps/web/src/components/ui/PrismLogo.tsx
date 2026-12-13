import { useId } from "react";

export function PrismLogo({ size = 18 }: { size?: number }) {
  const uid = useId();
  const strokeId = `${uid}-stroke`;
  const facetId = `${uid}-facet`;

  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className="shrink-0">
      <defs>
        <linearGradient id={strokeId} x1="4" y1="3" x2="19" y2="20" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="55%" stopColor="#38BDF8" />
          <stop offset="100%" stopColor="#A78BFA" />
        </linearGradient>
        <linearGradient id={facetId} x1="11.2" y1="3.4" x2="17" y2="19.2" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FAFAFA" stopOpacity="0.18" />
          <stop offset="100%" stopColor="#38BDF8" stopOpacity="0.06" />
        </linearGradient>
      </defs>
      {/* Incoming beam */}
      <path d="M1.8 14.3L8.2 12.1" stroke="#FAFAFA" strokeOpacity="0.88" strokeWidth="1.5" strokeLinecap="round" />
      {/* Refracted spectrum rays */}
      <path d="M14.3 10.9L22.2 9.2" stroke="#38BDF8" strokeWidth="1.45" strokeLinecap="round" />
      <path d="M14.9 12.4L22.5 12.5" stroke="#A78BFA" strokeWidth="1.45" strokeLinecap="round" />
      <path d="M15.5 13.9L22.1 15.8" stroke="#10B981" strokeWidth="1.45" strokeLinecap="round" />
      {/* Faceted glass prism */}
      <polygon points="11.2,3.4 4.2,19.4 18.2,19.4" fill={`url(#${facetId})`} />
      <path d="M11.2 3.4V13.4M4.8 19L11.2 13.4L17.6 19" stroke="#E4E4E7" strokeOpacity="0.38" strokeWidth="1" strokeLinecap="round" />
      <polygon
        points="11.2,3.4 4.2,19.4 18.2,19.4"
        stroke={`url(#${strokeId})`}
        strokeWidth="1.65"
        strokeLinejoin="round"
      />
      <circle cx="11.2" cy="13.4" r="1.25" fill="#FAFAFA" />
    </svg>
  );
}
