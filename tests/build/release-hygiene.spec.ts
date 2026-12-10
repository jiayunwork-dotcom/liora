import type { HygieneNuxtLike } from '../../build/release-hygiene-module'
import { mkdtempSync, readFileSync, existsSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PWA_GLOB_PATTERNS, pwaWorkboxConfig } from '../../build/pwa-config'
import {
  contentRevision,
  extractPrecacheEntries,
  findDiagnosticPrecacheEntries,
  findMissingPrecacheTargets,
  sanitizePublicDirectory,
  stripSourceMappingUrls,
} from '../../build/release-hygiene'
import releaseHygieneModule from '../../build/release-hygiene-module'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))

function makeTempPublicDir(): string {
  return mkdtempSync(join(tmpdir(), 'liora-release-hygiene-'))
}

function writeAsset(publicDir: string, relativePath: string, contents: string | Buffer): void {
  const fullPath = join(publicDir, relativePath)
  mkdirSync(join(fullPath, '..'), { recursive: true })
  writeFileSync(fullPath, contents)
}

describe('build/release-hygiene strip source mapping urls', () => {
  it('removes js line mapping comments including the legacy //@ form', () => {
    const source = 'const answer = 42\n//# sourceMappingURL=entry.ABC.js.map\n'
    const result = stripSourceMappingUrls(source)
    expect(result.removedComments).toBe(1)
    expect(result.content).not.toContain('sourceMappingURL')
    expect(result.content).toContain('const answer = 42')

    const legacy = 'code();\n//@ sourceMappingURL=old.js.map'
    expect(stripSourceMappingUrls(legacy).content).not.toContain('sourceMappingURL')
  })

  it('removes css block mapping comments', () => {
    const css = 'body{color:red}\n/*# sourceMappingURL=entry.CSS.css.map */\n'
    const result = stripSourceMappingUrls(css)
    expect(result.removedComments).toBe(1)
    expect(result.content).not.toContain('sourceMappingURL')
    expect(result.content).toContain('body{color:red}')
  })

  it('removes inline data-uri maps', () => {
    const source = 'const x=1;\n//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozfQ=='
    const result = stripSourceMappingUrls(source)
    expect(result.content).not.toContain('sourceMappingURL')
    expect(result.content).toContain('const x=1;')
  })

  it('keeps sentry debugid comments and ordinary code', () => {
    const source = 'var sentry=1;\n//# debugId=12345678-1234-1234-1234-1234567890ab\n'
    const result = stripSourceMappingUrls(source)
    expect(result.removedComments).toBe(0)
    expect(result.content).toBe(source)
    expect(result.content).toContain('//# debugId=')
  })

  it('removes several mapping comments from one file', () => {
    const source = 'a();\n//# sourceMappingURL=a.js.map\n//# sourceMappingURL=a.js.map\n'
    expect(stripSourceMappingUrls(source).removedComments).toBe(2)
  })
})

describe('build/release-hygiene sanitize public directory', () => {
  let publicDir: string | undefined

  afterEach(() => {
    if (publicDir) {
      rmSync(publicDir, { recursive: true, force: true })
      publicDir = undefined
    }
  })

  it('deletes every standalone map and strips mapping urls from scripts, styles and sw.js', () => {
    publicDir = makeTempPublicDir()
    writeAsset(publicDir, '_nuxt/entry.ABC.js', 'const entry=1;\n//# sourceMappingURL=entry.ABC.js.map\n')
    writeAsset(publicDir, '_nuxt/entry.ABC.js.map', '{"version":3,"sources":[]}')
    writeAsset(publicDir, '_nuxt/entry.CSS.css', '.a{}\n/*# sourceMappingURL=entry.CSS.css.map */\n')
    writeAsset(publicDir, '_nuxt/entry.CSS.css.map', '{"version":3}')
    writeAsset(
      publicDir,
      'sw.js',
      'precache([{url:"_nuxt/entry.ABC.js",revision:null}]);\n//# sourceMappingURL=sw.js.map\n',
    )
    writeAsset(publicDir, 'sw.js.map', '{"version":3}')
    writeAsset(publicDir, 'pwa-192x192.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    const report = sanitizePublicDirectory(publicDir)

    expect(report.mapsRemoved.sort()).toEqual(
      [
        join(publicDir, 'sw.js.map'),
        join(publicDir, '_nuxt', 'entry.ABC.js.map'),
        join(publicDir, '_nuxt', 'entry.CSS.css.map'),
      ].sort(),
    )
    expect(existsSync(join(publicDir, 'sw.js.map'))).toBe(false)
    expect(existsSync(join(publicDir, '_nuxt', 'entry.ABC.js.map'))).toBe(false)
    expect(existsSync(join(publicDir, '_nuxt', 'entry.CSS.css.map'))).toBe(false)

    const entryJs = readFileSync(join(publicDir, '_nuxt', 'entry.ABC.js'), 'utf8')
    expect(entryJs).not.toContain('sourceMappingURL')
    expect(entryJs).toContain('const entry=1;')

    const css = readFileSync(join(publicDir, '_nuxt', 'entry.CSS.css'), 'utf8')
    expect(css).not.toContain('sourceMappingURL')

    const sw = readFileSync(join(publicDir, 'sw.js'), 'utf8')
    expect(sw).not.toContain('sourceMappingURL')
    expect(sw).toContain('precache(')

    // Binary assets are untouched.
    expect(readFileSync(join(publicDir, 'pwa-192x192.png'))).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    expect(report.remainingReferences).toEqual([])

    // Idempotent second pass.
    const second = sanitizePublicDirectory(publicDir)
    expect(second.mapsRemoved).toEqual([])
    expect(second.assetsStripped).toEqual([])
  })
})

describe('build/release-hygiene precache manifest checks', () => {
  it('parses minified workbox entries and validates targets and diagnostics', () => {
    const swSource =
      '!function(){C().precache(t)})([{' +
      '{url:"_nuxt/entry.ABC.js",revision:null},' +
      '{url:"pwa-192x192.png",revision:"cb19e850"},' +
      '{url:"pwa-512x512.png",revision:"7e8646f3"},' +
      '{url:"manifest.webmanifest",revision:"e135bbec"}' +
      '])'
    const entries = extractPrecacheEntries(swSource)
    expect(entries).toEqual([
      { url: '_nuxt/entry.ABC.js', revision: null },
      { url: 'pwa-192x192.png', revision: 'cb19e850' },
      { url: 'pwa-512x512.png', revision: '7e8646f3' },
      { url: 'manifest.webmanifest', revision: 'e135bbec' },
    ])

    const publicDir = makeTempPublicDir()
    try {
      writeAsset(publicDir, '_nuxt/entry.ABC.js', 'x')
      writeAsset(publicDir, 'pwa-192x192.png', 'x')
      writeAsset(publicDir, 'pwa-512x512.png', 'x')
      writeAsset(publicDir, 'manifest.webmanifest', '{}')

      expect(findMissingPrecacheTargets(publicDir, entries)).toEqual([])

      const withMissing = [...entries, { url: '_nuxt/stale.OLD.js', revision: null }]
      expect(findMissingPrecacheTargets(publicDir, withMissing)).toEqual(['_nuxt/stale.OLD.js'])

      const withMap = [...entries, { url: 'sw.js.map', revision: 'deadbeef' }]
      expect(findDiagnosticPrecacheEntries(withMap)).toEqual([{ url: 'sw.js.map', revision: 'deadbeef' }])
      expect(findDiagnosticPrecacheEntries(entries)).toEqual([])
    } finally {
      rmSync(publicDir, { recursive: true, force: true })
    }
  })

  it('uses content hashes so an icon swap changes only that url revision', () => {
    const original192 = Buffer.from('original-pwa-192-bytes')
    const replacement = Buffer.from('another-pwa-icon-512-bytes')
    const unchanged512 = Buffer.from('pwa-512-bytes')

    const rev192Before = contentRevision(original192)
    const rev192After = contentRevision(replacement)
    const rev512Before = contentRevision(unchanged512)
    const rev512After = contentRevision(unchanged512)

    expect(rev192After).not.toBe(rev192Before)
    expect(rev512After).toBe(rev512Before)
    expect(rev192Before).toMatch(/^[0-9a-f]{32}$/)
  })
})

describe('build/pwa-config', () => {
  it('declares the homepage scripts and every pwa icon as precache globs', () => {
    expect(PWA_GLOB_PATTERNS).toContain('_nuxt/*.js')
    expect(PWA_GLOB_PATTERNS).toContain('_nuxt/*.css')
    expect(PWA_GLOB_PATTERNS).toContain('pwa-192x192.png')
    expect(PWA_GLOB_PATTERNS).toContain('pwa-512x512.png')
    expect(PWA_GLOB_PATTERNS).toContain('pwa-512x512-maskable.png')
    expect(pwaWorkboxConfig.sourcemap).toBe(false)
    expect(pwaWorkboxConfig.navigateFallback).toBeNull()
    expect(pwaWorkboxConfig.globPatterns).toEqual([...PWA_GLOB_PATTERNS])
  })

  it('keeps the declared pwa icon files and favicon in the repository', () => {
    for (const icon of [
      'public/pwa-192x192.png',
      'public/pwa-512x512.png',
      'public/pwa-512x512-maskable.png',
      'public/favicon.ico',
    ]) {
      expect(existsSync(join(repoRoot, icon)), icon).toBe(true)
    }
  })

  it('is wired into nuxt.config.ts together with the hygiene module and sentry error handler', () => {
    const config = readFileSync(join(repoRoot, 'nuxt.config.ts'), 'utf8')
    expect(config).toContain("from './build/pwa-config'")
    expect(config).toContain('workbox: pwaWorkboxConfig')
    expect(config).toContain("from './build/release-hygiene-module'")
    expect(config).toContain('releaseHygieneModule')
    expect(config).toContain('errorHandler')
    expect(config).toContain('resolveLibsqlNativeBinaries')
  })
})

describe('build/release-hygiene-module setup', () => {
  it('registers the public-assets hook and sanitizes the configured public dir', () => {
    const publicDir = makeTempPublicDir()
    const rootDir = makeTempPublicDir()
    const hooks = new Map<string, () => void | Promise<void>>()
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const nuxt: HygieneNuxtLike = {
      options: { rootDir, nitro: { output: { publicDir } } },
      hook: (name, handler) => {
        hooks.set(name, handler)
      },
      logger,
    }

    writeAsset(publicDir, 'sw.js', 'precache([]);\n//# sourceMappingURL=sw.js.map\n')
    writeAsset(publicDir, 'sw.js.map', '{}')
    writeAsset(publicDir, '_nuxt/app.js', 'x()\n//# sourceMappingURL=app.js.map\n')
    writeAsset(publicDir, '_nuxt/app.js.map', '{}')

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      releaseHygieneModule({}, nuxt)
      expect(hooks.has('nitro:build:public-assets')).toBe(true)
      expect(hooks.has('close')).toBe(true)

      hooks.get('nitro:build:public-assets')?.()

      expect(existsSync(join(publicDir, 'sw.js.map'))).toBe(false)
      expect(existsSync(join(publicDir, '_nuxt', 'app.js.map'))).toBe(false)
      expect(readFileSync(join(publicDir, 'sw.js'), 'utf8')).not.toContain('sourceMappingURL')
      expect(readFileSync(join(publicDir, '_nuxt', 'app.js'), 'utf8')).not.toContain('sourceMappingURL')
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('[release-hygiene] public-assets:'))
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('removed 2 standalone map(s)'))
      expect(errorSpy).not.toHaveBeenCalled()

      // The close hook is a safe second pass.
      hooks.get('close')?.()
      expect(logger.info).toHaveBeenLastCalledWith(expect.stringContaining('[release-hygiene] close:'))
    } finally {
      errorSpy.mockRestore()
      rmSync(publicDir, { recursive: true, force: true })
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  it('defaults the public dir to <rootdir>/.output/public when nitro output is unset', () => {
    const rootDir = makeTempPublicDir()
    const publicDir = join(rootDir, '.output', 'public')
    mkdirSync(publicDir, { recursive: true })
    writeAsset(publicDir, 'sw.js', 'ok')

    const hooks = new Map<string, () => void | Promise<void>>()
    const nuxt: HygieneNuxtLike = {
      options: { rootDir },
      hook: (name, handler) => hooks.set(name, handler),
    }
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      releaseHygieneModule({}, nuxt)
      expect(() => hooks.get('nitro:build:public-assets')?.()).not.toThrow()
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('[release-hygiene] public-assets:'))
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('precache=0'))
    } finally {
      warnSpy.mockRestore()
      rmSync(rootDir, { recursive: true, force: true })
    }
  })
})
