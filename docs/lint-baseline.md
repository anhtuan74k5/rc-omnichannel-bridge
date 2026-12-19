# Lint baseline

How linting is set up in this repository, the baseline recorded when ESLint was
added, and the latest result.

## Current result

On 18 Dec 2026, in GitHub Actions CI on Node 22 and 24, `npm run lint` reported
**0 errors and 0 warnings**. For later results, see the `npm run lint` step of the
latest run on the
[Actions page](https://github.com/anhtuan74k5/rc-omnichannel-bridge/actions)
(workflow `.github/workflows/ci.yml`).

## Setup

- `npm run lint` runs ESLint 10 with the flat config in `eslint.config.js`, on the
  tracked code only: `index.js`, `eslint.config.js`, `deploy/`, `scripts/`, `src/`
  and `test/`.
- Rules: the ESLint `recommended` set, plus `no-unused-vars`, `eqeqeq`, `no-var`,
  `prefer-const` and `no-useless-assignment` at `warn`.
- `no-unused-vars` ignores names that start with `_` (arguments, variables and
  caught errors), so an intentionally unused value is written as `_name`.
- `no-useless-assignment` is `error` in ESLint 10's recommended set. It was lowered
  to `warn` so the hits found in the baseline did not fail CI; they are now fixed.
- CI runs `npm run lint` before `npm test` on Node 22 and 24. Lint fails the build
  only on errors; warnings are reported but do not fail it.

## Baseline (24 Nov 2026)

The first run of `npm run lint` reported **0 errors and 9 warnings**:

| Rule | Level | Count |
| --- | --- | --- |
| `no-unused-vars` | warn | 6 |
| `no-useless-assignment` | warn | 3 |
| `eqeqeq`, `no-var`, `prefer-const` | warn | 0 |

The warnings were six unused variables (two `catch` errors, one constant and three
in tests) and three values
assigned and then overwritten before use (in the Facebook file download and the
Rocket.Chat client). None of them pointed to a bug. The code has since been moved
into `src/` and changed, so the per-file list from that run no longer applies and
is not kept here.

## Next steps

The baseline warnings have all been fixed. A next step is to keep it that way by
running `eslint --max-warnings 0` in CI, or by raising the rules to `error`.
CI does not do this yet.

## Decisions

- No Prettier: it would reformat many files at once. `.editorconfig` sets the
  basic style instead.
- `.editorconfig` sets `end_of_line = lf` (`crlf` for `.ps1` scripts). Git stores LF in the index; a Windows
  working tree may show CRLF because of `core.autocrlf`.
