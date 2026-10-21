# Alpha.19 implementation record — persistent Pi sessions, CLI model field

## Scope

Two backend changes requested after alpha.18 diagnosis of Pi latency:

1. **每请求冷启新进程（`--no-session`）** — each request re-paid agent/tool/MCP
   initialization. Goal: persistent per-session Pi process like regular Pi use.
2. **CLI 使用 AI 端点已配置的模型，或者提供 model 配置选项/field** — custom CLI
   gains a `model` field with endpoint-model fallback.

## Persistent Pi sessions (`src-tauri/src/pi.rs`)

`PiManager` gains `procs: Arc<Mutex<HashMap<String, SessionProc>>>` keyed by
Select2AI session id. `SessionProc` owns the child, its stdin/stdout/stderr
state, the Windows Job handle, a bounded shared stderr buffer with a dedicated
drain task, and `last_used` for LRU eviction (`MAX_SESSION_PROCS = 6`).

`Request` now also carries the `procs` Arc so `answer()` keeps its signature.

`answer()` flow:

1. Validate `history.last().role == "user"` (same contract as cli.rs).
2. Check out the session's proc from the pool (the per-session reservation
   already serializes turns, so the map lock is never held across awaits).
3. `child.try_wait()` — a dead/zombie proc is dropped (Job close kills the
   whole tree) and respawned.
4. **Fresh spawn**: message = `Conversation transcript (JSON…)` replay, 512 KiB
   cap as before. **Reused process**: message = only the last user message.
   Both use `{"type":"prompt"}` — the record the interactive Pi UI sends per
   user turn; the agent appends it to its native in-memory session
   (`--no-session` only disables session-file persistence). `follow_up`
   exists in the protocol but is for queued input while streaming — irrelevant
   under serialized sends.
5. On success the proc returns to the pool; LRU eviction beyond the cap drops
   the oldest (Job close + `kill_on_drop` kill its tree).
6. On any error/timeout/cancel the proc is killed with the previous graceful
   sequence (abort write → 500 ms wait → kill → Job close → stderr snapshot),
   so the next send respawns and replays the transcript. Native state can
   never diverge from the SQLite authority.

Process-lifetime side effects:

- `delete_session` calls `state.pi.kill_session(&id)` (`main.rs`).
- Research mode work dir is now `pi-work/research-<session>` (sanitized id)
  instead of a fresh `research-<nanos>` per request: artifacts persist across
  follow-ups and respawns.
- stderr drains continuously into a 16 KiB shared buffer for the whole proc
  lifetime; on failure it is appended to the error (with the existing
  sensitivity warning).

Regeneration still creates a new session id → fresh process + transcript.
Restoring a session after app restart respawns + replays — seamless.

## CLI model field (`src-tauri/src/cli.rs`, `ai.rs`, `settings.html`)

- `CliConfig.model: String` (serde default `""`) — backward compatible.
- `cli::answer` gains `provider_model: Option<&str>`; `main.rs` passes the
  resolved default provider's `model` (post `model_override`).
- Resolution: `cli.model.trim()` wins → else provider model → else empty.
- Non-empty resolved model → `SELECT2AI_MODEL` env var; every `args` element
  gets `{{model}}` substitution (empty when unresolved).
- Settings UI: new 模型 field in the shared backend editor (actions and
  Profiles), defaults updated (`model:''`), help text documents
  `SELECT2AI_MODEL`/`{{model}}`.

## Test changes

- `scripts/fixtures/pi-rpc.js`: tracks accumulated `messages` in-process —
  transcript prompt replaces them, raw-message prompt pushes a user turn,
  successful settle appends an assistant turn. Logs `followup` flag and pid.
  This makes fixture history counts identical to transcript-replay counts.
- `scripts/fixtures/cli-stdio.js`: `echo` mode also returns
  `model: SELECT2AI_MODEL ?? null`.
- `pi.rs` test: `pi-research-second` expects 历史消息数：3; research workspace
  count 3 → 1 (per-session dir); new assertions — transcript records have
  `followup:false`, follow-up records share the spawn's pid.
- `cli.rs` test: explicit `model` beats endpoint model, empty inherits it,
  neither leaves `{{model}}` empty and env unset.
- `test-ui.cjs`: `cliConfig` gains `model:'fixture-model'` (field-fill loop
  exercises `data-field=cli-model`, deepEqual stays consistent); new block
  parses `pi-agent/fixture.jsonl` asserting ≥3 `followup:true` records whose
  pids match spawned processes.
- Existing 历史消息数 assertions (1, 3, 5) are unchanged — fixture-side
  accumulation mirrors the replayed transcript exactly.

## Verification

- `cargo test`: **15 passed / 0 failed / 3 ignored** (reworked pi contract +
  cli model contract included).
- `cargo build --release`: clean.
- `scripts/test-ui.cjs` real Windows/WebView2 run: see below.

## Notes / non-goals

- Pi process residency is per app lifetime only; no native session files are
  written (`--no-session` kept). App restart always replays transcript.
- A failed turn that Pi internally recorded is dropped from Pi's memory only
  by killing the process — which we do, keeping both histories consistent.
- `follow_up`/`steer` RPC commands are not needed under serialized sends;
  `prompt` already appends a user turn.
- OpenCode keeps its own native-session mechanism (fork + reconciliation);
  the custom CLI stdio contract is inherently one-shot (stdin EOF ends it).
