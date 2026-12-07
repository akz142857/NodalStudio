import {
  CROWS_FOOT_SYMBOLS,
  CROWS_FOOT_TONES,
  CROWS_FOOT_TONE_COLORS,
  crowsFootMarkerId,
  type CrowsFootSymbol,
} from "./crows-foot-notation";

function renderSymbolGeometry(symbol: CrowsFootSymbol, color: string) {
  switch (symbol) {
    case "one":
      return (
        <>
          <line x1="9" y1="2" x2="9" y2="12" stroke={color} strokeWidth="1.6" strokeLinecap="round" />
          <line x1="13" y1="2" x2="13" y2="12" stroke={color} strokeWidth="1.6" strokeLinecap="round" />
        </>
      );
    case "zeroOne":
      return (
        <>
          <circle cx="6.5" cy="7" r="3" fill="var(--ds-canvas)" stroke={color} strokeWidth="1.5" />
          <line x1="13" y1="2" x2="13" y2="12" stroke={color} strokeWidth="1.6" strokeLinecap="round" />
        </>
      );
    case "many":
      return (
        <>
          <line x1="7" y1="2" x2="7" y2="12" stroke={color} strokeWidth="1.6" strokeLinecap="round" />
          <path d="M 16 2 L 8 7 L 16 12" fill="none" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </>
      );
    case "zeroMany":
      return (
        <>
          <circle cx="5" cy="7" r="2.8" fill="var(--ds-canvas)" stroke={color} strokeWidth="1.5" />
          <path d="M 16 2 L 9 7 L 16 12" fill="none" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </>
      );
  }
}

/**
 * SVG `<marker>` definitions for Crow's Foot ER notation.
 * Mounted with `className="react-flow__marker"` so diagram SVG/PNG export
 * automatically collects and embeds them.
 */
export function CrowsFootMarkerDefs({ idPrefix = "nodal-cf" }: { idPrefix?: string }) {
  return (
    <svg
      className="react-flow__marker"
      aria-hidden="true"
      style={{ position: "absolute", width: 0, height: 0, overflow: "hidden", pointerEvents: "none" }}
    >
      <defs>
        {CROWS_FOOT_TONES.flatMap((tone) =>
          CROWS_FOOT_SYMBOLS.map((symbol) => (
            <marker
              key={crowsFootMarkerId(tone, symbol, idPrefix)}
              id={crowsFootMarkerId(tone, symbol, idPrefix)}
              viewBox="0 0 18 14"
              refX="16"
              refY="7"
              markerWidth="18"
              markerHeight="14"
              markerUnits="userSpaceOnUse"
              orient="auto-start-reverse"
            >
              {renderSymbolGeometry(symbol, CROWS_FOOT_TONE_COLORS[tone])}
            </marker>
          )),
        )}
      </defs>
    </svg>
  );
}
