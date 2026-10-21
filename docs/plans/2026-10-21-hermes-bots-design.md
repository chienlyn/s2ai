# Select2AI Hermes 持久 Bot 模块 — 设计（评审修正版）

日期：2026-10-21。配套实现计划：`docs/plans/2026-10-21-hermes-bots-implementation-plan.md`。
证据来源：`.amp/in/artifacts/hermes-bots-capabilities.md`（Hermes 源码静态阅读，commit `bd0affe5e5f723579df8902852f5d0c47795f355`，**未做运行时验证**）与 `.amp/in/artifacts/select2ai-bots-integration.md`（本仓库代码事实）。本文凡引用 Hermes 行为均为静态证据，最终以独立 Hermes 测试服务验收为准。

## 0. 定位与边界

**是什么**：Select2AI 一等公民的可配置 Bots 模块——用户创建/编辑/归档/恢复持久 bot 角色（类似 Grok bot）：每个 bot 有 SOUL/角色、provider/model、工具策略、持久身份与记忆，以及一个**跨应用生命周期的 canonical 长聊** + 任意多个独立普通会话。

**不是什么**：不是 Telegram/Discord bot（Hermes `gateway` CLI 那条是消息平台网关，`_GATEWAY_SUBCOMMANDS` 仅 `run|start|stop|status|install|…`，无 `ensure --json`）；不是 Hermes 花名册的镜像；不是 API/Pi/OpenCode/CLI 后端的替代品——现有后端与 Action 行为 MVP 中完全不变。

**对接进程界定**：本模块只对接 **Hermes dashboard/desktop 服务**（`web_routers/chat_ws.py` 所在的 web 服务进程，暴露 `/api/ws`）。它既不是 **Magpie**（Select2AI 的外部推理网关/inference gateway，非内部模型层，与本模块无协议关系），也不是 `gateway` CLI 消息平台网关——三者在文档与代码中不得混用名词。

**所有权分界**：

| 层 | Hermes 拥有（远端权威） | Select2AI 拥有（本地） |
|---|---|---|
| 身份 | profile 目录 `~/.hermes/profiles/<name>`（`config.yaml`/`SOUL.md`/`profile.yaml`） | `bots` 表：本地稳定 `bot_id`、显示名/图标、归档位、远端绑定、会话导航 |
| 记忆 | `memories/MEMORY.md`/`memories/USER.md`、外部 memory provider | 无本地副本；不读不拷 |
| 转录 | `state.db` 会话行（canonical 由 `UNIQUE(title)` 索引保证至多一条）；**远端是 transcript 权威，Hermes 若存储 partial 消息，本地展示必须原样保留其可见性，不施加本地“不落 partial”的不变式** | `sessions`/`messages` 表**完全不变、无 bot 相关列**；bot 会话仅存 `bot_conversations` 导航行 |
| 凭据 | profile `.env`/`auth.json`、凭据池 | 用户凭据只存 Rust 侧、不落 repo/db/前端快照/日志（见 §5） |
| 连接 | dashboard 服务 endpoint、installId | `hermes_connection` 单行表：非 secret 元数据 + env var 名（见 §1.1） |

## 1. 对接面决策

| 决策 | 结论 | 依据 |
|---|---|---|
| 协议入口 | `/api/ws` JSON-RPC 2.0——**JSON 帧 over WebSocket，每条 ws 消息是一个完整 JSON 帧，不是按行分隔的 stdio 流** | `hermes_cli/web_routers/chat_ws.py:595`；REST `/api/profiles` 只用于不可替代操作 |
| 服务连接 | 用户**显式配置**一个 Hermes dashboard/desktop 服务地址 + 凭据；不做自动部署、不改 SSH 信任、不开端口 | 协调者决策；`?token=` 认证见 `web_server_chat.py:374`；`?ticket=` 为 30s 单次票据，非持久凭据（§1.1） |
| 端点校验 | 凡需发送凭据（ticket/token）的连接，endpoint 必须是 **loopback/SSH 隧道（`localhost`/`127.0.0.1`/`::1`）或 TLS（`wss://`）**；指向非 loopback 的明文 `ws://`/`http://` 一律校验失败、拒绝连接 | 凭据泄露防线；本模块的安全要求 |
| 服务不可用 | 显式 `setup-required` 状态，绝不假装 ready | 协调者决策 |
| Bot 载体 | **fresh `profiles.create`**：`clone_from` 省略、`mirror_credentials:false`、`no_alias:true` 为**安全默认值** | 避免继承 memories/skills/通道/secrets（`profiles.py:39` clone 含 `memories/MEMORY.md`） |
| Bot-Mode 标记 | `profiles.configure{ui_meta:{"hermes-bots":{title}}}` | `tools/bot_mode_probe.py:117`；可选（不开则无 `message_agent`） |
| 每-bot 凭据 | `model.save_key{slug, api_key}`（`methods_complete.py:372`），**仅对已知 provider slug**；任意 custom provider 未验证 | capability 报告 §2 注记 |
| `mirror_credentials:true` | 语义是**把 launch profile 的整个 `.env`/`auth.json` 复制给 bot**——宽面拷贝，非安全的通用凭据复用方式。仅在 `reuseLaunchCredentials` 勾选且 UI 完成**显式知情同意**（说明拷贝范围）后才允许置位；默认 false | 协调者决策；安全修正 |
| Canonical 会话 | 远端身份 = `session.list{title:"Bot Chat", include_hidden:true}` + `resolved_id` lineage tip；**本地不存 runtime id** | `apps/desktop/src/AGENTS.md`：名字不会悬空，指针会 |
| 普通会话 | 非 `"Bot Chat"` 标题、可见；每会话独立 `session.create`（`create_bot_conversation` 命令） | capability 报告 §3 |
| 归档 | **纯本地 `bots.archived`** 可逆标记；**永不**调 `session.archive`（canonical 会被 `_unarchive_recoverable` 复活）或 REST DELETE（MVP 不做破坏性操作） | `methods_session.py:542-561`；协调者决策 |
| 删除 bot | MVP 只有归档/恢复；硬删留后续（需 REST `DELETE /api/profiles/{name}`，cookie/token 路由问题未解） | capability 报告 §5.1 |
| 事件 | 新 `bot-event` 通道 + 类型化事件；**不**复用 `chat_send`/`ai-event`/`StreamEvent`、不做 Pi transcript 重放 | 协调者决策 |
| 记忆边界 | profile 文件级隔离成立（`.env`/`auth.json`/`memories/`/`state.db` 自含）——**这是文件级操作隔离，不是安全沙箱边界，文档与 UI 不得用“sandbox/沙箱”措辞**；外部 memory provider（holographic/honcho 等 `plugins.memory`）按 `memory.provider` 可能共享远端账户——需单独验证 | capability 报告 §6 注记 |
| 远端写批准 | 一切真实/共享远端写入（测试服务验收、REST DELETE）需**用户本人显式批准**，协调者批准不构成替代 | 安全修正 |
| MVP 不含 | A2A（`bot_relay.*`/`message_agent` 触发面）、cron、artifacts 桥、hosted rooms、反向 context、Hermes 服务部署 | 协调者决策 |

### 1.1 连接配置契约

- **持久化（非 secret，可落盘）**：`hermes_connection` 单行表存 `{endpoint_url, auth_mode, env_var_name, install_id, updated_at}`。**MVP `auth_mode` 仅 `token_env`**：`env_var_name` 指向的环境变量持有可复用的认证 token——非 gated（loopback/desktop-owned）后端为服务进程 `_SESSION_TOKEN`；gated 后端为用户 session access token（两者均经 `web_server_chat.py:247-362 _ws_auth_reason` 的 `?token=` 路校验，gated 下走 dashboard auth session providers `verify_session`，与 REST bearer 同一 seam）。**`?ticket=` 不作 MVP 凭据**：`POST /api/auth/ws-ticket` 换发的 30s TTL、单次使用票据（`dashboard_auth/ws_tickets.py:18-62`），且换发端点需 `_require_session` cookie 会话（`dashboard_auth/routes.py:485-494`），headless 客户端拿不到；`?internal=` 仅限 server-spawned 子进程，不可用作外部凭据。**重连过期语义**：session access token 由 providers 校验，可被吊销/过期 → 重连 `?token=` 失败按 `AuthFailed` 落地并提示重取，token 不是静态一次性票据也不是"永久有效"承诺。`install_id` 来自 **`profiles.list` 响应**（`gateway.ready` 首帧只含 `{skin, change_events, heartbeat, replay_epoch}`，`tui_gateway/ws.py:364-370`，**无 install_id**），首次 `profiles.list` 成功后写入，用于 §4.2 所有权相关性核对。
- **凭据本体**：只在进程内 `SecretString` 包装持有，连接时从 `env_var_name` 指向的环境变量读入；**从不落盘、从不进入任何 DTO/事件/快照/日志**。
- **命令**：`hermes_configure(config)`、`hermes_connection_status()`、`hermes_reconnect()`（见 §3）。
- **重启语义**：进程重启 → 读 `hermes_connection` 行 → 若 endpoint/env_var 齐备且校验通过则进入 `Connecting`（自动重连）；env var 缺失 → `SetupRequired` 并显示缺哪个变量；endpoint 校验失败 → `Failed{error}` 且不尝试连接。

## 2. 数据模型

### 2.1 `bots` 表（`sessions.db` 新表，`session.rs` 迁移区，仿 `ALTER TABLE` 幂等先例 `session.rs:102-120`）

```sql
CREATE TABLE IF NOT EXISTS bots (
  id TEXT PRIMARY KEY,              -- 'bot-' + new_id()
  name TEXT NOT NULL,               -- 用户显示名
  remote_profile TEXT NOT NULL UNIQUE, -- Hermes profile 名（见 §2.3 命名规则）
  persona_summary TEXT NOT NULL DEFAULT '',  -- 编辑用概要；SOUL 正文以远端为准
  provider TEXT, model TEXT,        -- 缓存的远端 pin；以 profiles.describe 为准
  tool_policy TEXT NOT NULL DEFAULT '{}',    -- BotToolPolicy JSON（见 §3 DTO）
  archived INTEGER NOT NULL DEFAULT 0,
  reuse_launch_credentials INTEGER NOT NULL DEFAULT 0,
  bot_mode_enabled INTEGER NOT NULL DEFAULT 1,
  -- provisioning 日志/期望 spec（持久化，重启可续跑）：
  provision_state TEXT NOT NULL DEFAULT 'draft',  -- draft|creating|configuring|ready|failed|ambiguous
  provision_spec TEXT NOT NULL DEFAULT '{}',      -- 期望 spec JSON：{soul,provider,model,toolPolicy,botMode,reuseLaunchCredentials}
  owner_nonce TEXT,                 -- 创建时生成的唯一 nonce（time+pid+counter，非密码学随机）；远端标记回读后仅作相关性核对，非安全边界（§2.3）
  install_id_at_create TEXT,        -- provision 时经 profiles.list 观测到的远端 installId
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_error TEXT                   -- provisioning/连接错误，UI 可见可重试
);
CREATE INDEX IF NOT EXISTS idx_bots_archived ON bots(archived, updated_at DESC);

CREATE TABLE IF NOT EXISTS hermes_connection (
  id INTEGER PRIMARY KEY CHECK (id = 1),   -- 单行
  endpoint_url TEXT NOT NULL DEFAULT '',
  auth_mode TEXT NOT NULL DEFAULT 'token_env',
  env_var_name TEXT NOT NULL DEFAULT '',
  install_id TEXT,
  updated_at INTEGER NOT NULL
);
```

### 2.2 `bot_conversations` 表（本地会话导航；**不重写** 现有 `sessions`/`messages` 持久化，两表逐字节不变、无 bot 列）

```sql
CREATE TABLE IF NOT EXISTS bot_conversations (
  id TEXT PRIMARY KEY,              -- 本地会话 id（new_id()）
  bot_id TEXT NOT NULL REFERENCES bots(id),
  kind TEXT NOT NULL,               -- 'canonical' | 'chat'
  title TEXT NOT NULL DEFAULT '',
  remote_stored_key TEXT,           -- Hermes stored_session_id/session_key（非身份，缓存）
  archived INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
```

理由：现有 `sessions` 表的用户消息持久化与 `chat_send` 深度耦合（`profile_snapshot`、`opencode_session`、懒写行）；Hermes 远端才是 transcript 权威，本地会话行只作导航入口。给 `sessions` 加 `bot_id` 列为备选方案被否：会让 `chat_send`/`SessionWithMessages` 背一个永远为空的 bot 分支。**因此 `sessions` 表不加任何 bot 相关列**。

### 2.3 远端 profile 命名与所有权核对

`remote_profile = "s2ai-bot-<bot_id_hex>"`：由本地 `bot_id` 派生、确定性命名。

**所有权核对（修正：4062 冲突本身不是归属证据，绝不按名字/SOUL/model 匹配自动接管）**：

⚠️ ~~前置协议缺口~~ **P0.1 已证实（证据 `docs/plans/2026-10-21-hermes-bots-protocol-evidence.md`）**：`profiles.list` 的 `ProfileRow` 契约与实现均回传 `ui_meta` 原文与 `install_id`（`contracts/profiles_vault_complete_foreign_subagents.py:167-182`；`methods_profiles.py:256-302`，`ui_meta` 仅在非空 dict 时出现）。**注意**：`ui_meta` 是 per-key 可变 CAS 字段（`_configure_ui_meta`，`methods_profiles.py:599-650`），任何 `profiles.configure` 客户端均可改写——只作相关性核对信号，非安全边界。本节的校验流程有效。

**`ui_meta` 的性质**：`profiles.configure` 的 `ui_meta` 节是**可变 CAS 元数据**（per-key `ui_meta_expected_revisions`，冲突整批不写）——任何能调 `profiles.configure` 的客户端都可改写它。它**不是** immutable 所有权证明，**不是**安全边界；它只提供“标记存在且值一致”的相关性核对信号，防御目标是误接管与竞态检测，不是恶意改写。

1. provision 时在本地 `provision_spec` 中生成 `owner_nonce`（唯一，非密码学随机），随 `profiles.configure{ui_meta:{"s2ai":{"bot_id","owner_nonce","install_id"}}}` 写入远端标记（可变 CAS 字段，非 immutable）。
2. `profiles.create` 返回 4062 名字冲突后，**必须**经已验证读面读回 `ui_meta` 并同时满足：①远端 `s2ai.owner_nonce` == 本地 `bots.owner_nonce`；②远端记录的 `install_id` == 当前连接 `install_id`（`profiles.list` 观测值，或 `install_id_at_create` 已核实）。两者齐备才允许绑定复用；读面无法回读 `ui_meta` → `AmbiguousOwnership`。
3. **创建响应丢失场景**：本地已发 create 但未收到结果、远端 profile 已存在但标记未写/未确认 → `provision_state='ambiguous'`，UI 标记“需人工确认”，**绝不静默接管**。
4. **创建竞态场景**：两个进程/实例并发建同名 profile，赢的一方先写标记；输的一方读到的标记无 nonce 或 nonce 不匹配 → `ambiguous`，人工处理。
5. `provision_state`/`provision_spec` 持久化 → 重启后 `bot_provision_retry` 可按期望 spec 断点续跑（SOUL/tool 配置未写成功的继续补写）；**不做任何自动破坏性回滚**。

## 3. IPC 契约（Tauri 命令 + 事件）

全部新命令；`chat_send`/`stop_pi`/`StreamEvent`/`ai-event` 不动。

```rust
// ---- DTO（serde camelCase）----
struct BotToolPolicy {
    // 逐字段映射到 profiles.configure 的已验证分节；无对应分节的策略不存在
    disabled_skills: Vec<String>,              // → profiles.configure{disabled_skills}
    enabled_toolsets: Option<Vec<String>>,     // → profiles.configure{enabled_toolsets}；None=不动远端 pin
    enabled_mcp_servers: Option<Vec<String>>,  // → profiles.configure{enabled_mcp_servers}（replace 语义）
    // 无 denied_tools/通用 tool_policy RPC 字段——协议不承诺，不发明。
    // approvals.mode 是唯一例外：仅经 config.set{key:"approvals.mode"}（methods_config_set.py:475）
    // 单独下发，MVP 固定 "manual"、永不 "yolo"；不走 profiles.configure。
}
struct BotCreate {
    name: String,
    soul: String,                      // SOUL 正文，必传
    provider: Option<String>,
    model: Option<String>,
    tool_policy: BotToolPolicy,
    reuse_launch_credentials: bool,    // true → mirror_credentials:true；前端须先完成知情同意
    bot_mode: bool,                    // 写 ui_meta['hermes-bots']
}
struct BotPatch {                      // 全 Option；远端经 profiles.configure 分节应用
    name: Option<String>,
    soul: Option<String>,              // 更新 SOUL：远端不支持重写时报 Unsupported
    provider: Option<String>,
    model: Option<String>,
    tool_policy: Option<BotToolPolicy>,
    bot_mode: Option<bool>,
    reuse_launch_credentials: Option<bool>,
}
struct BotRow {
    id: String, name: String, remote_profile: String,
    persona_summary: String, provider: Option<String>, model: Option<String>,
    tool_policy: BotToolPolicy,
    archived: bool,
    reuse_launch_credentials: bool,     // 存储的创建期选项——编辑表单回显现值，不复位
    bot_mode_enabled: bool,
}
struct BotConversation {
    id: String, bot_id: String, kind: String, title: String,
    archived: bool, created_at: i64, updated_at: i64,
}
struct BotConversationOpen {
    conv_id: String, runtime_session_id: String,
    snapshot: LiveSessionSnapshotSummary, replay_epoch: u64,
}
struct BotHistoryEntry {               // get_bot_history 行；partial 消息原样带回
    role: String, text: String, row_id: u64, ts: i64, partial: bool,
    tool_meta: Option<serde_json::Value>,
}
struct BotHistory { conv_id: String, entries: Vec<BotHistoryEntry>, truncated: bool }
// P0.7：session.history 无远端分页，拉全量后本地按 row_id 截断；锚为 durable row_id
struct BotDescribe {                   // describe_bot 返回：本地行 + 远端快照
    row: BotRow,
    remote_soul: String,               // profiles.describe.soul（契约承诺字段）
    remote_provider: Option<String>, remote_model: Option<String>,
    remote_tool_config: serde_json::Value, // describe 的 skills/toolsets/toolsets_pinned/mcp_servers 原文
    owner_marker: Option<serde_json::Value>,   // ui_meta['s2ai'] 原文（P0.1：profiles.list 回传）
}
struct HermesConnectionConfig {        // 类型化连接配置（非 secret；secret 只给 env var 名）
    endpoint_url: String,
    auth_mode: String,                 // MVP 唯一值 "token_env"（P0.8：gated/非 gated 均走 ?token=）
    env_var_name: String,
}
struct ConnectionStatus { state: ConnState, install_id: Option<String>,
                         config: Option<HermesConnectionConfig>,  // 持久化非 secret 配置回显——settings 卡免第二个 IPC 恢复 endpoint/env var 名
                         error: Option<String> }

// ---- 命令（invoke_handler! 注册，main.rs:1016-1054 区） ----
hermes_configure(config: HermesConnectionConfig) -> ConnectionStatus  // 校验 §1.1；写 hermes_connection 行
hermes_connection_status() -> ConnectionStatus
hermes_reconnect() -> ConnectionStatus

list_bots() -> Vec<BotRow>
describe_bot(id) -> BotDescribe                          // profiles.describe 直通 + profiles.list 的 ui_meta（P0.1 已证实）
create_bot(input: BotCreate) -> BotRow                   // 状态机见 §4.2
update_bot(id, patch: BotPatch) -> BotRow
archive_bot(id, archived: bool) -> BotRow                // 纯本地
bot_provision_retry(bot_id) -> BotRow                    // 按 provision_spec 断点续跑
bot_confirm_model(confirm_id, allow: bool)               // 本地 confirm_id 的贵价模型守卫往返（见下）

list_bot_conversations(bot_id) -> Vec<BotConversation>   // 含 canonical + 普通
create_bot_conversation(bot_id, title: Option<String>) -> BotConversation  // 独立创建普通会话
open_bot_conversation(bot_id, conv_id|null) -> BotConversationOpen
   // conv_id=null → 解析/创建 canonical
get_bot_history(conv_id, limit: Option<u32>, before_row_id: Option<u64>) -> BotHistory
bot_send(conv_id, request_id, text) -> {requestId}       // 调用方在发起前生成 requestId，返回回显供事件关联
bot_stop(request_id)                                     // → session.interrupt
bot_close_conversation(conv_id)                          // → session.close（不关远端 stored 行）
bot_delete_conversation(conv_id)                         // → session.delete（仅普通会话；canonical 拒绝）
bot_set_provider_key(bot_id, slug, api_key) -> ()       // → model.save_key；api_key 仅命令入参瞬时存在，永不入 DTO/事件/db/provision_spec/日志；UI 提交后即清

// ---- server→client 应答命令 ----
bot_approval_respond(hermes_request_id, conv_id, choice: "once"|"deny")
bot_clarify_respond(hermes_request_id, conv_id, answers: HashMap<String,Option<String>>)
```

```rust
// ---- 事件（新 'bot-event' 通道，serde tag=type）----
// 不变式：所有 turn 级事件必带 conv_id AND request_id；
// approval/clarify 另带远端 hermes_request_id。
#[serde(tag="type", rename_all="camelCase")]
enum BotEvent {
    // 连接
    ConnectionState { state: ConnState, install_id: Option<String>, error: Option<String> },
    // 会话流（全部 conv_id + request_id）
    TurnDelta { conv_id: String, request_id: String, text: String },
    TurnToolStart { conv_id: String, request_id: String, tool_id: String, name: String },
    TurnToolComplete { conv_id: String, request_id: String, tool_id: String, summary: String },
    TurnStatus { conv_id: String, request_id: String, status: String },
    TurnDone { conv_id: String, request_id: String, outcome: String },   // §4.3：仅已证实归属（user_row_id 配对）才 emit；保守规则见 §4.3
    TurnError { conv_id: String, request_id: String, error: BotError },
    // server→client 请求（另带远端原 request id）
    ApprovalRequest { conv_id: String, request_id: String, hermes_request_id: String,
                      command: String, description: String, tool_name: String },
    ClarifyRequest { conv_id: String, request_id: String, hermes_request_id: String,
                     questions: Vec<ClarifyQuestion> },                  // {qid,question,choices,multi_select}
    // 贵价模型守卫显式确认往返
    ModelGuardRequest { confirm_id: String, bot_id: String, model: String,
                        confirm_message: String },      // confirm_id 是本地生成 id；confirm_message 为远端原文
    // 列表变化
    BotsChanged, ConversationsChanged { bot_id: String },
}
```

**事件归属规则**：每个事件携带 `conv_id` + `request_id`；审批/澄清带远端原 `request_id`，模型守卫带本地 `confirm_id`；适配层内部按 `(connection_epoch, profile, runtime_session_id, request_id)` 四元组校验后才 emit——连接重连后旧 epoch 事件丢弃。

**模型守卫往返（真实协议形态，P0.3 已证实，分节语义已修正）**：`profiles.configure` 带 `model`+`provider` 命中贵价模型守卫时，远端**同步返回** `{confirm_required, confirm_message}`（`methods_profiles.py:653-672,402-408`）——它**不是**远端发来的异步 server request，也**没有**远端 confirmation id。**分节非事务（安全修正）**：`profiles.configure` 按节应用，`ui_meta`/`soul` 等节在 model 节**之前**就可能已落盘（`methods_profiles.py:387-408`）——`confirm_required` 只表示 **model/provider pin 被推迟**，不代表「什么都没写」；已应用的分节结果**保留并落 `provision_state`/`last_error`**。流程：RPC 响应含 `confirm_required` → emit `ModelGuardRequest{confirm_id（本地生成）, confirm_message}` → UI 按 `confirm_message` 原文明示 → `bot_confirm_model(confirm_id, allow)`；`allow:true` → **重发同一请求并附 `confirm_expensive_model:true`**；`allow:false` → 放弃该次配置，`ProvisionFailed`/`TurnError` 落地。**绝不自动 confirm；每次守卫只问一次，不做昂贵的自动确认**（P0.3 证据 `docs/plans/2026-10-21-hermes-bots-protocol-evidence.md`）。`prompt.submit` 不走该守卫（P0.4 已证实：仅截断同意）。

### 错误模型（`BotError`，结构化不是裸字符串）

```
Unavailable        — 服务未配置/不可达（setup-required）
AuthFailed         — ticket/token 401/4401
EndpointInvalid    — 端点校验失败（非 loopback 的明文 ws/http 等，§1.1）
ProfileConflict    — 4062（仅触发 §2.3 校验流程；校验不过 → AmbiguousOwnership）
AmbiguousOwnership — 所有权标记缺失/不匹配，需人工确认（§2.3-3/4）
Validation{code}   — 4000/406x
ConfirmRequired    — 贵价模型守卫（走 ModelGuardRequest 往返，不直接报错给用户当终态）
Unsupported        — 远端缺能力（如 -32601 unknown method、SOUL 重写）
TurnFailed{code}   — prompt.submit/turn 级失败
UnknownSendResult  — 发送超时/断连，结果未定 → 走 reconcile 不自动重发
SendBusy           — 会话已有一笔未完结本地发送（未获证实终态）→ 拒绝新的本地 send（§4.3 保守归属）
Internal{message}
```

## 4. 状态机

### 4.1 连接

```
configured? ──no──> SetupRequired   （含 env var 缺失 / endpoint 未配置）
   │yes，endpoint 校验通过
   v
Connecting ──ws open+gateway.ready──> Ready{replay_epoch} ──profiles.list──> Ready{install_id}
   │（ready 首帧无 install_id；install_id 由 profiles.list 响应补入）   │ receive loop
   │ failure/4401/校验失败             │ disconnect
   v                                   v
Failed{error} <────────────────── Reconnecting(backoff)
   ^                                   │ ready + replay_epoch 变化
   └── manual hermes_reconnect ─────────┘ → 全量 rehydrate（见 4.4）
```

`replay_epoch`（`gateway.ready` payload）变化 ⇒ 所有 session seq 水位作废 ⇒ 对每个打开的 conv 做 `session.resume{lazy}` + `session.events.since{last_seen}`；`truncated:true` ⇒ 全量 `session.resume` 重取 snapshot。`install_id` 不由 `gateway.ready` 提供——每次连接就绪后经 `profiles.list` 读回并更新 `hermes_connection.install_id`。

重启语义见 §1.1：进程启动读 `hermes_connection` 行自动走上图；env var 缺失 → `SetupRequired`（不视为崩溃，UI 提示配置）。

### 4.2 Bot provisioning（逐 bot，可见可重试，`provision_state`/`last_error` 驱动）

```
Draft ──> CreatingProfile ──> MarkingOwner ──> Configuring ──> Ready
            │4062               │标记未确认/不匹配   │applied.*=false
            v                   v                   v
     OwnershipCheck      Ambiguous            ProvisionFailed{step}
     (经已验证读面校验     (人工确认，          ──bot_provision_retry──>
      nonce+installId)     绝不静默接管)        按 provision_spec 断点续跑）
            │pass
            v
        Ready（接管经核对一致的 profile）
```

步骤：①`profiles.create{name:"s2ai-bot-<id>",soul,model,provider,mirror_credentials:reuse,no_alias:true}`；②写标记 `profiles.configure{ui_meta:{"s2ai":{bot_id,owner_nonce,install_id}}}`，并经 `profiles.list` 读回确认（P0.1 证实回传）；③验收 `soul_written`/`model_set`/`mirrored`；④`profiles.configure{ui_meta:{"hermes-bots":{title:<显示名>}},disabled_skills,enabled_toolsets,enabled_mcp_servers}`（botMode/工具面，分节对应 `BotToolPolicy` 字段）；可选 `config.set{profile:<bot>,key:"approvals.mode",value:"manual"}` 单独下发；⑤可选 `model.save_key`（仅已知 slug）。**每步结果落 `provision_state`+`provision_spec`+`last_error`，绝不自动 REST DELETE 回滚**——半建成 profile 保留供重试/人工处理。

### 4.3 发送一轮

```
bot_send(conv_id, request_id, text)   -- 调用方预生成 requestId
   → ResolvingConv(session.list title / stored)
   → EnsuringRuntime(session.resume|create)
   → Submitted(prompt.submit → user_row_id)
   → Streaming(message.delta/tool.*)
   → Done(turn 完成判定式) | Failed(error) | Cancelled(session.interrupt)
   → UnknownSendResult（submit 超时/断连）→ Reconciling：
        session.events.since 查 user_row_id/turn 事件是否落地；
        查证为未落地才允许上层手动重试；绝不自动 resubmit
```

**turn 完成与关联判定（P0.5/P0.6 已证实，证据 `docs/plans/2026-10-21-hermes-bots-protocol-evidence.md`）**：协议上**无独立 turn-settle 帧型**；`_run_prompt_submit` 对每次被 dispatch 的 submit 恰发一对 `message.start`/`message.complete`（`prompt_turn.py:1147,1175`），两个 turn 对不交错（`running` + `history_lock` 串行）。`message.complete` payload 携 `status ∈ {complete,error,interrupted}`（`events.py:138-144`）与 `persisted_turn{row_ids,complete,user_row_id,final_assistant_row_id}`（`events.py:171-181`）。**判定式**：submit 返回的 `user_row_id` 与该轮 `message.complete.persisted_turn.user_row_id` 配对即该轮终态，此时 emit `TurnDone`。**保守归属规则（安全修正，取代任何"FIFO 兜底归因"说法）**：`persisted_turn` 缺失（compaction/redirect/部分写）时，**跨重连/外部 dashboard 客户端/远端 queued 输入等场景下 FIFO 不能安全地把一个无行号的 complete 归因给某个本地 request**——不得制造完成关联：该轮状态记 `TurnStatus{status:"unknown"}`（或观测到的 queued/steered/redirected）并要求经 `session.history` 行号 resync 取回真相，**绝不自动重发、绝不把别人的 turn 标成自己的**。MVP 因此**每会话同时只允许一笔未完结本地发送**：已有 pending（未获证实终态）的本地 send 存在时，新 `bot_send` 拒绝（`SendBusy`）；会话作用域事件（session_id 归属）**可以独立于本地 request 归属展示**（标记为未归因）。**turn 事件↔request 关联（P0.6）**：所有事件帧 `params = {type, session_id, seq, payload}`（`server.py:693-695` + `event_replay._stamp_event`）——归属键 = `session_id` + `persisted_turn.user_row_id`；`request_id` 是**本地生成**的客户端关联键，远端帧不含它。busy 会话的 submit 返回 `queued`/`steered`/`redirected`（`PromptSubmitStatus`）——**记录并显示该状态而非失败，也不假装完成**。queued submit 不回 `user_row_id`；其归属只能等 drain 出的 complete 带 `persisted_turn` 回证，期间该会话视该 send 为 pending，适用上面的单发送规则与 unknown 语义。**历史分页（P0.7）**：transcript 权威 = `session.history`（全量、带 durable `row_id`，无分页参数，`methods_session.py:1993-2013`）；`events.since` 是事件帧重放非历史（bounded 512 帧环，不能证缺）。`get_bot_history` 的 `before_row_id` 是本地截断锚（durable row_id），不是远端分页游标。

**无 exactly-once**：submit 结果未知时，bounded `events.since` 重放只能给出有限窗口证据，**不能证明 turn 未落地**（事件可能在窗口外或 seq 已截断）。因此：`UnknownSendResult` → `Reconciling` 查证 → 结果只分“证实已落地”与“未证实”两档；**未证实 ≠ 未落地**，系统**绝不自动重发**，只向 UI 暴露未知态由用户决定重试（重试风险为重复 turn，UI 需明示）。


busy 会话的 `prompt.submit` 返回 `queued`/`steered`/`redirected`（`PromptSubmitStatus`）——UI 显示排队状态而非失败。

partial 消息：Hermes 若把 partial assistant 行落入 transcript，`get_bot_history` 与重连 rehydrate **必须原样返回/显示**（`BotHistoryEntry.partial=true`）；本地不得套用 `sessions`/`messages` “不写 partial”的不变式。

### 4.4 server→client 请求处理（MVP）

| 远端请求 | MVP 行为 |
|---|---|
| `approval` | emit `ApprovalRequest`；UI 仅提供 **once/deny**（不暴露 session/always）；超时→`deny` |
| `clarify` | emit `ClarifyRequest`；`bot_clarify_respond` 应答或整体取消（无 answers 的响应 = cancel-all） |
| 贵价模型守卫 | `profiles.configure` 响应内 `confirm_required`/`confirm_message`（同步 RPC 结果，非 server request；仅 model/provider pin 被推迟，已应用分节保留——见 §3 修正）→ emit `ModelGuardRequest` → `bot_confirm_model` 往返（本地 confirm_id）；默认拒绝，每次守卫只问一次 |
| `sudo`/`secret`/`vault.*`/`terminal.read`/`preview.*`/`window.read`/`tour` | **fail closed**：自动回 `request.answer` 取消/`deny`，日志记 request 类型，UI 提示“该 bot 请求了不支持的能力” |
| `session.events.since` 的 `open_requests` | 重连后重放未决请求卡 |

bot profile 的 `approvals.mode` 保持 `manual` 默认——**永不设 yolo**；若需显式置位，仅经 `config.set{profile:<bot>,key:"approvals.mode",value:"manual"}`（P0.9：`methods_config_set.py:345` + `@_profile_scoped`:490，合法值 `manual|smart|off`，`server.py:1877`；独立于 `profiles.configure`）；前端确认是唯一审批通道。

## 5. 凭据处理决策（精确实现约定）

- Hermes 服务凭据（MVP 仅 `token_env`：非 gated 为 `_SESSION_TOKEN`，gated 为 session access token，均走 `?token=`，P0.8）与 bot provider key **只存 Rust 侧 `AppState`**（`SecretString` 式包装，禁 `Debug` 输出）；写入仅经 `model.save_key` RPC（值经 ws 传给远端 profile，不进 `bots` 表/前端/日志）。
- **凭据可在前端输入控件中瞬时存在**（用户在表单里键入）——因此约束不是“前端永不持有”，而是：凭据值**永不返回**（任何 DTO/`BotEvent`/快照/命令回值无凭据字段）、**永不持久化**（不落 db/config/前端存储）、**永不进日志**。提交后即从前端状态丢弃。
- 端点校验（§1.1）：发送凭据只允许 loopback/SSH 隧道或 `wss://`；非 loopback 明文 URL 由 `hermes_configure` 直接拒绝（`EndpointInvalid`）。
- 日志脱敏：`dbg_log` 前对 Hermes RPC 帧做字段白名单（`api_key`/`token`/`ticket`/`password` 键一律 `"<redacted>"`）。
- profile 文件级隔离是**操作隔离**而非安全沙箱（§1 记忆边界行措辞约束）；外部 memory provider 的远端账户隔离**不在 MVP 保证范围**——若 launch profile 配置了共享远端 memory 后端，需在文档/UI 明示并由用户自行验证；MVP 文档注明“仅内置文件记忆隔离已验证”。
- `mirror_credentials:true` 是宽面 `.env`/`auth.json` 拷贝（§1），非通用凭据复用；仅 `reuseLaunchCredentials` + 显式知情同意后置位。

## 6. 前端面

- `frontend/settings.html` 第 6 个分类 “Bots”：Hermes 连接配置卡片（endpoint、env var 名、`connectionState`/`installId` 展示、`hermes_reconnect` 按钮；MVP 固定 `token_env`，不提供 auth 模式选择器——P0.8：gated 与非 gated 部署都走 `?token=`）、bot 卡片列表（仿 profiles 卡片 `settings.html:117-174`）、创建/编辑表单（name、SOUL 编辑、provider/model、toolPolicy、`reuseLaunchCredentials` 勾选**必须**附带拷贝范围说明的知情同意文本、botMode）、`last_error`/`provisionState` 展示 + `bot_provision_retry` 按钮、`ambiguous` 状态的“需人工确认”标识、归档/恢复。
- `frontend/chat.html`：侧栏按 bot 分组会话（`loadList` 分组先例 `chat.html:245-268`）+ “新会话”入口走 `create_bot_conversation`；canonical 会话标注“长聊”；发送前由前端生成 `requestId` 调 `bot_send`；bot 会话窗口监听 `bot-event` 并按 `convId`+`requestId` 过滤（仿 `ai-event` 过滤 `chat.html:334-357`）；历史走 `get_bot_history`，`partial` 行照常渲染。Approval/Clarify/ModelGuard 卡片为 bot 专属 UI（不污染现有 action/chat 确认流）。
- 归档 bot：会话入口禁用新建、历史只读打开；恢复即还原。

## 7. 测试契约（永久回归）

**断言原则**：公共契约测试断言**用户可见行为**（DTO 字段、状态机外显状态、事件流），不断言私有 helper、内部函数名或**具体的附带 ws 调用次序**（帧内容断言语义，不数帧序）。

**公共契约测试**（`#[cfg(test)]`，无网络，fixture `tests/fixtures/hermes-ws.js`——无模型 JSON-RPC over ws 夹具，仿 `pi-rpc.js`；自动化测试一律用 fixture ws + 隔离 APPDATA 目录，先例 `test-ui.cjs:8-13`）：

1. `bots`/`bot_conversations`/`hermes_connection` schema 幂等迁移（旧 db 无表 → 建表；重复 open 不炸）；`sessions`/`messages` schema 逐字节不变
2. 远端 profile 命名确定性：同 `bot_id` → 同 `remote_profile`
3. **所有权核对**：4062 +（P0 证实的）ui_meta 读面返回匹配 `owner_nonce`/`install_id` → 复用绑定；nonce 缺失/不匹配/installId 不符/**读面不回传 ui_meta** → `AmbiguousOwnership`，UI 可见、不静默接管；**create 响应丢失（标记未写前断连）→ ambiguous**；**create 竞态（第二名写入者读到异己标记）→ ambiguous**
4. provision 状态机：`applied.*=false`/`confirm_required` → `ProvisionFailed` + `last_error`，`bot_provision_retry` 按 `provision_spec` 续跑；**重启（重建 manager 读库）后 pending spec 仍可续跑**
5. 事件归属过滤：错 `conv_id`/旧 epoch 的帧被丢弃；turn 事件缺 `requestId`/`convId` 不得 emit
6. 审批 MVP 面：`always`/`session` choice 不被发出；`secret`/`sudo` 请求自动 deny/cancel；模型守卫走 `confirm_required` 响应 → `ModelGuardRequest` → `bot_confirm_model` 往返，`allow:true` 时重发带 `confirm_expensive_model`、`allow:false` 时该次配置放弃
7. `UnknownSendResult` reconcile：超时后**不自动重发**，`events.since` 查证后只分“证实已落地/未证实”两档，未证实也仅暴露未知态
8. 归档可逆、纯本地：不发出任何远端 archive/delete RPC（fixture 断言无 `session.archive` 帧语义）
9. `hermes_configure` 校验：非 loopback 明文 `ws://` 被拒；loopback/`wss://` 通过；env var 缺失 → `SetupRequired`
10. turn 完成判定（P0.5 判定式）：`message.complete.persisted_turn.user_row_id` 配对 submit 轮即 emit `TurnDone`；`persisted_turn` 缺失时**不**归因——记 `TurnStatus{status:"unknown"}` + `session.history` resync，绝不制造完成关联、绝不自动重发、绝不把别人的 turn 标成自己的（fixture 只回放已证实帧型：start/delta/tool.*/complete，不发明 settle 帧）；pending 本地 send 存在时 `bot_send` 拒 `SendBusy`；`get_bot_history` 返回 `partial` 行不丢

**Hermes 测试服务验收**（仅在**用户本人**显式批准共享远端写入后；用一次性 `s2ai-test-*` profile）：

11. 端到端：建 bot → canonical 两轮 → 重启 ws 连接 → `events.since` 补齐 → interrupt → 本地归档 → 远端 state.db 无变化（除预期 session 行）；实测事件帧型并回填 §4.3 判定式（若与 P0 结论冲突以实测为准并回报）
12. 记忆隔离：bot-A 写入事实，bot-B 查询不回显（内置 `memories/` 面）；partial 消息可见性实测
13. 并发：两 bot 同时 submit，事件不串

**UI 验收**（`tests/test-ui.cjs` CDP harness，隔离 APPDATA）：

14. 渲染检查：Bots tab 连接卡片与 bot 卡片、知情同意文本、创建/编辑表单、`ambiguous` 标识、归档恢复、bot 分组会话列表、approval/clarify/model-guard 卡片、错误横幅与重试按钮——截图+断言传回。

## 8. 风险与明确排除

| 风险 | 缓解 |
|---|---|
| `profiles.create` 后 best-effort 步骤静默失败 | §4.2 逐项验收 + 持久化 `provision_state`/`provision_spec` 可见重试；不自动回滚 |
| create 响应丢失/竞态导致误接管 | §2.3 owner nonce + installId 核对（P0.1 已证实 `profiles.list` 回传 ui_meta）；标记未确认一律 `ambiguous` 人工处理；**4062 永不直接等于“我的”** |
| `idempotency_key` 仅内存 | canonical 用 adopt-before-mint（`session.list{title}`），key 只是同进程去重 |
| `model.save_key` 对自定义 provider 未验证 | 只支持已知 slug；其他走 `reuseLaunchCredentials` 知情同意路径或显式报错 |
| `mirror_credentials` 误用为“安全的凭据复用” | §1 明示其为宽面 .env/auth 拷贝，仅显式知情同意后可选，默认 false |
| 凭据经明文远端传输 | §1.1 endpoint 校验：非 loopback 的明文 ws/http 直接拒绝 |
| 一轮跨多条 assistant 消息；事件关联与历史分页 | §4.3：`persisted_turn.user_row_id` 配对即终态；缺失归因保持 unknown + `session.history` resync（不制造关联、不自动重发）；每会话一笔未完结本地 send（`SendBusy` 拒第二笔）；历史走 `session.history` 全量+本地 row_id 截断；fixture 只回放已证实帧型 |
| 无 ws profile 删除 | MVP 不做远端删除；UI 只给本地归档 |
| bot turn 阻塞在无人应答的 approval/clarify | §4.4 fail-closed + MVP 卡片应答 |
| Hermes 行为是静态推断 | 全部契约标注证据性质；P0 只读协议证据任务先于 T0，测试服务验收（§7.11-13，需用户批准）是上线前硬门槛 |
| `session.create` 不落 DB（lazy row） | canonical 创建后立即 `session.title` 建行或首条 submit 落地，再 `session.list` 验证 |
| 文件级记忆隔离被误读为沙箱 | §1/§5 措辞约束：操作隔离，非安全边界 |
| 30 个已暂存的用户改动 | 本模块全部新文件 + 只在既定接缝点追加；不 commit/不动暂存区；暂存为 rename 的 frontend 文件允许工作区追加 bot 改动但保持原内容、永不替用户暂存 |
| token 凭据被吊销/过期 | P0.8：gated/非 gated 均走 `?token=`；providers 校验失败 → `AuthFailed`，提示重取 token；`?ticket=` 30s 单次非持久凭据，MVP 不用 |
| ui_meta 被当安全边界 | §2.3 明示其为可变 CAS 元数据：只做相关性核对，任何 `profiles.configure` 客户端均可改写 |
