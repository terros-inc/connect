// Fails when a changed path isn't classified by .github/review-tiers.yml. Unlisted paths default to T2, so a new
// sensitive directory nobody mapped would otherwise merge on bot review alone; this makes someone place it.
//
//   node .github/review-tiers/check.mts <base>   the paths changed between <base> and HEAD (CI: HEAD^1 of the merge ref)
//   node .github/review-tiers/check.mts          every tracked file
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { parseTierMap, unclassified } from './tierMap.mts'

const git = (args: string[]): string[] => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\n').filter(Boolean)
const [base] = process.argv.slice(2)
// Deleted paths count: removing a sensitive file is as much a change to it as editing it.
const paths = base ? git(['diff', '--name-only', '--no-renames', base, 'HEAD']) : git(['ls-files'])
const missing = unclassified(parseTierMap(readFileSync('.github/review-tiers.yml', 'utf8')), paths)
if (missing.length > 0) {
  for (const path of missing) console.error(`::error file=${path}::${path} is not classified by .github/review-tiers.yml`)
  console.error(`${missing.length} path(s) need a tier in .github/review-tiers.yml (a map edit is T4).`)
  process.exit(1)
}
console.log(`All ${paths.length} path(s) are classified by .github/review-tiers.yml.`)
