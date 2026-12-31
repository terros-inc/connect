import assert from 'node:assert/strict'
import { test } from 'node:test'
import { changeTier, classify, globToRegExp, parseTierMap, unclassified } from './tierMap.mts'

// A pattern the parser skipped would silently drop that path's human review.
test('a map line outside the supported format is refused, not skipped', () => {
  const valid = 'humanTeam: developers # who approves\ntiers:\n  T3:\n    - "apps/infra/**" # infra\n  T4:\n    - "AGENTS.md"\n'
  assert.deepEqual(parseTierMap(valid).tiers.T3, ['apps/infra/**'])
  for (const line of ['  T3: ["apps/infra/**"]', '    - apps/infra/**', '  T5:', "    - 'apps/infra/**'", '    - "{a,b}/**"']) {
    assert.throws(() => parseTierMap(`${valid}${line}\n`), /not in the supported format|unsupported glob/)
  }
  assert.throws(() => parseTierMap('tiers:\n  T3:\n    - "a/**"\n'), /no humanTeam/)
})

// A matcher that let `*` cross directories, or missed dotfiles, would put sensitive files in the wrong tier.
test('globs follow the ruleset syntax the maps use', () => {
  const matches = (glob: string, path: string): boolean => globToRegExp(glob).test(path)
  assert.ok(matches('**/*.md', 'README.md'))
  assert.ok(matches('**/*.md', '.github/pull_request_template.md'))
  assert.ok(matches('apps/infra/**', 'apps/infra/src/iam/role.ts'))
  assert.ok(!matches('apps/infra/**', 'apps/infrastructure.ts'))
  assert.ok(matches('packages/*/src/migration/**', 'packages/api-plan/src/migration/001.ts'))
  assert.ok(!matches('packages/*/src/migration/**', 'packages/api-plan/lib/src/migration/001.ts'))
  assert.ok(matches('packages/api-entity/src/user/remove*', 'packages/api-entity/src/user/removeWorker.ts'))
  assert.ok(!matches('packages/api-entity/src/user/remove*', 'packages/api-entity/src/user/remove/x.ts'))
  assert.ok(!matches('sst.config.ts', 'sstXconfig.ts'))
  assert.throws(() => globToRegExp('apps/**.ts'), /unsupported glob/)
})

test('the highest tier wins, unlisted paths are T2 and are reported as unclassified', () => {
  const map = parseTierMap(
    'humanTeam: developers\ntiers:\n  T1:\n    - "packages/api-*/**"\n  T3:\n    - "packages/api-auth/**"\n  T4:\n    - "**/AGENTS.md"\n'
  )
  assert.deepEqual(classify(map, 'packages/api-auth/src/login.ts'), { tier: 'T3', pattern: 'packages/api-auth/**' })
  assert.deepEqual(classify(map, 'packages/api-auth/AGENTS.md'), { tier: 'T4', pattern: '**/AGENTS.md' })
  assert.equal(classify(map, 'scripts/new.sh'), undefined)
  assert.deepEqual(unclassified(map, ['packages/api-plan/a.ts', 'scripts/new.sh']), ['scripts/new.sh'])
  assert.deepEqual(changeTier(map, ['packages/api-plan/a.ts', 'scripts/new.sh']), {
    tier: 'T2',
    pattern: '(unlisted)',
    path: 'scripts/new.sh',
  })
  assert.equal(changeTier(map, ['packages/api-plan/a.ts', 'packages/api-auth/x.ts'])?.path, 'packages/api-auth/x.ts')
  assert.equal(changeTier(map, []), undefined)
})
