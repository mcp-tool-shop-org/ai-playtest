# ai-playtest: how it works

Mapped at 2026-12-01 from commit a8a7771 by Atlas 1.26.0.

## What this is

6 parts, mostly TypeScript (55 files), JavaScript (6), CSS (2), Astro (1) and shell (1). Work enters through 3 doors; the busiest is CI, which reaches 3 parts. It deploys a site to GitHub Pages. ai-playtest is a command of a private package (nothing ships it).

## What changed since 2026-11-11 (9b7e505)

- CI now also runs src/cli-verbs.test.ts, src/decisions.test.ts, src/diff.test.ts and 8 more.
- CI now also builds src/calibration.ts, src/decisions.ts, src/diff.ts and 6 more.
- calibration/configs is now written by calibration/calibrate.mjs.
- calibration/runs is now written by calibration/calibrate.mjs.
- calibration/answer-key.json is now read by calibration/calibrate.mjs and test/calibration.test.ts.
- And 8 more new writers and readers of places.
- In src/cli.ts, `main` gained a step, `loadSeatsFile`, before `lintCriteria`.
- In src/cli.ts, `main` gained a step, `lintCriteria`, before `parseAcceptances`.
- In src/cli.ts, `main` gained a step, `parseAcceptances`, before `diffRuns`.
- And 28 more changes to the order of work.
- calibration/README.md is new and belongs to no part, so atlas check fails on it against the previous map.
- calibration/answer-key.json is new and belongs to no part, so atlas check fails on it against the previous map.
- calibration/calibrate.mjs is new and belongs to no part, so atlas check fails on it against the previous map.
- And 10 more new files that belong to no part.
- 35 files added and 19 changed content, across 4 parts.

## What comes in

1. **CI.** On a pull request touching 9 paths; on a push to main touching 9 paths; or by hand. Runs src/cli-verbs.test.ts, src/cli.test.ts, src/coverage.test.ts and 22 more; builds src/calibration.ts, src/cli.ts, src/config.ts and 24 more; checks CHANGELOG.md, LICENSE and src/.
2. **Deploy site to GitHub Pages.** On a push to main touching 2 paths; or by hand. Runs site/astro.config.mjs and site/src/.
3. **ai-playtest** (a command of a private package, which nothing ships). Runs src/cli.ts.

## What happens through CI

1. The workflow runs 18 files in src and 7 files in test; it builds 27 files in src; it checks CHANGELOG.md and LICENSE in the repository root and src/ in src.
2. It uploads coverage to Codecov.

## Who reads the results

CI writes nothing this map can see.

## The other doors

**Deploy site to GitHub Pages** runs site/astro.config.mjs and site/src/, and deploys the site.

**ai-playtest** (a command of a private package, which nothing ships) runs src/cli.ts.

## What breaks what

- **src** is imported only from tests, by 1 part (test), and sits on the path of 2 doors.

## What tends to change together

- **src/cli.ts** and **src/index.ts** changed together in 8 of 12 commits, inside the src part.
- **src/index.ts** and **src/report.ts** changed together in 7 of 11 commits, inside the src part.
- **src/report.ts** and **test/run.test.ts** changed together in 5 of 8 commits, and the test part imports the src part.
- **src/config.ts** and **src/run.ts** changed together in 6 of 11 commits, inside the src part.
- **src/cli.ts** and **src/config.ts** changed together in 6 of 12 commits, inside the src part.

1 file changed together with its own test, as expected.

Confidence is low: fewer than 25 source files reach 10 revisions in the window.

Window: 180 days; a pair counts from 3 shared commits, since 1 source file reaches 10 revisions; the floor rises to 10 when 25 do.

## What no test touches

Every code part is imported by at least one test.

## Written but never read

No place this map can see is written, so none goes unread.

## Helpers that look duplicated

No two parts export a helper that looks alike.

## Generated, never hand-edited

Nothing in this repository writes to a tracked place this map can see.

## Hand-authored

People write .github/, docs/, the repository root and site/; 4 writes with paths built at run time may land here.

## Where to start

.github/workflows/ci.yml → src/cli.ts → src/config.ts → src/ollama.ts → src/openrouter.ts

Read those in order to follow one pull request end to end.

Beside the path, src/cli.ts also calls src/personas.ts, src/providers.ts, src/decisions.ts, src/diff.ts and 3 more files. Beside the path, src/config.ts also calls src/personas.ts.

## What this map cannot see

- 4 writes and 5 reads use paths built at run time and are not named here.
- 2 writes go to places this repository does not track, so they are not listed as generated.
- 19 writes and 28 reads go to a path their caller passes, not to this repository.
- 3 commands are built at run time and not followed, 1 of them in tests.
- 13 files belong to no part: calibration/README.md, calibration/answer-key.json, calibration/calibrate.mjs and 10 more.
- Statistics confidence is low: fewer than 25 source files reach 10 revisions in the window.

Regenerate with `npx --yes @dogfood-lab/atlas map`.
