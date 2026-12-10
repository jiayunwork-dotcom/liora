import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, extname } from 'node:path'

/**
 * Build-output release hygiene for `.output/public`.
 *
 * The public directory is served verbatim by the Nitro node-server preset, so
 * every file in it is publicly reachable. Source maps are useful for the Sentry
 * upload during `nuxt build`, but they must never remain in the delivery and
 * shipped scripts/styles must not point at them. The functions here are pure
 * (apart from the explicit filesystem helpers) so the rules can be covered by
 * fast unit tests without running a full build.
 */

export const TEXT_ASSET_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.css', '.html', '.htm'])

/** Extensions that are debug-only source maps and must never be delivered. */
export const SOURCE_MAP_EXTENSION = '.map'

export interface SourceMappingStripResult {
  content: string
  removedComments: number
}

/**
 * Remove every `sourceMappingURL` comment from a JS/CSS/HTML text asset.
 *
 * Handles the forms Vite/Rollup/Workbox emit:
 *   - `//# sourceMappingURL=chunk.js.map` (and legacy `//@`)
 *   - `/*# sourceMappingURL=style.css.map *\/`
 *   - inline `data:application/json;base64,...` maps
 *
 * `//# debugId=...` comments are Sentry debug identifiers and are intentionally
 * left untouched.
 */
export function stripSourceMappingUrls(input: string): SourceMappingStripResult {
  let content = input
  let removedComments = 0

  // Block comments (CSS), removed first so a URL inside one is not also matched
  // by the line-comment rule.
  content = content.replaceAll(/\/\*[#@]\s*sourceMappingURL\s*=[\s\S]*?\*\//gi, () => {
    removedComments += 1
    return ''
  })

  // Line comments (JS and inline HTML scripts). Consume the whole comment to
  // the end of the line, plus any indentation immediately before `//`.
  content = content.replaceAll(/[ \t]*\/\/[#@]\s*sourceMappingURL\s*=[^\r\n]*/gi, () => {
    removedComments += 1
    return ''
  })

  return { content, removedComments }
}

/** Recursively list every `*.map` file under `directory` (sorted). */
export function listSourceMapFiles(directory: string): string[] {
  const found: string[] = []
  const walk = (current: string): void => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const fullPath = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath)
      } else if (entry.isFile() && entry.name.endsWith(SOURCE_MAP_EXTENSION)) {
        found.push(fullPath)
      }
    }
  }
  walk(directory)
  return found.sort()
}

/** Recursively list text assets that may carry a mapping comment. */
export function listTextAssets(directory: string): string[] {
  const found: string[] = []
  const walk = (current: string): void => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const fullPath = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath)
      } else if (entry.isFile() && TEXT_ASSET_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        found.push(fullPath)
      }
    }
  }
  walk(directory)
  return found.sort()
}

export interface StrippedAsset {
  path: string
  removedComments: number
}

export interface SanitizeReport {
  publicDir: string
  mapsRemoved: string[]
  assetsStripped: StrippedAsset[]
  /** Text assets that still mention `sourceMappingURL` after stripping. */
  remainingReferences: string[]
}

/**
 * Delete all standalone maps under `publicDir` and strip mapping comments from
 * every shipped text asset. Safe to run repeatedly (the second pass is a no-op).
 */
export function sanitizePublicDirectory(publicDir: string): SanitizeReport {
  const mapsRemoved = listSourceMapFiles(publicDir)
  for (const mapPath of mapsRemoved) {
    rmSync(mapPath, { force: true })
  }

  const assetsStripped: StrippedAsset[] = []
  const remainingReferences: string[] = []

  for (const assetPath of listTextAssets(publicDir)) {
    const original = readFileSync(assetPath, 'utf8')
    const { content, removedComments } = stripSourceMappingUrls(original)
    if (content !== original) {
      writeFileSync(assetPath, content, 'utf8')
      assetsStripped.push({ path: assetPath, removedComments })
    }
    if (/sourceMappingURL/i.test(content)) {
      remainingReferences.push(relative(publicDir, assetPath))
    }
  }

  return { publicDir, mapsRemoved, assetsStripped, remainingReferences }
}

export interface PrecacheEntry {
  url: string
  revision: string | null
}

const PRECACHE_ENTRY_RE = /\{url:\s*"((?:[^"\\]|\\.)*)"\s*,\s*revision:\s*(?:"((?:[^"\\]|\\.)*)"|null|([^,}]+))\s*\}/g

/**
 * Extract the Workbox precache manifest entries from a generated, minified
 * `sw.js`. Property keys (`url`, `revision`) are not mangled by Workbox's
 * terser configuration.
 */
export function extractPrecacheEntries(swSource: string): PrecacheEntry[] {
  const entries: PrecacheEntry[] = []
  for (const match of swSource.matchAll(PRECACHE_ENTRY_RE)) {
    // Manifest URLs are relative site paths; percent-encoding is handled when
    // resolving them against the filesystem.
    const url = match[1] ?? ''
    let revision: string | null = null
    if (match[2] !== undefined) {
      revision = match[2]
    } else if (match[3] !== undefined && match[3] !== 'null') {
      revision = match[3].trim()
    }
    entries.push({ url, revision: revision === '' ? null : revision })
  }
  if (entries.length > 0) {
    return entries
  }
  // Fallback for alternate formatting: collect every quoted url in the SW.
  const urls = [...swSource.matchAll(/url:\s*"((?:[^"\\]|\\.)*)"/g)].map(m => m[1] ?? '')
  return [...new Set(urls)].map(url => ({ url, revision: null }))
}

/** Normalize a manifest URL to a filesystem-relative path under `publicDir`. */
export function manifestUrlToRelativePath(url: string): string {
  let path = url.split('?')[0]?.split('#')[0] ?? url
  if (path.startsWith('/')) {
    path = path.slice(1)
  }
  return decodeURIComponent(path)
}

/** Return manifest URLs whose target file is missing from `publicDir`. */
export function findMissingPrecacheTargets(publicDir: string, entries: PrecacheEntry[]): string[] {
  const missing: string[] = []
  for (const entry of entries) {
    const relativePath = manifestUrlToRelativePath(entry.url)
    if (!relativePath) {
      continue
    }
    if (!existsSync(join(publicDir, relativePath))) {
      missing.push(entry.url)
    }
  }
  return [...new Set(missing)]
}

/** Manifest entries that point at debug-only source maps (forbidden). */
export function findDiagnosticPrecacheEntries(entries: PrecacheEntry[]): PrecacheEntry[] {
  return entries.filter(entry => /\.map(?:$|[?#])/i.test(entry.url))
}

/** MD5 content revision used by Workbox for stable, unhashed URLs. */
export function contentRevision(buffer: Buffer | Uint8Array): string {
  return createHash('md5').update(buffer).digest('hex')
}
