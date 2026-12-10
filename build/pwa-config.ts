// Shared PWA/Workbox configuration for the Liora release build.
//
// The patterns are relative to the Workbox `globDirectory`, which
// `@vite-pwa/nuxt` points at `.output/public` (the directory that is served
// verbatim by `node .output/server/index.mjs`).
//
// Why the patterns are explicit: the Nuxt PWA module only adds the
// `_nuxt/builds` JSON glob to `workbox.globPatterns` when Nuxt's app manifest
// is enabled, and assigning that array replaces Workbox's built-in
// `**/*.{js,css,html}` default. Without explicit patterns the generated
// `sw.js` precached only the app-manifest JSON and the web manifest, so the
// homepage's own scripts/styles and the PWA icons were never precached.
//
// `_nuxt/` entries get `revision: null` from Workbox's
// `dontCacheBustURLsMatching` (the Nuxt module sets the `/_nuxt/` regex)
// because their filenames already carry content hashes. Stable icon URLs keep
// a content-hash revision, so swapping an icon's bytes changes only that
// URL's cache version while untouched icons keep theirs.

/** Homepage-appropriate assets that must be in the precache manifest. */
export const PWA_GLOB_PATTERNS: string[] = [
  // Every hashed client chunk and stylesheet emitted by the Nuxt client build
  // lives directly in `_nuxt/`; this includes all scripts and styles the
  // server-rendered homepage references (entry plus modulepreloads).
  '_nuxt/*.js',
  '_nuxt/*.css',
  // The small Arthash WASM prefetched by the homepage.
  '_nuxt/*.wasm',
  // Stable, unhashed PWA icons declared in the web manifest.
  'pwa-192x192.png',
  'pwa-512x512.png',
  'pwa-512x512-maskable.png',
  // Browser icon referenced by every page head.
  'favicon.ico',
]

/**
 * Workbox options passed through `pwa.workbox` in `nuxt.config.ts`.
 * `navigateFallback: null` keeps the SSR server (not a static index.html) in
 * charge of navigation. `sourcemap: false` stops Workbox from emitting a public
 * `sw.js.map`; browser chunk maps are handled by the Sentry upload and the
 * release-hygiene cleanup instead.
 *
 * The largest emitted app chunk is ~4.8 MiB (vendor bundle); Workbox's default
 * 2 MiB cap both drops it from the manifest and makes vite-plugin-pwa fail the
 * build, so raise the cap above the largest asset.
 */
export const pwaWorkboxConfig = {
  navigateFallback: null,
  sourcemap: false,
  maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
  globPatterns: [...PWA_GLOB_PATTERNS],
}
