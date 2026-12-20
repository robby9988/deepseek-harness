---
description: "The model-facing persistent pwsh tool for users and maintainers choosing, configuring, or debugging owner-scoped PowerShell state that survives across calls."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-pwsh-persistent

English | [中文](README.zh.md)

## Summary

`dsh-tool-pwsh-persistent` gives each agent a `pwsh` tool that preserves its current directory, environment variables, functions, and background jobs across calls. Commands for one agent run sequentially, while different agents keep separate shell state. Choose it for multi-step PowerShell work; use `dsh-tool-pwsh` when every command should start clean, and use a terminal tool when commands require interactive stdin. Configure a pwsh-capable backend and per-command timeout; timeout or explicit `exit` discards the shell, so the next call starts fresh.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

A new shell starts in the Session's current working directory. Once created, its directory and environment remain independent of later Session directory changes.

Load this plugin in any composition where the agent should keep PowerShell state between commands — the persistent counterpart of `dsh-tool-pwsh` for work that needs cross-call state. It registers the `pwsh` tool and requires the `ctx.tools` and `ctx.terminals` services plus an owning agent session at execution time.

### When to choose it

Choose the persistent tool when work depends on cross-call PowerShell state, and choose `dsh-tool-pwsh` when every command should start from a known, clean environment. Commands that need interactive stdin are unsupported here — a foreground child that reads input blocks until the command timeout, which resets the shell — so interactive work belongs to the terminal tools.

<a id="minimal-configuration"></a>
### Minimal configuration

The default `shell` backend starts a PowerShell shell through a `dsh-terminal-bash` instance configured with `shellDialect: pwsh`; deployments may register another pwsh-dialect PTY backend and select it by name.

```yaml
- name: '@deepseek-ai/dsh-terminal'
- name: '@deepseek-ai/dsh-terminal-bash'
  config:
    shellDialect: pwsh
- name: '@deepseek-ai/dsh-tool-pwsh-persistent'
```

| Field | Default | Meaning |
|---|---|---|
| `backendType` | `shell` | Registered PTY backend used for each agent's shell |
| `timeoutMs` | `300,000` | Wall-clock limit for one command; timeout closes the shell |
| `maxOutputChars` | `16,000` | Maximum retained command-output characters; fixed diagnostics are added afterward |
| `eventDrivenReadiness` | `false` | Bind backend `stdin_read` to a private command marker and request event-driven prompt checks |
| `description` | `Run commands in a persistent PowerShell shell. State, including the current directory and exported environment variables, persists across calls for this agent.` | Model-facing environment contract; deployments may describe their environment |
| `pipeFallback` | `false` | Run once through a composed PowerShell shell provider only when the PTY implementation was unavailable before allocation |
| `enableSudo` | `false` | On Windows, advertise `pwsh_sudo` while approval, subprocess and sandbox-policy services are available |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-tool-pwsh-persistent) is the exhaustive source for every accepted field and its JSDoc.

With `eventDrivenReadiness: true`, the shell backend can settle `stdin_read` once it observes the current command's private marker and the subsequent complete prompt. Backends that ignore the hint keep their ordinary readiness behavior. Both settings require the tool's own command completion status, shell exit, cancellation, or deadline.

### Explicit fallback and Windows sudo

With `pipeFallback: true`, compose a PowerShell `ctx.shell` provider (`dsh-pwsh-sandbox` for confined policies, or `dsh-pwsh-local` for a full-access session). Only `SUBPROCESS_PTY_UNAVAILABLE` during allocation, including the local provider's pre-ConPTY Windows version check, can trigger the fallback. Startup failures, transport errors, timeouts, missing backends, and failed cleanup never replay a command. The result labels the noninteractive execution and preserves stderr and exit status. Each fallback starts from the Session directory; variables, functions, `mcp:` and `desktop:` drives do not persist. The provider's current sandbox policy and the original call deadline still apply.

`enableSudo: true` adds a separate `pwsh_sudo(command, justification)` tool. The calling session must already select `danger-full-access`; every command then requires `allowed-once` from the existing approval service, with its normal audit events. A service unload, caller cancellation, or policy change invalidates a pending grant. The tool probes the native sudo executable and both Registry64 `Enabled` values in a fresh private process, accepts only normal/inline mode permitted by policy, and invokes its absolute path with `--inline`. It never enables sudo or changes machine policy. The elevated PowerShell process receives the reviewed command as one encoded argument and starts with fresh language state; stdout remains in the agent's terminal. Sudo does not use the pipe fallback.

[Microsoft documents sudo for Windows 11 24H2 and later](https://learn.microsoft.com/en-us/windows/advanced-settings/sudo/); [the native implementation](https://github.com/microsoft/sudo/blob/main/sudo/src/main.rs) defines `--inline` and the registry value names. UAC confirmation remains a separate Windows requirement. An elevated process created by the UAC broker is outside the unelevated Job's complete-lifetime guarantee: interrupted elevated actions require inspection before retry. This dedicated tool gates its own calls; it does not parse or restrict arbitrary commands already authorized in a full-access shell.

### What the agent can rely on

Commands share one shell per agent, so cwd, `$env:` variables, functions, and background jobs persist across calls. Results exclude the private completion markers and the echoed input line. A call waits for its complete end-marker status, process exit, cancellation or deadline; a backend `stdin_read` settlement never completes the tool, even after the start marker. A non-zero wrapped command appends `[exit code: N]` — the exact native exit code when the command ran a native program, `1` for a terminating PowerShell error. A shell that exits before reporting that status instead appends `[shell exited: code N]`, `[shell killed by signal: SIG]`, or `[shell exited]` (Windows forced termination reports exit 1 without a signal), then resets and tells the agent the next call starts fresh. Long output keeps the earliest retained prefix plus a clipping notice; if the terminal has already dropped that prefix, the result says so explicitly.

### What can go wrong

A call without an owning agent session fails with `pwsh requires an owning agent session` (`ToolContextUnavailableError`, `TOOL_CONTEXT_UNAVAILABLE`), a blank command fails with `ToolArgsError` (`INVALID_ARGS`), and a composition without a pwsh-dialect PTY backend activates the tool but fails its first call with `no PTY backend registered for "shell"`. A model redefinition of the `prompt` function removes the readiness marker, and the shell then settles on the silence tier instead of the marker fast path. Raw ESC characters inside a command are consumed by PSReadLine before execution and are unsupported. A timeout closes the uncertain shell and reports bounded partial output and the reset. Cancellation resets the shell and discards command output. After cleanup settles, ToolRuntime publishes `Error: tool call aborted` with code `ABORTED`; cancellation reasons are not rendered as command output. A queued cancelled call sends no command.

-----

### Command extensions

The scoped `pwsh-persistent/command` waterfall gives an extension the exact Agent, session, ToolRunContext, deadline, an `initialize()` capability valid only before the first model command, and `synchronize()` for trusted extension state before each current command delegates. Both callbacks expire on delegation or when the awaited command event returns; retained callbacks cannot affect a later command. An extension delegates once and revokes and drains its own authority before returning. The captured reset callback closes only that exact session, so a stale callback cannot reset its replacement. `pwsh-persistent/session-close` cleanup is awaited with terminal teardown. The [MCP PowerShell adapter](../../mcp/mcp-pwsh/README.md) uses these hooks without changing the shell's sandbox.

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design decisions behind the tool and points at the code that realizes them; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

- **A deliberate twin of `dsh-tool-bash-persistent`.** The session registry, polling loop, and reset contract mirror the persistent bash tool by design ([pwsh persistent PTY Agent Note](../../../.agents/notes/archived/architecture/2026-08-11-pwsh-persistent-pty.md)).
- **Backend-owned prompt readiness.** The shell's `prompt` function belongs to the backend: it prints a BEL-terminated OSC marker plus the controlled printable prompt. The backend accepts recognized prompt text through its fast path and otherwise uses its own readiness checks or silence tier. The tool neither installs nor matches a prompt of its own.
- **Readiness after scrolling and restart.** The [Loader composition test](tests/loader-composition.spec.ts) checks the complete send-settlement sequence, including a command on the same shell after large output and the first command after `exit`. Its failure timeline distinguishes the bundled OpenConsole used on Windows from the unused system conhost.
- **PSReadLine echo is not execution evidence.** The source builds private markers from separate literals. Kernel input waits trigger further reads until the complete end-marker status arrives; partial results exclude source echo before the start marker.
- **Reset, never repair.** Any uncertain state — an explicit `exit`, a timeout, a send failure, an abort — closes the shell and starts the next call fresh.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: shell registry, command wrapping, scrollback polling, extraction and rendering |
| [`src/pipe-fallback.ts`](src/pipe-fallback.ts) | Pre-allocation-only noninteractive fallback preserving the current policy |
| [`src/windows-sudo.ts`](src/windows-sudo.ts) | Read-only native capability probe, per-call approval, and encoded inline command |

### Command flow

A first command spawns the shell through `ctx.terminals.spawn`, whose pwsh startup installs the controlled `prompt` function and returns only once the shell reached readiness. Each command is wrapped into one physical line — `Write-Output` of the start marker, the body escaped with backtick escapes into a double-quoted string, and `Write-Output` of the end marker plus the exit status — so PSReadLine's echo of a wrapped line cannot fabricate completion. The parser accepts ASCII-space padding after the status digits but still requires LF or CRLF. Spaces in command output remain unchanged. The source builds each marker from separate string literals, so even a partial PSReadLine redraw cannot contain the emitted marker. The tool polls scrollback in 1,000-line pages for the complete end-marker status line. Kernel stdin waits are not command completion, even after START; further empty reads share the original deadline and never resubmit the command. A 25 ms yield bounds polling frequency, and completion arriving between reads is consumed before another terminal send begins. Output before an observed start marker is excluded from partial results. A timeout aborts the deadline, captures the partial output, and resets the shell.

When `eventDrivenReadiness` is enabled, the wrapper prints a third unique READY line after the end-marker status and passes it as `TerminalSendRequest.promptAfter`. The wrapper constructs that literal from separate strings so its echoed source does not contain a matching READY line. The backend still owns prompt recognition, input ownership, and protocol draining; the READY line alone cannot settle the send. Completed results exclude READY through the existing end-marker extraction. Timeout and shell-exit output use the same extraction when a complete status line is already retained; otherwise the existing partial-output rules apply. The [readiness decision](../../../.agents/notes/implemented/architecture/2026-12-06-terminal-prompt-after-readiness.md) records the ordering requirements and verification limits.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the terminal family to the seam, the backends, and the design notes behind the persistent-shell design.

- [terminal package map](../../terminal/README.md) — the persistent PTY capability family.
- [terminal seam](../../terminal/terminal/README.md) — the `ctx.terminals` service behind the tool.
- [terminal-bash backend](../../terminal/terminal-bash/README.md) — the default backend, configured with `shellDialect: pwsh`.
- [pwsh persistent PTY Agent Note](../../../.agents/notes/archived/architecture/2026-08-11-pwsh-persistent-pty.md) — the pwsh-side session design and its rationale.
- [Persistent PTY sessions Agent Note](../../../.agents/notes/implemented/feature/2026-07-16-persistent-pty-sessions.md) — the owner-scoped session design and its rationale.
- [Generated tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-pwsh-persistent) — the exact `pwsh` argument schema.
- [Generated configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-tool-pwsh-persistent) — every accepted config field and its source declaration.

-----

<a id="model-experience"></a>
## Model Experience

### Tool schema

#### What the model sees

The generated [`pwsh` schema](../../../docs/tool-catalog.md#deepseek-aidsh-tool-pwsh-persistent), including the configured `description`. The plugin contributes no standalone system-prompt section; the deployment owns persona and environment guidance.

#### Token effect

Fixed schema cost while `pwsh` is visible.

#### KV Cache effect

Prefix-stable while the configured description and schema remain unchanged.

### Tool results

#### What the model sees

Commands share one shell per Agent, so cwd, `$env:` variables, functions, and background jobs persist across calls. Results exclude private completion markers and the echoed input line (PSReadLine renders submitted input back into the stream; the marker-anchored extraction and the wrapper-source strip remove it). A call waits for its complete end-marker status, process exit, cancellation or deadline; a backend `stdin_read` settlement never completes the tool, even after the start marker. A nonzero wrapped command appends `[exit code: N]` — the exact native exit code when the command ran a native program, `1` for a terminating PowerShell error. A shell that exits before reporting that status instead appends `[shell exited: code N]`, `[shell killed by signal: SIG]`, or `[shell exited]` when the backend supplies neither (Windows forced termination reports exit 1 without a signal), then resets and tells the model that the next call starts fresh. Long output keeps the earliest retained prefix plus a clipping notice; if the terminal has already dropped that prefix, the result says so explicitly. Timeout returns bounded partial output, closes the uncertain shell, and reports the reset.

#### Token effect

Data-dependent. `maxOutputChars` bounds retained command output; fixed clipping, lost-prefix, status, timeout, and reset diagnostics can extend the result.

#### KV Cache effect

Append-only tool results follow the reusable request prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when the tool is a poor fit or needs special care. They are current package constraints, not a task backlog.

- **The tool requires an owning Agent and a real terminal backend with a pwsh dialect** — Windows ConPTY or a POSIX pwsh.
- **Event-driven readiness depends on the terminal backend.** It requires a complete controlled prompt after the command marker.
- **Input echo is unavoidable** — PowerShell's PSReadLine renders submitted input back into the terminal stream, and there is no `stty -echo` equivalent. Complete results use emitted markers; partial results require an observed start marker and exclude earlier source echo.
- **Raw ESC characters inside model commands are unsupported** — PSReadLine consumes them before execution. The wrapper escapes the control bytes it needs (`[char]27`-built OSC markers, backtick escapes for the body).
- **A model redefinition of the `prompt` function removes the readiness marker** — the shell then settles on the silence tier instead of the marker fast path.
- **There is no interactive stdin during a command** — a child waiting for input holds the call until `timeoutMs`. The tool then closes the uncertain shell before the next command can start; use the terminal tools for interactive work.
- **SIGTSTP/SIGHUP are unavailable on Windows** (backend-rejected); SIGINT is delivered as a console-wide Ctrl-C input write, which at a prompt cancels the pending line instead of signalling a process.
- **Under the Windows ACL sandbox's read-only mode, pwsh starts in ConstrainedLanguage**, which may deny the bootstrap's `[Console]::` encoding pin and prompt marker. Backend reads can still settle through the printable prompt and silence tier; the tool still requires its own completion status. Non-ASCII output may follow the host code page.
- **The BEL-terminated OSC marker remains a readiness signal only** — a BEL event channel to the model stays deferred, aligned with the current implementation.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
