import { product } from "../../platform/workspaces";
import { useId } from "react";

export function PrismLogo({ size = 24 }: { size?: number }) {
  if(product.productId !== "prism-rover")return <img src="/brand.png" alt="" width={size} height={size} />;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      aria-hidden
      className="shrink-0"
    >
      <path d="M23 2 2 41l17-9Z" fill="#0ab5cf" />
      <path d="M23 2 19 32l12-11Z" fill="#64daf1" />
      <path d="M23 2 46 41 31 21Z" fill="#426bf6" />
      <path d="m31 21 15 20-27-9Z" fill="#6254ed" />
      <path d="M2 41h44l-27-9Z" fill="#3350c4" />
      <path d="m19 32 12-11 5 12Z" fill="#9691ff" />
    </svg>
  );
}

// A small optical motif shared by the welcome screen and empty conversations.
export function PrismBeam() {
  const id = useId();
  return (
    <div className="prism-beam" aria-hidden>
      <svg viewBox="0 0 640 112" preserveAspectRatio="none">
        <defs>
          <linearGradient id={id}>
            <stop stopColor="#19c2d8" stopOpacity="0" />
            <stop offset=".4" stopColor="#1cb8ee" />
            <stop offset=".56" stopColor="#516aff" />
            <stop offset="1" stopColor="#aa6ef2" stopOpacity="0" />
          </linearGradient>
        </defs>
        {Array.from({ length: 15 }, (_, i) => (
          <path
            key={i}
            d={`M0 ${22 + i * 5} C120 ${i * 8 + 44} 165 ${-24 + i * 4} 303 63 M339 62 C440 ${5 + i * 8} 510 ${145 - i * 7} 640 ${i * 6 + 4}`}
            fill="none"
            stroke={`url(#${id})`}
            strokeOpacity={0.22 + i * 0.024}
            strokeWidth=".9"
          />
        ))}
      </svg>
      <PrismLogo size={62} />
    </div>
  );
}
