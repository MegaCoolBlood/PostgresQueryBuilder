# PostgreSQL Query Booster — agent guide

VS Code extension (TypeScript, CommonJS, `strict`, VS Code ≥ 1.101, Node ≥ 18)
for browsing, editing and querying PostgreSQL: tree views, an Excel-like Data
Viewer webview, an export service and a PL/pgSQL formatter that is also shipped
as a CLI and a language server.

## Before you start

- `npm test` — `tsc -p ./` into `out/`, then `node --test`. ~1000 tests, fast,
  offline. Run it after every source change.
- `npm run typecheck` — `tsc --noEmit`; `npm run lint` — eslint 9 flat config
  ([eslint.config.js](eslint.config.js)), warnings are tolerated, errors are not.
- **Two build outputs.** Tests run `out/` (tsc); the installed extension runs
  the bundled `dist/extension.js` (esbuild). A change is only visible in the
  running extension after `npm run package` / `npm run deploy` and a window
  reload — this is the most common source of "my fix does nothing".
- `src/webview/**` is read from disk at runtime and is deliberately not bundled,
  so it cannot import from `src/`.

## Non-negotiables

- Every user-visible string is **English** — including `CHANGELOG.md`, whose
  historical German entries were translated in 3.0.3.
- No literal colours or raw `z-index` in any webview; [STYLEGUIDE.md](STYLEGUIDE.md)
  is binding and enforced by tests.
- Command ids, view ids, setting keys and stored file formats are the user's
  persisted state — rename labels, never identifiers.
- Values reach the database as parameters (`$1`), never by string interpolation.
- Do not relax or delete a guard test to make a change pass.

## Git workflow

- `main` holds releases only; `dev` is the integration branch. Never commit
  directly on either — only merge commits land there.
- Every change gets its own branch off `dev`: `feature/<topic>`, `fix/<topic>`,
  `docs/<topic>`, …, `release/<x.y.z>`. One branch at a time: finish it, merge
  it, then start the next one from the updated `dev`.
- Commit each logical change separately as a
  [Conventional Commit](.github/instructions/commit-message.instructions.md);
  code and its tests together, README/docs in their own `docs(...)` commit.
- `npm test` and `npm run lint` pass on the branch tip, then
  `git merge --no-ff` into `dev` and delete the branch. A release branch is
  merged into `dev`, then `dev` is merged `--no-ff` into `main`.
- Push or tag only when asked. Details:
  [git-workflow.instructions.md](.github/instructions/git-workflow.instructions.md).

## Detailed rules

`.github/instructions/` holds the per-area rules (project structure, TypeScript,
tests, webview UI, changelog, commit messages, git workflow); `.github/skills/`
holds the deep dives on the formatter and on the Data Viewer webview. They load
automatically when relevant — read them rather than guessing.
