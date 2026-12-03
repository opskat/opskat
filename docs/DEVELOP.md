# DEVELOP.md — OpsKat Development Guide

OpsKat's development handbook: common commands, code conventions, logging rules for key flows, and which files are generated. The architecture & subsystem map lives in [ARCHITECTURE.md](ARCHITECTURE.md).

> **Before any development, read this document in full.** It's the lookup reference for *how to work in this repo*. The cross-cutting **principles** — SOLID / high cohesion, low coupling, Fix policy — TDD, Reuse first, defensive code / error handling — are not here; they live in [AGENTS.md](../AGENTS.md), and apply alongside this guide.

## Common Commands

```bash
# Install / dev / run
make install                             # Install frontend deps (pnpm)
make dev                                 # Wails hot-reload
make run                                 # Run embedded production build
make clean                               # Remove build artifacts / caches

# Build
make build / make build-embed            # Production (embed = bundled opsctl)
make install-app                         # Build + install macOS app to ~/Applications
make build-cli                           # Standalone opsctl
make install-cli                         # Install opsctl to GOPATH/bin

# Test
make test                                # Go tests (internal/, cmd/opsctl, pkg/; CI runs the broader `go test ./...`)
go test ./internal/ai/...                # Package scope
go test ./internal/ai/ -run TestName     # Single Go test
make test-cover                          # Coverage HTML
cd frontend && pnpm test                 # Frontend (vitest)
cd frontend && pnpm test:watch
make test-e2e                            # GUI e2e: Playwright drives the real Wails app

# Lint
make lint / make lint-fix                # golangci-lint
cd frontend && pnpm lint / pnpm lint:fix

# Extensions / plugin
opsctl ext dev <dir>                     # Install a local extension build into the running app
                                         # (app asks to confirm; re-run after each build = reload)
opsctl ext search [keyword]              # List the official store with each extension's status
opsctl ext install <name>                # Install / update from the store through the running app
opsctl ext update <name> | --all         # (the app's install confirm asks for each one)
make install-skill                       # Register opsctl plugin marketplace
```

> **Feature verification & debugging**: the verification order and ad-hoc workflow (cheap signals → `opsctl` → `make dev-sandbox` + `e2e/drive.mjs`; evidence) is [docs/VERIFICATION.md](VERIFICATION.md). Mechanics: reading logs (`logs/opskat.log`) / database (`opskat.db`, e.g. `audit_logs`) / headless `opsctl` — [docs/references/testing-debugging-guide.md](references/testing-debugging-guide.md) (written for agents like Claude/Codex, in English); driving the **real GUI end-to-end** (Playwright × Wails) — [docs/references/e2e-harness-guide.md](references/e2e-harness-guide.md).

For desktop/CLI transport diagnosis, see [Windows local IPC](references/windows-local-ipc.md), including a standalone AF_UNIX probe and cross-platform regression checks.

## Architecture

The architecture & subsystem map — process topology, backend layering, the request lifecycle, each subsystem, the data model, and the AI / extension / opsctl flows — lives in its own doc: **[ARCHITECTURE.md](ARCHITECTURE.md)**. Read it before working across subsystem boundaries.

## Conventions

### Commit message — gitmoji

**The first character of the subject must be the emoji glyph itself** (e.g. `✨`), not the gitmoji text code (`:sparkles:`), and not a plain-text prefix like `feat:` / `fix:`. Default format: `<emoji> <short description>`, e.g. `📄 调整 sessionid 碰撞风险说明` (commit messages themselves are commonly written in Chinese in this repo — the emoji-first rule is language-agnostic).

Common emoji (each also maps to a changelog category at release time):

| Emoji | Use |
|---|---|
| 💥 | Major new feature / brand-new module / cross-subsystem refactor (a user-facing headline; usually 1–3 per release, called out in the release summary) |
| ✨ | General new feature |
| 🐛 | Bug fix |
| 🚑 | Urgent production hotfix |
| ⚡️ | Performance |
| ♻️ | Refactor / compatibility change |
| 🎨 | UI improvement |
| 💄 | Styling / visual detail |
| 🔒 | Security |
| 🔧 | Config |
| ✅ | Tests |
| 📄 | Docs |
| 🚀 | Release |

**Only add an issue number for a single commit that intentionally links an issue**: append the issue as `#<number>` at the end of the subject line (first line). Most commits should have no `#xxx` suffix. When working on a PR, reviewing a PR, or making review-comment follow-ups, do not add the PR number or review-comment number to each commit. Use the issue number only when the commit itself should be associated with that issue. On a separate line in the body, write `closes #<number>` (or `fixes` / `resolves`) only when the commit should trigger GitHub's auto-close. E.g. subject `🐛 Fix xxx #126`, body ends with `closes #126`.

### Others

- **CI:** runs Go lint/tests, the GUI e2e suite (`make test-e2e` under `xvfb` on Linux — see [e2e-harness-guide.md](references/e2e-harness-guide.md)), and frontend lint/tests on PRs and pushes to `main` / `develop/*`.
- **Go:** mocks in `mock_*/` (`go.uber.org/mock`, regen `go generate ./...`); tests use goconvey + testify. Service tests mock transaction boundaries — when code uses `dbutil.WithTransaction`, prefer `dbutil.WithTransactionRunner` over opening in-memory SQLite.
- **Go tests that load a real extension:** build the manager with `extensiontest.NewManager`, not `extension.NewManager` directly. A manager caches compiled modules under `<extensions dir>/.cache`, and every test's extensions dir is a fresh `t.TempDir()` — so without this, each test compiles the fixture again, and the fixtures are 7–14 MB of WASM (seconds each, which is what made these packages take minutes). `extensiontest.NewManager` starts from the cache earlier tests compiled and leaves its own for the next one; `extensiontest` also caches each fixture's `go build`. `pkg/extension`'s own tests use `newTestManager` / `testWasmCache()` from `wasmcache_test.go` the same way.
- **Frontend:** Prettier 120 col, 2-space.
- **Design system / UI:** color tokens (light/dark oklch), theming, the `@opskat/ui` component palette, the desktop pane shell, motion / state patterns, accessibility, and a new-surface recipe live in [DESIGN.md](DESIGN.md). Read it — and reuse its tokens/components — before building a new tab, pane, dialog, or block.
- **Versioning:** version info is embedded with ldflags.
- **Windows child processes:** commands launched from the GUI must not flash a console window. For `exec.Command` paths, call `internal/pkg/executil.HideWindow` for fully hidden children, or `HideConsoleWindow` when only console-subsystem helpers should be suppressed while GUI programs remain visible. The Windows local terminal path is different: `internal/service/localterm_svc/pty_windows.go` starts shells through `internal/pkg/winconpty`, whose process creation flags must not use `CREATE_NO_WINDOW`: ConPTY needs only `EXTENDED_STARTUPINFO_PRESENT` (plus `CREATE_UNICODE_ENVIRONMENT` when an env block is supplied), and `CREATE_NO_WINDOW` can leave the child process started but detach its output from the pseudo-console pipes. If the flash regresses, fix the ConPTY process creation path first instead of adding frontend or call-site fallbacks.

## Logging for key flows

Diagnosing production issues relies on logs. Log every cross-boundary / cross-process / long-lived operation — don't write only on error.

- **One entry point (cago logger):** `github.com/cago-frame/cago/pkg/logger`. **Prefer `logger.Ctx(ctx)`** — the cago source comments explicitly say `Default()` "should be avoided where possible, as it loses context information". Use `logger.Default()` only when there genuinely is no ctx (`main` / `init` / a standalone goroutine). To attach shared fields for everything downstream, use `logger.WithContextField(ctx, zap.String("k", v))`; downstream `logger.Ctx(ctx)` inherits them automatically. ⚠️ Most legacy code is still `Default()` with few `Ctx` calls (historical inertia; the exact count keeps changing — don't hardcode it); write new code per the rule above.
- **Field types:** pick a strongly-typed field matching the value's natural type: `error` → `zap.Error`, string → `zap.String`, integer → `zap.Int`/`Int64`, bool → `zap.Bool`, duration → `zap.Duration`, anything with `String()` → `zap.Stringer`. **No `zap.Any`** (the only reasonable exception is the value from `recover()` — its type is genuinely unknown), and **don't `fmt.Sprintf(...)` into a `zap.String`** — choose the right-typed field instead of squeezing a typed value into a string. Don't use `log.Printf` as a logger in business code; exceptions: the `fmt.Println` in `cmd/opsctl/command/*` is CLI stdout for the user (not a log), and the `log.Printf` in `main.go` before the logger is initialized is also kept. *Enforced since 2026-07-18 by `internal/archtest` (runs in `go test ./...`): importing stdlib `log` is banned outside `main.go` (`log/slog` adapters for third-party libs stay allowed), and `zap.Any` is allowed only with key `"panic"` (the `recover()` exception).*
- **Key flows that must be logged:** IPC entry (`internal/app/**`), AI tool dispatch (`internal/ai/`), extension WASM calls (`pkg/extension/`, `internal/app/extension/`), approval / authorization (`internal/approval/`, `internal/app/opsctl/`), SSH and protocol connection-pool/session open/close (`internal/sshpool/`, `internal/connpool/`, including RDP and VNC), credential & key operations, migration runs, scheduled tasks, external command execution. Log all **three states (start / end / fail)** of an operation, and attach a correlatable ID (`assetID` / `sessionID` / `grantID` / `toolName` / `extension`, as applicable).
- **Logs don't replace error returns.** After `logger.Ctx(ctx).Error(..., zap.Error(err))` you must still `return err` — see [AGENTS.md → Defensive Code / Error Handling](../AGENTS.md#defensive-code--error-handling-no-meaningless-fallbacks). At `recover()` boundaries capture the stack with `zap.Stack("stack")`, e.g. `logger.Ctx(ctx).Error("xxx panic recovered", zap.String("sessionID", id), zap.Stack("stack"))`; in a standalone goroutine with no ctx, fall back to `logger.Default()`.
- **Level convention:** Error = a failure the user/caller needs to know about; Warn = self-healed or degraded; Info = key state changes (connection established, task scheduled, extension loaded); Debug = high-frequency detail (terminal keystrokes, SFTP frames, heartbeats), off by default.
- **Never log sensitive fields:** mask passwords / tokens / credential plaintext / SSH private keys / SQL parameter values before writing.

## ⚠️ Generated / auto-managed files

| Path | Producer | Regenerate |
|------|----------|------------|
| `frontend/wailsjs/go/<domain>/*.{d.ts,js}`, `models.ts` | Wails (from the per-domain `internal/app/<domain>` binders + Go structs) | `make dev` / `wails build` |
| `frontend/wailsjs/runtime/*` | Wails runtime shim | ships with Wails CLI |
| `internal/**/mock_*/` | `mockgen` | `go generate ./...` |
| `internal/embedded/opsctl_bin` | `make build-cli-embed` | `make build-embed` |

Lockfiles (`go.sum`, `frontend/pnpm-lock.yaml`) — never hand-edit; use `go mod tidy` / `pnpm add|remove|install`.

Build artifacts and caches are gitignored and safe to remove with `make clean`: `build/bin/`, `frontend/dist/`, coverage files, `tsconfig.tsbuildinfo`, `package.json.md5`, and the top-level `opskat` / `opsctl` binaries.
