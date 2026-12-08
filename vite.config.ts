import react from '@vitejs/plugin-react'
import { readFileSync } from 'node:fs'
import { defineConfig, type Plugin } from 'vite'
import { patchAerialPerspective, patchAtmosphere } from './atmospherePatch.ts'

// Fix for the horizon band in takram's aerial perspective (see atmospherePatch.ts).
// Applied to the production build (transform) and to Vite's dev pre-bundle (esbuild).
const ATMOS_FILE = /@takram[\\/]three-atmosphere[\\/]build[\\/].*\.js$/

function atmospherePatch(): Plugin {
  return {
    name: 'dclscape-atmosphere-patch',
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

const APP_VERSION = (JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string }).version

export default defineConfig({
  plugins: [atmospherePatch(), react()],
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
