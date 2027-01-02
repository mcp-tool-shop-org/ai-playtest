# ai-playtest: how it works

Mapped at 2027-01-02 from commit e8e91d5 by Atlas 1.28.0.

## What this is

6 parts, mostly TypeScript (56 files), JavaScript (6), CSS (2), Astro (1) and shell (1). Work enters through 4 doors; the busiest is CI, which reaches 3 parts. It deploys a site to GitHub Pages. ai-playtest is a command of a private package (nothing ships it).

## What changed since 2027-01-02 (b3f6361)

- CI's pull request trigger no longer names `.github/workflows/**`, `atlas/**`, `codecov.yml`, `package-lock.json`, `package.json`, `src/**`, `test/**`, `tsconfig*.json` and `vitest.config.ts`.
- In src/cli.ts, `main` gained a step, `assertSafeSegment`, before `parseAcceptances`.
- In src/cli.ts, `main` lost a step, `createDecisionsClient`.
- In src/diff.ts, `diffRuns` gained a step, `isSafeSegment`, before `isHarnessReason`.
- And 10 more changes to the order of work.
- 17 files changed content, across 4 parts.

## What comes in

1. **CI.** On a pull request; on a push to main touching 9 paths; or by hand. Runs src/cli-verbs.test.ts, src/cli.test.ts, src/coverage.test.ts and 23 more; builds src/calibration.ts, src/cli.ts, src/config.ts and 24 more; checks CHANGELOG.md, LICENSE and src/.
2. **Deploy site to GitHub Pages.** On a push to main touching 2 paths; or by hand. Runs site/astro.config.mjs and site/src/.
3. **OpenSSF Scorecard.** On a `branch_protection_rule` event; on a schedule (`47 3 * * 4`), Thursday at 03:47 UTC; or by hand. Runs no file this map can see.
4. **ai-playtest** (a command of a private package, which nothing ships). Runs src/cli.ts.

## What happens through CI

1. The workflow runs 18 files in src and 8 files in test; it builds 27 files in src; it checks CHANGELOG.md and LICENSE in the repository root and src/ in src.
2. It uploads coverage to Codecov.

## Who reads the results

CI writes nothing this map can see.

## The other doors

**Deploy site to GitHub Pages** runs site/astro.config.mjs and site/src/, and deploys the site.

**OpenSSF Scorecard** runs no file this map can see and uploads a SARIF report to code scanning.

**ai-playtest** (a command of a private package, which nothing ships) runs src/cli.ts.

## What breaks what

- **src** is imported only from tests, by 1 part (test), and sits on the path of 2 doors.

## What tends to change together

- **src/index.ts** and **src/report.ts** changed together in 5 of 6 commits, inside the src part.
- **src/cli.ts** and **src/index.ts** changed together in 4 of 6 commits, inside the src part.
- **src/index.ts** and **test/run.test.ts** changed together in 4 of 6 commits, and the test part imports the src part.
- **src/cli.ts** and **src/report.ts** changed together in 4 of 7 commits, inside the src part.
- **src/index.ts** and **src/run.ts** changed together in 4 of 7 commits, inside the src part.

1 file changed together with its own test, as expected.

Confidence is low: fewer than 25 source files reach 10 revisions in the window.

Window: 180 days; a pair counts from 3 shared commits, since 0 source files reach 10 revisions; the floor rises to 10 when 25 do.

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

Beside the path, src/cli.ts also calls src/personas.ts, src/providers.ts, src/diff.ts, src/decisions.ts and 3 more files. Beside the path, src/config.ts also calls src/personas.ts.

## What this map cannot see

- 4 writes and 5 reads use paths built at run time and are not named here.
- 2 writes go to places this repository does not track, so they are not listed as generated.
- 19 writes and 28 reads go to a path their caller passes, not to this repository.
- 3 commands are built at run time and not followed, 1 of them in tests.
- 13 files belong to no part: calibration/README.md, calibration/answer-key.json, calibration/calibrate.mjs and 10 more.
- Statistics confidence is low: fewer than 25 source files reach 10 revisions in the window.

Regenerate with `npx --yes @dogfood-lab/atlas map`.
