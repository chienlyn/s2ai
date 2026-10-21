# T0 — Hermes Bots Contract/Core seam: completion report

Date: 2026-10-21. Worker: T0 Integration/Core (devin/swe-2). Task: task_dcad3c558730.

## Delivered

1. **`src-tauri/src/session.rs`** — real three-table migration + public storage API.
   - `BOTS_SCHEMA` (verbatim design §2.1–2.2 SQL): `bots`, `bot_conversations`,
     `hermes_connection` (+ `idx_bots_archived`). Additive only; `sessions` /
     `messages` / `session_artifacts` unchanged (no bot columns ever).
   - `SessionStore::open()` now delegates to `SessionStore::migrate(&conn)` —
     idempotent, upgrades a pre-bots db in place; the three existing
     `ALTER TABLE … ADD COLUMN` migrations were folded into the same
     `table_columns()` helper (behavior identical).
   - Public API (all `Result<_, String>`, same ownership pattern):
     `remote_profile_name` (deterministic `s2ai-bot-<bot_id>`), `new_bot_id`,
     `new_owner_nonce`, `create_bot` (draft row + persisted desired spec),
     `get_bot`, `list_bots(include_archived)`, `update_bot_name`,
     `set_bot_archived` (pure local, reversible), `update_bot_provision`
     (durable state/spec/last_error/install_id for restart-resume),
     `update_bot_remote_cache` (describe/configure write-back);
     `create_bot_conversation`, `upsert_bot_conversation`,
     `get_bot_conversation`, `list_bot_conversations`,
     `set_bot_conversation_archived`, `set_bot_conversation_remote_key`,
     `delete_bot_conversation`; `get_connection`, `set_connection`,
     `set_connection_install_id` (single row; non-secret metadata only —
     endpoint, auth_mode, env_var_name, install_id).
   - The `pub use crate::hermes::{…}` re-export means exactly one definition
     site per struct (hermes.rs), no duplicates.

2. **`src-tauri/src/hermes.rs`** — single owner of every bot DTO/enum +
   frozen manager contract (doc-comment signature block only; no struct/impl,
   so no stubs can exist). All serde `camelCase` — `BotEvent`/`BotError` use
   `rename_all_fields="camelCase"` so struct-variant fields serialize as the
   UI expects (`requestId`/`convId`/`hermesRequestId`/`installId`, proven by a
   wire-shape regression test):
   `HermesConnectionConfig`, `ConnState` (kebab-case enum), `ConnectionStatus`
   (carries `config: Option<HermesConnectionConfig>` — persisted non-secret
   restore, no extra IPC), `BotToolPolicy`, `BotCreate`, `BotPatch`,
   `BotStoredRow`, `BotRow` (now carries stored `reuseLaunchCredentials` +
   `botModeEnabled` so the edit form shows current values), `BotConversation`,
   `BotConversationOpen`, `BotHistoryEntry`, `BotHistory`, `BotDescribe`,
   `SendAck`, `ClarifyQuestion`, `BotEvent` (tag=type, includes
   `ModelGuardRequest{confirm_id, confirm_message}` and `BotsChanged`/
   `ConversationsChanged`), `BotError` (incl. `EndpointInvalid`,
   `AmbiguousOwnership`, `SendBusy`, `UnknownSendResult`).
   - The doc block freezes `HermesConfig` + all `HermesManager` signatures
     (`new, configure, status, reconnect, describe, provision,
     provision_retry, update, archive, confirm_model, set_provider_key,
     list_conversations, create_conversation, open_conversation, history,
     send, stop, close_conversation, delete_conversation, answer_approval,
     answer_clarify`) and the locking contract: short `std::sync::Mutex`
     scopes on `state.sessions` — never a `MutexGuard` across `.await`,
     never permanent acquisition of the AppState store (same shape as
     main.rs commands today).
   - `set_provider_key(bot_id, slug, api_key)` is contract-only per the
     coordinator follow-up: secret exists only as the argument, never in any
     DTO/event/db/spec/log.

3. **`src-tauri/src/main.rs`** — `mod hermes;` only. No `AppState.hermes`,
   no `invoke_handler!` additions (both T3 by design).

4. **Docs** — all three plan docs updated with the two safety corrections:
   - *Send attribution*: no FIFO attribution across reconnects / external
     clients / remote queued inputs. MVP = one outstanding local send per
     conversation (`SendBusy` rejects a second); `queued`/`steered`/
     `redirected` recorded as observed status, never a manufactured
     completion; missing correlation stays `unknown` + `session.history`
     resync; no auto-resubmit; session-scoped events may show unattributed.
   - *Model guard*: `profiles.configure` is per-section nontransactional —
     `confirm_required` defers only the model/provider pin while earlier
     sections (ui_meta/soul) may already be applied; partial results persist
     (`provision_state`/`last_error`), ask once, never auto-confirm.
   - IPC list gained `bot_set_provider_key(bot_id, slug, api_key)`.

## Verification

- `cargo build` — clean (only dead-code warnings on the frozen DTOs that T1+
  consumes; expected, they are the contract).
- `cargo test` — 23 passed / 3 ignored (platform-window tests), including
  `bots_migration_preserves_sessions_and_round_trips` (pre-bots db → migrate
  → three tables, `sessions` gains no bot columns, second migrate idempotent,
  pre-existing session row byte-identical after bot CRUD/archive and
  connection non-secret round trip; remote naming asserted against the
  concrete `s2ai-bot-<bot_id>` mapping) and `hermes::tests::
  bot_event_fields_serialize_camel_case` (proves ApprovalRequest/
  ConnectionState/SendAck/ConnectionStatus/BotRow wire fields are camelCase).
- Staged index: untouched — `git diff --cached` still 30 entries, never ran
  `git add`/`git commit`. Only working-tree writes to session.rs, main.rs,
  new hermes.rs, and the three plan docs + this report.

## Frozen contract, exact surface (for T1/T2 consumers)

- IPC (T3 registers): `hermes_configure`, `hermes_connection_status`,
  `hermes_reconnect`, `list_bots`, `describe_bot`, `create_bot`,
  `update_bot`, `archive_bot`, `bot_provision_retry`, `bot_confirm_model`,
  `bot_set_provider_key`, `list_bot_conversations`,
  `create_bot_conversation`, `open_bot_conversation`, `get_bot_history`,
  `bot_send`, `bot_stop`, `bot_close_conversation`,
  `bot_delete_conversation`, `bot_approval_respond`, `bot_clarify_respond`.
  Event channel: `bot-event` (`BotEvent`, serde tag=type).
- Storage seams: `SessionStore` methods listed above; manager may only use
  them (no second db connection, no raw SQL outside session.rs).
- Locking: short std Mutex guard → value out → drop → await; identical to
  existing main.rs command pattern.

## Unresolved / notes for T1+

- `BotRow.connection_state` is a `String` carrying the `ConnState`
  kebab-case value — intentional: the row is a display DTO; `ConnState` is
  the typed enum used by `ConnectionStatus`/`BotEvent::ConnectionState`.
  `ConnectionStatus.config` echoes the persisted non-secret
  `HermesConnectionConfig` so the settings card restores endpoint/env var
  name after restart with no extra IPC.
- `update_bot_name` never touches remote-facing fields — remote pins move
  only through `update_bot_remote_cache`/`update_bot_provision`.
- MVP per-conversation single outstanding send: `send` must reject with
  `SendBusy` while an un-attributed send is pending (frozen in the doc
  contract; enforced in T1).
- Fixture `tests/fixtures/hermes-ws.js` is Backend's file — T0 froze its
  protocol (JSON frames over ws, ready without install_id, no invented
  settle frames) in impl-plan §2.4.
