// Builds the native render engine (native/engine) and puts it where Tauri bundles it next to the
// app: src-tauri/binaries/dcl-engine-<target triple>[.exe] (tauri.conf.json bundle.externalBin).
// Tauri sets TAURI_ENV_TARGET_TRIPLE for its before-commands; otherwise the host's triple is used.
// --if-missing: skip when the binary is already there (dev runs).
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const engine = join(root, 'native', 'engine')
const outDir = join(root, 'src-tauri', 'binaries')
const host = execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/host: (\S+)/)[1]
const triple = process.env.TAURI_ENV_TARGET_TRIPLE || host
const exe = t => (t.includes('windows') ? '.exe' : '')
const dest = join(outDir, `dcl-engine-${triple}${exe(triple)}`)

if (process.argv.includes('--if-missing') && existsSync(dest)) process.exit(0)
mkdirSync(outDir, { recursive: true })

const build = t => {
  console.log(`engine: building for ${t}`)
  execFileSync('cargo', ['build', '--release', '--locked', '--target', t], { cwd: engine, stdio: 'inherit' })
  return join(engine, 'target', t, 'release', `dcl-engine${exe(t)}`)
}

if (triple === 'universal-apple-darwin') {
  // a universal build compiles the app once per architecture, and each pass looks for its own
  // dcl-engine-<arch>; the bundle then takes the universal one
  const arches = ['aarch64-apple-darwin', 'x86_64-apple-darwin']
  const parts = arches.map(build)
  arches.forEach((t, i) => copyFileSync(parts[i], join(outDir, `dcl-engine-${t}`)))
  execFileSync('lipo', ['-create', '-output', dest, ...parts], { stdio: 'inherit' })
} else {
  copyFileSync(build(triple), dest)
}
console.log(`engine: ${dest}`)
