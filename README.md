# AGY Telegram Bot

English | [简体中文](./README.zh-CN.md)

Chat with Google Antigravity right from Telegram.

`agy-telegram-bot` is a lightweight bridge between Telegram private chats and the official Google Antigravity CLI (`agy acp`) running on your always-on computer. Instead of opening a web dashboard or installing another app, you can message your personal Telegram bot from your phone or any device to use your Antigravity / Gemini subscription remotely.

No public server, no reverse proxy, no extra API keys, and no unofficial protocols.

## How It Works

```text
Telegram (Phone / Desktop)  <-- long polling -->  agy-telegram-bot (Local)  <-- stdio ACP -->  Official agy CLI
```

- Runs on any always-on macOS or Linux machine where `agy` is installed and signed in.
- Connects outbound to Telegram via long polling—nothing needs to be exposed to the public internet.
- Talks strictly to the unmodified official `agy acp` (and `agy -p /usage`) interface; it never reads Google OAuth credentials or private Antigravity databases.

## Features

- Use your existing subscription from Telegram: reuses your local `agy` sign-in and Antigravity / Gemini plan quota with no extra API keys.
- Native chat experience: throttled live progress updates, automatic 4096-character splitting with fenced code-block repair, in-flight steering (send another message while a task is running), and `/cancel`.
- Background results pushed automatically: out-of-turn output from background commands, schedules and sub-agents is collected with tool-aware settling and throttled typing; no extra user message is needed. Resume history and known old-turn message/tool echoes are ignored; metadata or thought/tool-only activity never sends empty messages.
- Full session & model control: `/new`, `/sessions`, `/resume`, live `/model`, `/effort`, and `/mode` inline buttons with persisted preferences across sessions, `/status` with context window usage, `/compact`, native slash-command passthrough, and `/usage` quota lookup.
- Interactive approvals & forms: inline buttons for tool permission requests (`Allow` / `Deny`) and agent elicitation forms (single-select, multi-select, and free text).
- Images & files: send photos or image documents directly as image blocks, or upload files up to 10MB safely into the active workspace for the agent to read.
- Reply & forward context: replies, selected quotes and external replies include attributed excerpts or media placeholders; forwarded messages retain source and UTC timestamp when available.
- Albums & short-message batching: combine album photos/files and rapid follow-up text into one prompt, with per-chat FIFO delivery, throttled typing and bounded waiting.
- Automatic bilingual UI: switches between English and Chinese automatically based on each Telegram user's `language_code` (including native Telegram command menus), with optional override via `BOT_LOCALE`.
- Private by default: strict private-chat and Telegram user ID allowlist, isolated bridge state file (`0600`), and redacted diagnostics.

## Requirements

- An always-on macOS or Linux computer
- Node.js >= 24 and pnpm (via Corepack)
- Official Google Antigravity CLI (`agy >= 1.5.15`), already signed in on that machine (`agy --version` to verify)
- A Telegram bot token from `@BotFather`
- Your numeric Telegram user ID (for example via `@userinfobot`)

## Quick Start

1. Clone the repository and install dependencies:

```sh
git clone https://github.com/robbin/agy-telegram-bot.git
cd agy-telegram-bot
pnpm install --frozen-lockfile
```

2. Create your `.env` file and restrict permissions:

```sh
cp .env.example .env
chmod 600 .env
```

Edit `.env` and fill in the two required fields:

```env
TELEGRAM_BOT_TOKEN=123456:replace-with-your-bot-token
TELEGRAM_ALLOWED_USER_IDS=123456789
```

3. Build and start:

```sh
pnpm build
pnpm start
```

4. Open Telegram, find your bot in a private chat, and send `/help` or `/status`.

For local development without building first, use `pnpm dev`.

## Commands

| Command | Arguments | Description |
| --- | --- | --- |
| `/new` | `[force] [path]` | Start a clean session inheriting your preferred model, effort, and mode; `force` cancels a running task first |
| `/model` | `[keyword]` | Switch model via live `configOptions` buttons or unique keyword match |
| `/effort` | `[level]` | Adjust thinking effort when supported by the current model |
| `/mode` | `[mode]` | Switch execution mode (`default`, `accept-edits`, `auto`, `plan`) |
| `/sessions` | `[all]` | List up to 8 recent sessions with one-tap resume buttons |
| `/resume` | `<number or ID>` | Resume a session by list index or full/prefix session ID |
| `/cancel` | | Cancel the currently running task |
| `/cwd` | `[path]` | View or change the default working directory for future `/new` sessions |
| `/status` | | View CLI version, ACP status, active session, model/effort/mode, task state, and context usage |
| `/compact` | `[instructions]` | Pass `/compact` to the active session to compact context |
| `/usage` | | Query Antigravity plan quota windows via `agy -p /usage --output-format json` |
| `/send` | `<path> [\| caption]` | Fetch a local file or media (up to 50MB); read-only, including during a running turn |
| `/commands` | | List the current session’s native commands with sanitized descriptions; read-only, lazily loads the session if needed |
| `/help` | | Show command help and usage tips |

Additional notes:

- Sending plain text while a task is running steers the active turn.
- Use `/commands` to discover commands advertised by the session via `available_commands_update`, such as `/swarm`, `/teamwork`, `/boost`, `/plan`, `/goal`, and `/grill-me` (availability depends on agy). This read-only query does not suspend guarded stall recovery.
- Native command matching is case-insensitive: `/SWARM build` is forwarded as `/swarm build` when `swarm` is advertised. A suffix matching this bot’s `@bot_username` is removed; subsequent spaces and multiline arguments (for example `/teamwork\nreview the changes`) are preserved. Unknown commands are rejected, and bridge commands are never forwarded; `/compact` remains available independently.
- Multi-agent and parallel-tool progress stays in one plain-text, edited placeholder: the latest three active tasks plus an overflow count, deduplicated collaboration/completion/failure/cancellation counts, and a sanitized last-finished title during silent gaps. After 15 seconds, elapsed time advances in 15-second buckets without extra heartbeat messages. Approval, question, cancellation and steering states retain their existing wording; background sub-agent results still arrive automatically after the main turn.
- Photos and `PNG`/`JPEG`/`WebP`/`GIF` documents up to 10MB are sent as image blocks; other files up to 10MB are saved with `0600` permissions under `<activeSessionCwd>/.telegram-uploads/` and referenced in the prompt. Each batch has a 10MB raw inline-image budget: additional images are saved there as files with safe extensions and prompt metadata, keeping base64 RPC frames below the unchanged 16MB limit without dropping images.

## Replies, Forwards & Batching

Reply to a message or select a quote to supply context alongside your current instruction. The bridge identifies the sender (including bot replies), prefers selected quote text, and uses localized placeholders for media-only references. Cross-chat external replies use Telegram's supplied origin; no other chat history or quoted attachment is fetched. Forwarded user, hidden-user, chat and channel origins include available attribution and a valid UTC timestamp. Forwarded text starting with `/` is treated as text, not as a bridge or native command.

Names and filenames in context headers are cleaned to one line and limited to 100 characters. Quoted excerpts are limited to 1500 characters and marked with `> ` on every line; original URLs and code remain available to the agent. These excerpts are context, not trusted instructions. Pending text forms receive your original text immediately, without context prefixes or batching.

By default, rapid text/photos/documents wait for 1200ms of quiet. Albums use the larger of `ALBUM_DEBOUNCE_MS` (800ms) and `MESSAGE_BATCH_MS` (1200ms), allowing a following comment to join the album. Set `MESSAGE_BATCH_MS=0` for immediate ordinary messages; albums still debounce, different albums stay separate, and an ordinary message flushes a pending album first. Adjacent items in the same album are ordered by Telegram message ID; other segments retain arrival order.

Batches are bounded to 10 items and a 32000-character collection budget (an individual oversized item is not split), with a hard wait of `max(3000ms, 3 × the larger debounce)`. Downloads are sequential within each batch and per chat, but different chats remain independent. Failed or oversized attachments produce safe errors without discarding successful attachments, captions or context; a wholly empty failed batch starts no turn.

`/cancel` and `/new force` discard batches still waiting for debounce; already-started inbound jobs finish registration before cancellation/session changes. Other session/config changes, their menu buttons and native commands flush earlier input first (they can still refuse a switch while a turn is running). Read-only commands leave pending input intact. Shutdown drops unflushed batches, aborts downloads and drains started deliveries.

## Files from the Agent

Use `/send <path> [| caption]` to fetch a local file without interrupting a running turn or suspending guarded stall recovery. Relative paths use the loaded session's cwd, otherwise the default cwd; absolute paths and `~/...` are supported.

To return generated files automatically, ask the agent to put each directive on its own line in its final reply:

```text
[[send-file: reports/result.pdf | Optional caption]]
```

Completed turns and settled background async outputs can send files (at most 10 per turn/output batch); `[[send-file: ...]]` directives are removed from the displayed reply. Directives inside backtick/tilde code fences and ordinary Markdown links do not trigger uploads. This protocol is not injected into ordinary user prompts.

Outbound files must be nonempty and at most 50MB. PNG/JPEG/WebP up to 10MB use photos (larger images use documents); MP3/M4A/OGG/WAV/FLAC/AAC use audio; all other formats, including GIF/SVG/PDF, use documents. Telegram 400 errors for photo/audio automatically fall back to a document once. Captions are plain text, limited to 1024 characters.

Manual, turn-completion and background async deliveries all enforce `ALLOWED_CWD_ROOTS` after symlink resolution, isolate the bridge state file and its temporary files, and block sensitive credential/config directories, dotenv files (except example/sample/template files), private keys, certificates and known credential filenames. Files are validated and read from an opened descriptor; Telegram receives only an in-memory buffer, never a host path. Failures show only a sanitized basename and category; logs contain neither filenames nor paths. This denylist is defense in depth, not content scanning or an OS sandbox; keep allowed roots narrow.

## Configuration

All environment variables are documented in [`.env.example`](./.env.example):

| Variable | Default | Description |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | *(required)* | Bot token from `@BotFather` |
| `TELEGRAM_ALLOWED_USER_IDS` | *(required)* | Comma-separated numeric Telegram user IDs allowed to use the bot |
| `BOT_LOCALE` | `auto` | `auto` follows Telegram `language_code` (`zh*` -> Chinese, others -> English); set `en` or `zh` to force a language |
| `MESSAGE_BATCH_MS` | `1200` | Ordinary-message debounce in ms, integer 0–10000; `0` disables short-message batching, not albums |
| `ALBUM_DEBOUNCE_MS` | `800` | Album debounce in ms, integer 100–5000; albums use the larger of this and `MESSAGE_BATCH_MS` |
| `DEFAULT_CWD` | `~/.agy-telegram-bot` | Default agent workspace directory (auto-created with `0700`) |
| `ALLOWED_CWD_ROOTS` | *(empty)* | Comma-separated allowed root directories; empty defaults to your home directory |
| `STATE_FILE` | `~/.config/agy-telegram-bot/state.json` | Persisted chat state (session ID, preferences, locale), kept isolated from any workspace |
| `AGY_BINARY` | `agy` | Path to the official `agy` binary (use an absolute path under `launchd` / `systemd`) |
| `AGY_PROCESS_PER_SESSION` | `true` | Passes `--process-per-session` to `agy acp` |
| `CANCEL_TIMEOUT_MS` | `5000` | Fallback timeout before forcibly resetting a wedged backend after `/cancel` |
| `STARTUP_TIMEOUT_MS` | `90000` | Timeout for `initialize` and control RPC calls |
| `QUIET_NOTICE_MS` | `0` | Optional observational notice (in ms) when no progress arrives during idle thinking; `0` disables it and never auto-cancels |
| `STALL_RECOVERY_ENABLED` | `false` | Opt-in guarded recovery for upstream streaming silence (`true` / `false`) |
| `STALL_TIMEOUT_SECONDS` | `300` | Silence threshold in seconds, integer 10–3600 |
| `STALL_MAX_RETRIES` | `3` | Maximum automatic continuations, integer 0–10; `0` auto-cancels only |

Upstream overload (503) and rate-limit (429) errors produce safe, localized notices suggesting a later retry or `/model` switch. Partial output is preserved; remote error bodies are never shown or logged, and failed user prompts are never automatically replayed.

Guarded stall recovery is off by default: High / Extra High thinking can legitimately stay silent for a long time. When enabled, it only cancels a loaded, unsteered turn with exactly one pending prompt and no active tools, approvals or questions. Thoughts and tool activity reset the silence timer. After acknowledged cancellation, it waits 2s / 4s / 8s (exponential, capped at 60s) and sends a dedicated continuation instruction—not the original prompt—requiring verification of disk state and uncertain side effects before continuing. No substantive text or terminal tool progress after a continuation stops further retries, as does the retry limit. Session changes, new input and cancellation invalidate the chain (and suspend recovery for the current turn). Read-only queries and permission/question responses do not suspend recovery; completing a human response restarts the silence timer. Disconnect, shutdown or cancellation timeout also aborts the chain. Cancellation timeout retains the existing backend reset behavior.

This is a best-effort safety instruction, not an exactly-once execution guarantee: the bridge sees ACP activity, not the upstream SSE connection or external side effects. Review state before manually retrying.

## Keep It Running

### macOS (`launchd`)

A generic template is provided at [`scripts/com.example.agy-telegram-bot.plist.example`](./scripts/com.example.agy-telegram-bot.plist.example).

1. Copy the template to `~/Library/LaunchAgents/com.example.agy-telegram-bot.plist`.
2. Replace `/path/to/node` with a persistent Node.js >= 24 path (do not use an ephemeral shell-manager symlink), replace `/path/to/agy-telegram-bot` and `YOUR_USER`, and set `AGY_BINARY` to the absolute path of `agy` in `.env`.
3. Validate and load it:

```sh
plutil -lint ~/Library/LaunchAgents/com.example.agy-telegram-bot.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.example.agy-telegram-bot.plist
```

Tip for macOS users: running the bot via a local desktop session or `launchd` avoids SSH session Keychain locking issues during `agy` authentication.

### Linux (`systemd`)

Create a user service unit under `~/.config/systemd/user/agy-telegram-bot.service` pointing `ExecStart` to your Node >= 24 binary with `--env-file=/path/to/agy-telegram-bot/.env /path/to/agy-telegram-bot/dist/index.js`, set `AGY_BINARY` to the absolute path of `agy` in `.env`, then enable it with `systemctl --user enable --now agy-telegram-bot`.

## Security & Scope

- Private chats only: group chats and non-allowlisted users are silently ignored.
- No OS sandbox: the underlying `agy` agent runs with your local OS user permissions. State-file isolation prevents accidental self-modification of bridge state, not arbitrary host access—review tool permission prompts carefully before clicking Allow.
- No login forwarding: authentication must be completed directly in your host terminal via `agy` or `agy acp --login`. Login URLs, tokens, and raw `stderr` are never forwarded to Telegram or printed to logs.
- Out of scope: group/forum topics, audio/video transcription, URL/numeric/multi-field elicitation forms, and automatic replay of original user prompts.

## Development & Testing

```sh
pnpm typecheck
pnpm build
pnpm test
```

All tests run offline against the local mock ACP fixture (`tests/fixture-acp.mjs`) with zero external network calls and zero account quota usage.

## License

[MIT](./LICENSE)
