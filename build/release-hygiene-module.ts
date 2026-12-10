import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  extractPrecacheEntries,
  findDiagnosticPrecacheEntries,
  findMissingPrecacheTargets,
  sanitizePublicDirectory,
} from './release-hygiene'

/**
 * Minimal structural type of the Nuxt instance surface this module uses.
 * Keeping it structural lets the regression spec drive the setup with a mock.
 */
export interface HygieneNuxtLike {
  options: {
    rootDir: string
    nitro?: {
      output?: {
        publicDir?: string
      }
    }
  }
  hook: (name: string, handler: () => void | Promise<void>) => void
  logger?: {
    info?: (message: string) => void
    warn?: (message: string) => void
    error?: (message: string) => void
  }
}

/**
 * Register the release-hygiene hooks on a Nuxt-like instance.
 *
 * Runs after the PWA module has regenerated `sw.js` into `.output/public`
 * (`nitro:build:public-assets` hooks run in module order, and this module is
 * registered after `@vite-pwa/nuxt`). A second pass on Nuxt close makes the
 * cleanup idempotent and covers anything written later.
 *
 * The hook never fails the build: hygiene is a delivery guarantee verified by
 * the repository regression tests, while an unexpected I/O problem must not
 * turn a Sentry upload scenario into a failed build.
 */
export function setupReleaseHygiene(nuxt: HygieneNuxtLike): void {
  const resolvePublicDir = (): string =>
    nuxt.options.nitro?.output?.publicDir ?? resolve(nuxt.options.rootDir, '.output', 'public')

  const logInfo = (message: string): void => {
    if (nuxt.logger?.info) {
      nuxt.logger.info(message)
    } else {
      console.warn(message)
    }
  }

  const run = (stage: string): void => {
    try {
      const publicDir = resolvePublicDir()
      if (!existsSync(publicDir)) {
        return
      }

      const report = sanitizePublicDirectory(publicDir)

      let manifestLine = 'precache manifest not inspected (sw.js missing)'
      const swPath = resolve(publicDir, 'sw.js')
      if (existsSync(swPath)) {
        const entries = extractPrecacheEntries(readFileSync(swPath, 'utf8'))
        const missing = findMissingPrecacheTargets(publicDir, entries)
        const diagnostic = findDiagnosticPrecacheEntries(entries)
        manifestLine = `precache=${entries.length} missing=${missing.length} mapEntries=${diagnostic.length}`
        if (missing.length > 0) {
          console.error(
            `[release-hygiene] ${stage}: precache URLs without a file in this release: ${missing.join(', ')}`,
          )
        }
        if (diagnostic.length > 0) {
          console.error(
            `[release-hygiene] ${stage}: source-map entries must not be precached: ${diagnostic.map(entry => entry.url).join(', ')}`,
          )
        }
      }

      logInfo(
        `[release-hygiene] ${stage}: removed ${report.mapsRemoved.length} standalone map(s), ` +
          `stripped mapping comments from ${report.assetsStripped.length} asset(s); ${manifestLine}`,
      )

      if (report.remainingReferences.length > 0) {
        console.warn(
          `[release-hygiene] ${stage}: sourceMappingURL references remain in: ${report.remainingReferences.join(', ')}`,
        )
      }
    } catch (error) {
      console.error('[release-hygiene] public output sanitization failed:', error)
    }
  }

  nuxt.hook('nitro:build:public-assets', () => run('public-assets'))
  nuxt.hook('close', () => run('close'))
}

/**
 * Nuxt module entry: Nuxt calls module functions with `(options, nuxt)`. The
 * module only relies on the small structural `HygieneNuxtLike` surface above;
 * the parameters are loosely typed here so the function is assignable to
 * Nuxt's `NuxtModule` signature without importing Nuxt-internal types from
 * this standalone build helper. Registered last in `nuxt.config.ts` so the PWA
 * `nitro:build:public-assets` handler (which regenerates `sw.js`) runs first.
 */
// oxlint-disable-next-line typescript/no-explicit-any -- Nuxt's module entry boundary
export default function releaseHygieneModule(_options: any, nuxt: any): void {
  setupReleaseHygiene(nuxt as HygieneNuxtLike)
}
