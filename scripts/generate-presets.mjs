import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DSH_PINNED_VERSION as expectedVersion } from '../src/config.mjs'

const modes = ['standard', 'ptc', 'minimal', 'cordis']
const root = fileURLToPath(new URL('../', import.meta.url))
const begin = '# BEGIN GENERATED NATIVE PRESETS'
const end = '# END GENERATED NATIVE PRESETS'

/**
 * Cordis only indexes top-level rows and replaces config as a whole. Rebase a
 * deliberately small delta on the real published preset, preserving upstream
 * YAML types (including !!js), nested groups, ordering and multiline prompts.
 * Fail closed on changes to the structural anchors; do not match tool names.
 */
export function renderNativePresetPatch(webRoot) {
  const pkg = JSON.parse(readFileSync(resolve(webRoot, 'package.json'), 'utf8'))
  if (pkg.name !== '@deepseek-ai/dsh-web-app' || pkg.version !== expectedVersion) {
    throw new Error(`Expected @deepseek-ai/dsh-web-app@${expectedVersion}`)
  }

  const builtinOverrides = []
  const compatibilityRows = []
  for (const [index, mode] of modes.entries()) {
    const source = readFileSync(resolve(webRoot, `presets/${mode}.patch.yml`), 'utf8').replaceAll('\r\n', '\n')
    // Keep the host's order, including gaps occupied by untouched presets such as chat.
    const order = source.match(/^        order: (\d+)$/m)?.[1]
    if (!order) throw new Error(`Missing upstream preset order: ${mode}`)
    const header = `- insert:\n    - id: preset-${mode}\n      name: '@deepseek-ai/dsh-agent-preset'\n      config:\n        id: ${mode}\n        order: ${order}\n        plugins:\n`
    const offset = source.indexOf(header)
    if (offset === -1) throw new Error(`Unexpected upstream preset layout: ${mode}`)
    let roster = source.slice(offset + header.length).trimEnd()
    if (!roster.includes('          - id: persona') || roster.split('\n').some((line) => line && !line.startsWith('          '))) {
      throw new Error(`Unexpected upstream roster layout: ${mode}`)
    }
    const command = "name: '@deepseek-ai/dsh-command-compact'"
    if (roster.split(command).length !== 2) throw new Error('Unexpected compact command roster: ' + mode)
    roster = roster.replace(command, "name: 'agy2dsh/compact-command'")
    if (mode !== 'minimal') {
      const fsTool = "          - id: tool-fs\n            name: '@deepseek-ai/dsh-tool-fs'"
      if (!roster.includes(fsTool + '\n          - id:') || roster.split(fsTool).length !== 2) {
        throw new Error(`Unexpected tool-fs row: ${mode}`)
      }
      // The wrapper remounts the *same* stock plugin, selecting only its
      // edit registration. DSH's applyPatch defaults from edit; pin it to the
      // stock true value so Pi/external mode does not remove apply_patch.
      roster = roster.replace(fsTool,
        "          - id: tool-fs\n            name: 'agy2dsh/profile-fs'")
    }
    builtinOverrides.push([
        `- id: preset-${mode}`,
        "  name: '@deepseek-ai/dsh-agent-preset'",
        '  config:',
        `    id: ${mode}`,
        `    order: ${order}`,
        '    plugins:',
        roster.replace(/^ {4}/gm, ''),
    ].join('\n'))
    // Keep old session IDs resumable until the DSH registry gains an alias API.
    // Minimal keeps the upstream tools and engine; only compact command presentation is replaced.
    compatibilityRows.push([
      `    - id: preset-agy-dsh-${mode}`,
      "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:',
      `        id: agy-dsh-${mode}`,
      `        order: ${81 + index}`,
      `        name: 'Legacy compatibility · ${mode}'`,
      `        description: 'For existing agy-dsh-${mode} sessions; use the built-in ${mode} mode for new sessions.'`,
      '        plugins:',
      roster,
    ].join('\n'))
  }
  return [
    begin,
    `# Generated from @deepseek-ai/dsh-web-app@${expectedVersion}. Do not edit by hand.`,
    ...builtinOverrides,
    '- insert:\n' + compatibilityRows.join('\n'),
    end,
  ].join('\n') + '\n'
}

/** Emit a post-bundle profile overlay for hosts that want stock edit. The
 *  whole row is necessary under 0.3.0-rc.1's replace-only config semantics. */
export function renderStockEditOverlay(webRoot) {
  renderNativePresetPatch(webRoot) // validate the pinned mode shape first
  return ['standard', 'ptc', 'cordis'].map((mode) => {
    const path = resolve(webRoot, `presets/${mode}.patch.yml`)
    return readFileSync(path, 'utf8').replaceAll('\r\n', '\n')
      .split('- insert:\n')[1].replace(/^ {4}/gm, '').replace("name: '@deepseek-ai/dsh-command-compact'", "name: 'agy2dsh/compact-command'").trimEnd()
  }).join('\n') + '\n'
}

export function buildPatch(current, webRoot) {
  const start = current.indexOf(begin)
  const finish = current.indexOf(end)
  if (start === -1 || finish < start || current.indexOf(begin, start + 1) !== -1) {
    throw new Error('Expected one generated patch section')
  }
  return current.slice(0, start) + renderNativePresetPatch(webRoot) + current.slice(finish + end.length).replace(/^\n/, '')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [webRoot, check] = process.argv.slice(2)
  if (!webRoot || (check && !['--check','--stock-edit-overlay'].includes(check))) {
    throw new Error('Usage: node scripts/generate-presets.mjs <installed dsh-web-app package dir> [--check | --stock-edit-overlay]')
  }
  const path = resolve(root, 'cordis.patch.yml')
  const current = readFileSync(path, 'utf8')
  const generated = buildPatch(current, webRoot)
  if (check === '--stock-edit-overlay') {
    process.stdout.write(renderStockEditOverlay(webRoot))
  } else if (check === '--check') {
    if (current !== generated) throw new Error('Bundled DSH presets are stale; regenerate and review the diff')
  } else {
    writeFileSync(path, generated)
  }
}
