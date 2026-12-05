// Scheme 1 icon: 64x64 rounded #1C2026 slate base (rx=13) + left #0098DC bar + closed sharp #F0F2F4 polygon M
export const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <rect x="0" y="0" width="64" height="64" rx="13" ry="13" fill="#1C2026"/>
  <rect x="0" y="14" width="4" height="36" fill="#0098DC"/>
  <polygon fill="#F0F2F4" points="14.75,47.25 14.75,16.75 20.1,16.75 33,29.65 45.9,16.75 51.25,16.75 51.25,47.25 46.75,47.25 46.75,24.45 33,38.2 19.25,24.45 19.25,47.25"/>
</svg>`;

export function faviconResponse() {
  return new Response(FAVICON_SVG, {
    status: 200,
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
