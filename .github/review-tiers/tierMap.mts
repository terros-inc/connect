// Reads the review tier map (.github/review-tiers.yml) and classifies changed paths with it, for the CI check that
// every changed path is classified. terros-inc/sales keeps a copy of this module, where its ruleset generator and
// per-merge audit record read this map too.

export const TIERS = ['T0', 'T1', 'T2', 'T3', 'T4'] as const
export type Tier = (typeof TIERS)[number]
export type TierMap = { humanTeam: string; tiers: Record<Tier, string[]> }

/**
 * Parses the tier map's YAML subset: `humanTeam: <slug>`, then `tiers:` with one `  Tn:` key per tier, each followed by
 * `    - "<glob>"` items. Throws on any other line, so a map this parser misreads can never yield a weaker review.
 */
export function parseTierMap(text: string): TierMap {
  let humanTeam: string | undefined
  let inTiers = false
  let tier: Tier | undefined
  const tiers = Object.fromEntries(TIERS.map((t) => [t, [] as string[]])) as Record<Tier, string[]>
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.replace(/\s+#.*$/, '').trimEnd()
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    const team = /^humanTeam:\s*([\w-]+)$/.exec(line)
    const tierKey = /^ {2}(T[0-4]):$/.exec(line)
    const item = /^ {4}- "([^"]+)"$/.exec(line)
    if (team && !inTiers) humanTeam = team[1]
    else if (line === 'tiers:') inTiers = true
    else if (inTiers && tierKey) tier = tierKey[1] as Tier
    else if (inTiers && tier && item) {
      globToRegExp(item[1])
      tiers[tier].push(item[1])
    }
    else throw new Error(`review-tiers.yml line ${index + 1} is not in the supported format: ${raw}`)
  }
  if (!humanTeam) throw new Error('review-tiers.yml has no humanTeam')
  if (!inTiers) throw new Error('review-tiers.yml has no tiers')
  return { humanTeam, tiers }
}

/**
 * The subset of GitHub's ruleset glob syntax the maps use: `*` and `?` stay within one directory, `**` as a whole path
 * segment crosses them, and dotfiles match like any other file. Anything else (`[...]`, `{...}`, `!`, a `**` inside a
 * segment) throws, because GitHub and this matcher could read it differently.
 */
export function globToRegExp(glob: string): RegExp {
  let source = ''
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]
    const segmentStart = i === 0 || glob[i - 1] === '/'
    if (glob.startsWith('**', i)) {
      if (!segmentStart || ![undefined, '/'].includes(glob[i + 2])) throw new Error(`unsupported glob: ${glob}`)
      source += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'
      i += 2
    } else if (char === '*') source += '[^/]*'
    else if (char === '?') source += '[^/]'
    else if ('[]{}!'.includes(char)) throw new Error(`unsupported glob: ${glob}`)
    else source += char.replace(/[.+^$()|\\]/g, '\\$&')
  }
  return new RegExp(`^${source}$`)
}

export type Match = { tier: Tier; pattern: string }

/** The highest tier any pattern gives `path`, or undefined when no pattern matches it. */
export function classify(map: TierMap, path: string): Match | undefined {
  for (const tier of [...TIERS].reverse()) {
    const pattern = map.tiers[tier].find((glob) => globToRegExp(glob).test(path))
    if (pattern) return { tier, pattern }
  }
  return undefined
}

/** The paths no pattern classifies. */
export function unclassified(map: TierMap, paths: string[]): string[] {
  return paths.filter((path) => !classify(map, path))
}

// The policy's tier for a path the map doesn't list.
const UNLISTED: Tier = 'T2'

/** A change's tier: the highest tier of any path it touches, with the path and pattern that set it. */
export function changeTier(map: TierMap, paths: string[]): (Match & { path: string }) | undefined {
  let highest: (Match & { path: string }) | undefined
  for (const path of paths) {
    const match = classify(map, path) ?? { tier: UNLISTED, pattern: '(unlisted)' }
    if (!highest || TIERS.indexOf(match.tier) > TIERS.indexOf(highest.tier)) highest = { ...match, path }
  }
  return highest
}
