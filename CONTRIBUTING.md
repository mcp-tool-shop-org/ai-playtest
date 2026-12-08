# Contributing to ai-playtest

Thank you for contributing to `ai-playtest`.

## Prerequisites

- Node.js >= 20 (`engines.node` in `package.json`)
- npm (matching `package-lock.json`)

## Development Setup

```sh
npm ci
npm run verify
npm run build
```

- `npm run typecheck` checks both `src/` (`tsconfig.json`) and tests (`tsconfig.test.json`).
- `npm test` runs the Vitest suite (including property-based fuzz tests).
- `npm run build` compiles `src/` into `dist/`.

## Pull Request Guidelines

1. Keep changes focused and include tests for new behavior or bug fixes (target >= 90% patch coverage).
2. Run `npm run verify` and `npm run build` before opening a pull request.
3. Do not commit secrets, credentials, personal paths, or generated `runs/` output.
4. For security-sensitive issues, follow [SECURITY.md](SECURITY.md) instead of opening a public issue or PR.
