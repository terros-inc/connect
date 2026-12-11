import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { Ajv } from 'ajv'

const ROOT = resolve(import.meta.dirname, '..')
const PLUGIN = join(ROOT, 'plugins', 'terros')

// The decided addresses. Claude lists per-endpoint tools for these toolsets with writes on. Activity, contact, game,
// program, and report are included so the programs and competitions skills can read, and write after confirmation.
// Quiz and video are not public toolsets. Cursor gets the hosted default (search, describe and call), which is read-only.
const CLAUDE_MCP_URL =
  'https://mcp.terros.com/mcp?tools=endpoints&toolsets=account,activity,calendar,contact,custom-field,disposition,game,location,program,report,search,task,team,user&writes=enabled'
const CURSOR_MCP_URL = 'https://mcp.terros.com/mcp'
// Claude's directory refuses a plugin that bundles an image it does not load, so both listings name the hosted logo.
const LOGO_URL = 'https://www.terros.com/brand/terros-icon-blue.png'

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
const claudeManifest = readJson(join(PLUGIN, '.claude-plugin', 'plugin.json'))
const cursorManifest = readJson(join(PLUGIN, '.cursor-plugin', 'plugin.json'))

// Cursor's schemas declare `format: email` and `uri`; the URLs are pinned below, so formats are not checked here.
const ajv = new Ajv({ allErrors: true, validateFormats: false })
const cursorSchema = (name) => ajv.compile(readJson(join(import.meta.dirname, 'cursor-schemas', `${name}.schema.json`)))

/** A manifest path the clients resolve inside `base`: relative, no `..`, and present. */
function assertInside(base, path, what) {
  assert.ok(!isAbsolute(path) && !/^[a-z]+:/i.test(path), `${what} must be a relative path: ${path}`)
  assert.ok(!path.split(/[\\/]/).includes('..'), `${what} must not contain "..": ${path}`)
  const target = resolve(base, path)
  assert.ok(!relative(base, target).startsWith('..'), `${what} escapes ${relative(ROOT, base)}: ${path}`)
  assert.ok(existsSync(target), `${what} does not exist: ${path}`)
  return target
}

/** Exactly one server, `terros`, at `url`, with nothing that could carry a credential. */
function assertMcpConfig(file, url) {
  assert.deepEqual(readJson(join(PLUGIN, file)), { mcpServers: { terros: { type: 'http', url } } })
}

test('both marketplaces list the plugin by a relative path to its folder', () => {
  for (const client of ['claude', 'cursor']) {
    const marketplace = readJson(join(ROOT, `.${client}-plugin`, 'marketplace.json'))
    assert.deepEqual(
      marketplace.plugins.map(({ name, source }) => ({ name, source })),
      [{ name: 'terros', source: './plugins/terros' }]
    )
    assert.equal(assertInside(ROOT, marketplace.plugins[0].source, `${client} source`), PLUGIN)
    assert.equal(marketplace.owner.name, 'Terros Inc')
  }
  const validate = cursorSchema('marketplace')
  assert.ok(validate(readJson(join(ROOT, '.cursor-plugin', 'marketplace.json'))), ajv.errorsText(validate.errors))
})

test('the Cursor manifest matches Cursor’s schema and points at the read-only hosted default', () => {
  const validate = cursorSchema('plugin')
  assert.ok(validate(cursorManifest), ajv.errorsText(validate.errors))
  assert.equal(cursorManifest.logo, LOGO_URL)
  assert.equal(assertInside(PLUGIN, cursorManifest.mcpServers, 'mcpServers'), join(PLUGIN, 'mcp.json'))
  assertMcpConfig('mcp.json', CURSOR_MCP_URL)
})

test('the Claude manifest points at the listing URL and the public links', () => {
  // Claude loads `.mcp.json` by default; a second declaration would only invite the two to drift.
  assert.equal(claudeManifest.mcpServers, undefined)
  assertMcpConfig('.mcp.json', CLAUDE_MCP_URL)
  assert.equal(claudeManifest.icon, LOGO_URL)
  assert.deepEqual(
    [
      claudeManifest.homepage,
      claudeManifest.documentationUrl,
      claudeManifest.supportUrl,
      claudeManifest.privacyPolicyUrl,
      claudeManifest.termsOfServiceUrl,
    ],
    [
      'https://www.terros.com',
      'https://docs.terros.com',
      'https://help.terros.com/en/',
      'https://www.terros.com/privacy-policy',
      'https://www.terros.com/terms-of-service',
    ]
  )
})

test('both clients install the same plugin: name, version, license and shared skills', () => {
  for (const field of ['name', 'version', 'license', 'displayName']) {
    assert.equal(claudeManifest[field], cursorManifest[field], field)
  }
  assert.equal(claudeManifest.author.name, 'Terros Inc')
  assert.equal(cursorManifest.author.name, claudeManifest.author.name)
  for (const manifest of [claudeManifest, cursorManifest]) assert.equal(manifest.skills, undefined)
  const skills = readdirSync(join(PLUGIN, 'skills'))
  assert.ok(skills.length > 0)
  for (const skill of skills) {
    const text = readFileSync(join(PLUGIN, 'skills', skill, 'SKILL.md'), 'utf8')
    const frontMatter = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? ''
    assert.match(frontMatter, new RegExp(`^name: ${skill}$`, 'm'), `${skill}: name must match its folder`)
    assert.match(frontMatter, /^description: \S.*$/m, `${skill}: needs a one-line description`)
  }
})

test('the plugin folder bundles no images or fonts', () => {
  const bundled = readdirSync(PLUGIN, { recursive: true }).filter((path) =>
    /\.(png|jpe?g|gif|svg|webp|woff2?|ttf|otf)$/i.test(path)
  )
  assert.deepEqual(bundled, [])
})

test('the plugin has no hooks, mods, executables or local servers', () => {
  // Claude's directory refuses a mod from an unverified organization and claude.ai refuses a top-level bin/.
  for (const path of ['hooks', 'bin', 'commands', 'agents', 'rules']) {
    assert.ok(!existsSync(join(PLUGIN, path)), `unexpected ${path}`)
  }
  for (const manifest of [claudeManifest, cursorManifest]) {
    for (const field of ['hooks', 'userConfig', 'variables', 'commands', 'agents', 'rules']) {
      assert.equal(manifest[field], undefined, field)
    }
  }
})
