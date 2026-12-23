import react from '@vitejs/plugin-react'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import { patchAerialPerspective, patchAtmosphere } from './atmospherePatch.ts'

// Fix for the horizon band in takram's aerial perspective (see atmospherePatch.ts).
// Applied to the production build (transform) and to Vite's dev pre-bundle (esbuild).
const ATMOS_FILE = /@takram[\\/]three-atmosphere[\\/]build[\\/].*\.js$/

// Vite keeps its pre-bundle until the plugins' names change: with the patch's own hash in the name, an edited patch is picked up
const PATCH_ID = createHash('sha1').update(readFileSync(new URL('./atmospherePatch.ts', import.meta.url))).digest('hex').slice(0, 8)

function atmospherePatch(): Plugin {
  return {
    name: `dclscape-atmosphere-patch-${PATCH_ID}`,
    enforce: 'pre',
    transform(code, id) {
      if (!ATMOS_FILE.test(id.split('?')[0])) return null
      const a = patchAtmosphere(code)
      const b = patchAerialPerspective(a ?? code)
      const out = b ?? a
      return out == null ? null : { code: out, map: null }
    },
  }
}

// OpenStreetMap store for the dev server (the desktop app keeps it in its data
// folder): one folder on disk that every browser profile, the sandbox and the
// capture tools share, so a new profile never downloads an area again.
// GET /__osm/ lists, GET /__osm/<name> reads, PUT /__osm/<name> writes.
function osmDevStore(): Plugin {
  const dir = new URL('./.osm-cache/', import.meta.url)
  const ok = (n: string): boolean => /^[A-Za-z0-9_.-]{1,120}$/.test(n) && !n.startsWith('.')
  return {
    name: 'dclscape-osm-dev-store',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__osm', (req, res) => {
        const name = decodeURIComponent((req.url ?? '/').replace(/^\/+/, '').split('?')[0])
        try {
          mkdirSync(dir, { recursive: true })
          if (req.method === 'GET' && name === '') {
            res.setHeader('content-type', 'application/json')
            res.end(JSON.stringify(readdirSync(dir).filter(n => ok(n) && !n.endsWith('.tmp'))))
            return
          }
          if (!ok(name)) { res.statusCode = 400; res.end(); return }
          const file = new URL(name, dir)
          if (req.method === 'GET') {
            try { res.setHeader('content-type', 'application/json'); res.end(readFileSync(file)) } catch { res.statusCode = 404; res.end() }
            return
          }
          if (req.method === 'PUT') {
            const parts: Buffer[] = []
            req.on('data', (c: Buffer) => parts.push(c))
            req.on('end', () => {
              const tmp = new URL(name + '.tmp', dir)
              writeFileSync(tmp, Buffer.concat(parts))
              renameSync(tmp, file)
              res.end()
            })
            return
          }
          res.statusCode = 405; res.end()
        } catch (e) { res.statusCode = 500; res.end(String(e)) }
      })
    },
  }
}

// TEST ONLY: the small window model for the building reflections (src/dev/glassMarks.ts), kept outside
// the repo in ~/.dclscape/glassmodel. Dev server only, so a build can never contain it.
function glassModelFiles(): Plugin {
  return {
    name: 'dclscape-glass-model',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__glass', (req, res) => {
        const name = (req.url ?? '').replace(/^\/+/, '').split('?')[0]
        try {
          if (!/^[SML]\.(json|bin)$/.test(name)) throw new Error('no such file')
          res.end(readFileSync(join(homedir(), '.dclscape', 'glassmodel', name)))
        } catch { res.statusCode = 404; res.end() }
      })
    },
  }
}

const APP_VERSION = (JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string }).version

export default defineConfig({
  plugins: [atmospherePatch(), react(), osmDevStore(), glassModelFiles()],
  define: { __APP_VERSION__: JSON.stringify(APP_VERSION) },
  optimizeDeps: {
    esbuildOptions: {
      plugins: [{
        name: 'dclscape-atmosphere-patch',
        setup(build: { onLoad: (o: { filter: RegExp }, cb: (a: { path: string }) => { contents: string; loader: 'js' } | undefined) => void }) {
          build.onLoad({ filter: ATMOS_FILE }, args => {
            const code = readFileSync(args.path, 'utf8')
            const a = patchAtmosphere(code)
            const b = patchAerialPerspective(a ?? code)
            const out = b ?? a
            return out == null ? undefined : { contents: out, loader: 'js' }
          })
        },
      }],
    },
  },
})
