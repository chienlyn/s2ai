# Select2AI Hermes Bots 模块 — 实现计划

日期：2026-10-21。设计依据：`docs/plans/2026-10-21-hermes-bots-design.md`（契约与状态机以该文为准，本文不重复论证）。
约束：协调者是纯编排者；**所有共享源码编辑归 Integration/Core worker 一人**；现存 30 个已暂存改动是用户的——全程不 commit、不改暂存区、暂存项逐字节保留；不新建 worktree（worktree 不继承暂存改动），本计划全部在同一工作区以不相交写入完成。

**前端写入特例**：frontend 文件已暂存为 rename（`dist/*` → `frontend/*`）。Frontend worker 可在这些文件的工作区追加 bot 作用域改动——**保留既有内容、只增不改无关行、永远不替用户暂存**（不 `git add`），暂存索引条目保持逐字节不变。

## 0. 阶段总览（DAG）

```text
P0 (协议证据只读任务, Integration worker —— 见 §1.5)
  └──> T0 (Contract/Core seam, Integration worker)
         ├──> T1 (Hermes transport, Backend worker)
         ├──> T2 (Bots UI, Frontend worker)
         │
         T1 + T2 ──> T3 (集成 + fixture 回归, Integration worker)
                        ├──> T4 (Hermes 测试服务验收 —— 需用户显式批准)
                        └──> T5 (UI 渲染检查, verifier)
```

P0 是**硬前置**：它把设计文档中标注「未验证/P0 gate」的协议假设逐条转成已证实/已证伪结论。T0 的 DTO 冻结依赖 P0 结论（`BotToolPolicy` 字段、ownership 读面、turn 判定式、auth 模式），**P0 缺口未全部解决前 T0 不得开始，实现整体不得开始**。

T0 是单一接缝产出点：DTO（`BotCreate`/`BotPatch`/`BotRow`/`BotEvent`/`BotError` 等 serde 类型）+ `SessionStore` bots API + 三表迁移以最终形态落盘并编译通过；**`HermesManager` 的 API 面只在文档中冻结**（`hermes.rs` 顶部 doc 注释签名块或本计划 §2），T0 **不创建** manager 结构体/方法——没有可调用的桩，就没有 `Err("unimplemented")`/`unimplemented!()`/`panic!` 生产代码。T0 在 `main.rs` 仅加 `mod hermes;`；`AppState.hermes` 字段、manager 实例化、`invoke_handler!` bot 命令注册全部延到 T3。


## 1. 文件所有权（写入面唯一者）

| Worker | 独占写入 | 只读 |
|---|---|---|
| **Integration/Core**（一人） | `src-tauri/src/main.rs`（`mod hermes;`——T0 仅声明；`AppState.hermes` 字段 + `invoke_handler!` 追加 + `bots-changed` emit 挂接**仅 T3 做**）、`src-tauri/src/hermes.rs` **T0 段**（文件头 doc 签名块 + `BotEvent`/`BotError`/`ConnectionState`/DTO `pub` 定义；manager 结构体/impl 归 Backend）、`src-tauri/src/session.rs`（`bots`/`bot_conversations`/`hermes_connection` 表 + 迁移 + `BotRow`/`BotConversation`/`HermesConnectionConfig`/`SessionStore::{list_bots,create_bot,update_bot_row,archive_bot,list_bot_conversations,upsert_bot_conversation,get_connection,set_connection}`）、`src-tauri/capabilities/default.json`（若需）、`docs/plans/*` | 全部 |
| **Backend** | `src-tauri/src/hermes.rs` 的 **manager 实现**（T1 建立 `HermesManager`/`HermesConfig` 结构体与 impl；T0 的 DTO/enum/doc 签名块由 Integration 落，Backend 不改签名）、`tests/fixtures/hermes-ws.js`、**`src-tauri/Cargo.toml`/`Cargo.lock` 的唯一 owner**（`tokio-tungstenite` 等 ws 依赖仅此人加，其他人不许碰这两个文件） | `pi.rs`（`Request`/`Job`/`reserve`/`cancelled` 复用模式）、`opencode.rs`（参照）、`session.rs` 公开 API |
| **Frontend** | `frontend/settings.html`、`frontend/chat.html`、`frontend/bots*.js`（可选）的工作区 bot 改动、`tests/test-ui.cjs` 新增 bot 段——**不改无关行、不 `git add`** | IPC 签名以 T0 冻结版为准 |
| **Verifier** | 无源码写入；跑 `cargo test`、`tests/test-ui.cjs`、验收记录 | 全部 |

冲突规则：T0 冻结的是**数据契约 + manager API 签名文档**（`hermes.rs` 顶部 doc 签名块），不是可调用方法体——签名文档只写 `pub fn name(args) -> Ret` 列表与语义注释；`HermesManager` 结构体与 impl 在 T1 由 Backend 一次性建立。DTO/表结构改动 → 回报协调者走契约变更，不静默改。


## 1.5 P0 — 协议证据任务（Integration worker，只读，先于一切实现）— **已完成 2026-10-21**

**结论文档**：`docs/plans/2026-10-21-hermes-bots-protocol-evidence.md`（9/9 闭环，含行号）。下表为核对项原表，结论已落地；**两条收窄（经安全修正）**：(a) `persisted_turn` 可缺 → **已证实的**归属以 `user_row_id` 配对为准；缺失时**不做** FIFO 归因——记 unknown + `session.history` resync，不制造完成关联、不自动重发；MVP 每会话一笔未完结本地 send（见设计 §4.3）；(b) 历史无远端分页 → `before_seq` 改 `before_row_id` 或 MVP 仅「最近 N 条」。

逐条核对项（每条附验收字段）：

| # | 待证假设 | 核对源（commit `bd0affe`） | 验收字段 |
|---|---|---|---|
| P0.1 | `profiles.list` 响应是否回传 `ui_meta` 原文（§2.3 所有权标记回读面的唯一候选） | `tui_gateway/contracts/profiles_vault_complete_foreign_subagents.py:139-165`；`tui_gateway/methods_profiles.py` list 实现 | 「回传 `ui_meta`」或「不回传」+ 确切字段路径；不回传 → ownership readback 为未解决 blocker，§2.3/§4.2 重写为人工核对流程 |
| P0.2 | `gateway.ready` 首帧字段全集（确认无 `install_id`） | `tui_gateway/ws.py:364-370` | 字段清单；`install_id` 来源唯一为 `profiles.list`（P0.1 一并核实该字段名） |
| P0.3 | `profiles.configure` 贵价模型守卫的确切响应形态 | `tui_gateway/methods_profiles.py:599-744`；`contracts/profiles_vault_complete_foreign_subagents.py:211-243` | `confirm_required`/`confirm_message` 字段名与类型；`confirm_expensive_model` 参数名；确认非 server request、无远端 confirm id |
| P0.4 | `prompt.submit` 是否也走贵价模型守卫/其他同步 confirm | `tui_gateway/contracts/prompt_voice.py:26-78`；`methods_prompt*.py` submit 路径 | 「是/否」+ 若是，字段名同上 |
| P0.5 | turn 完成判定：是否存在独立 settle/turn-complete 事件帧；`message.complete` 与一轮的边界 | `tui_gateway/contracts/events.py`；`agent/` turn 生命周期发帧点 | 已证实判定式（帧型+字段），或「无独立 settle」→ 落复合判定式定义（`message.complete` + `open_requests`/`pending seq` 为空）并标注证据行 |
| P0.6 | turn 事件↔request 关联：事件帧是否携带可关联 `prompt.submit` 的标识（row id/turn id/request id） | `tui_gateway/contracts/events.py`；`prompt_voice.py:26-78` 返回字段 | 关联键名（如 `user_row_id`/turn_id）在哪些事件帧出现；缺关联键 → §4.3 归属规则重写 |
| P0.7 | `session.events.since` 分页语义：`last_seen`/`truncated`/`epoch` 边界与历史深度 | `tui_gateway/contracts/sessions.py:716-729`；`methods_session.py` events 实现 | `get_bot_history` 的 `limit`/`before_seq` 能否由该面支撑；不行 → 历史 API 收缩为「最近 N 条，无向前翻页」 |
| P0.8 | gated 部署 ticket 面：`POST /api/auth/ws-ticket` 换发的认证前置与 ws session 刷新语义（30s 单次票据能否支撑长连接/重连） | `hermes_cli/dashboard_auth/ws_tickets.py`；`web_server_chat.py:374`；`middleware.py:153` | 「ticket_env 可行/不可行」结论；不可行 → 设计固定 `token_env`（当前默认值）为 MVP 唯一模式，gated 支持移除出 MVP |
| P0.9 | `config.set{key:"approvals.mode"}` 的合法值与 profile 作用域语义 | `tui_gateway/methods_config_set.py:266-490`；`contracts/config_free_tier_control.py:63-95` | `manual`/`yolo` 值清单；是否 `@_profile_scoped`；确认它是审批模式唯一已验证通道 |

出口判据：**已满足**——9 条全部有「已证实+行号」结论（见 `docs/plans/2026-10-21-hermes-bots-protocol-evidence.md` 汇总表）。**T0 可派发**。

## 2. T0 — Contract/Core seam（Integration worker，先行）

交付（一次落地，worker A/B 只读消费）：

1. `session.rs`：`CREATE TABLE bots`/`bot_conversations`/`hermes_connection`（设计 §2.1-2.2 原文 SQL）+ `PRAGMA table_info` 幂等检查模式照搬 `session.rs:102-120`；`BotRow`/`BotConversation`/`HermesConnectionConfig`/`BotToolPolicy`/`BotCreate`/`BotPatch`/`BotHistoryEntry`/`BotDescribe` serde `camelCase`。
2. `hermes.rs`：T0 只落**文件头 doc 签名块**——用 rust doc 注释冻结 `HermesConfig{endpoint_url, auth_mode, env_var_name}` 与 `HermesManager::{new,configure,status,reconnect,describe,provision,provision_retry,confirm_model,set_provider_key,list_conversations,create_conversation,open_conversation,history,send,stop,close_conversation,delete_conversation,answer_approval,answer_clarify}` 的 `pub fn` 签名列表（含 SessionStore 短锁纪律：绝不持 `MutexGuard` 过 `.await`、绝不永久占用 `AppState.sessions`——短锁取值即释、再 await）+ `enum BotEvent`（含 `ModelGuardRequest{confirm_id,confirm_message}`）+ `enum BotError`（含 `EndpointInvalid`/`AmbiguousOwnership`/`SendBusy`）+ `ConnectionState` 的枚举成员清单；**`BotEvent`/`BotError`/`ConnectionState`/DTO 可直接落为真实 `pub enum`/`pub struct`（纯数据类型，可编译）**；**`HermesManager` 结构体与 `impl` 块不创建**——T1 由 Backend 一次性建立（没有方法体 = 没有 `unimplemented!()`/`Err` 桩）。`set_provider_key(bot_id, slug, api_key)` 对应 `bot_set_provider_key` IPC（api_key 仅入参瞬时，永不入 DTO/事件/db/spec/log）。
3. `main.rs`：仅 `mod hermes;` 声明（**不**加 `AppState.hermes` 字段——T0 无 manager 类型可实例化；`AppState` 字段与 `invoke_handler!` bot 命令注册均延到 T3）。
4. fixture `tests/fixtures/hermes-ws.js` 骨架由 Backend 拥有，但 **T0 冻结其协议**：**JSON 帧 over WebSocket——每条 ws 消息即一完整 JSON-RPC 2.0 帧**（不是按行分隔的 stdio）；`gateway.ready` 首帧（字段以 P0.2 为准，**不含 install_id**）；`event`/`server-request`/`result` 三类帧；turn 完成按 P0.5 结论回放已证实帧型——**fixture 是协议回放器，不是协议权威，不得发明 settle 帧**。

验收：`cargo build` 通过（无对未实现方法的调用——挂接在 T3）、`cargo test` 现有套件全绿、schema 迁移单测（旧 db 打开 → 三表出现，`sessions`/`messages` schema 不变）。

## 3. T1 — Hermes transport（Backend worker）

`hermes.rs` 内部结构（单文件内分段，避免过度抽象）：

```text
HermesManager
├── conn: WsConn              // 每连接一个读任务 + 写 mpsc；MVP 仅 ?token= auth（P0.8：gated/非 gated 均有效）
├── dispatch: HashMap<rpc_id, oneshot>          // 出站 RPC 配对
├── server_reqs: HashMap<hermes_request_id, ServerReq>   // 入站 clarify/approval 等（贵价守卫非此面——同步响应，单独 pending map）
├── convs: HashMap<conv_id, ConvState>          // runtime_session_id, seq 水位, epoch
└── bots 表句柄（经 SessionStore 方法，不裸写 SQL）
```

实现要点（全部对应设计 §1.1/§4 状态机）：

- ws 客户端：tokio-tungstenite（**Cargo.toml/Cargo.lock 由 Backend 独占添加**）；`gateway.ping` 心跳内联应答（`ws.py:412`）；`gateway.ready` 的 `replay_epoch` 变化 → 全量 rehydrate 所有 `convs`；ready 后 `profiles.list` 读回 `install_id` 更新连接行。
- 连接配置：`configure` 先跑 §1.1 endpoint 校验（非 loopback 明文 `ws://`/`http://` → `EndpointInvalid`），再写 `hermes_connection` 行；`reconnect`/重启自动连按设计 §4.1。
- RPC：`call(method, params)` → oneshot；`-32601`→`Unsupported`；`4000/406x`→`Validation`；连接失败→`AuthFailed`/`Unavailable`。
- provision：`provision(bot_id)` 按设计 §4.2 五步；每步结果写 `provision_state`/`provision_spec`/`last_error`；**4062 → 经 `profiles.list`（P0.1 证实回传 `ui_meta`）核对 owner_nonce + install_id，双过才接管，否则 `AmbiguousOwnership`**——绝不按名字/SOUL/model 相似度自动 adopt；create 响应丢失（标记未写/未确认）→ `ambiguous`；重启后 `provision_retry` 从持久 spec 续跑。
- 会话解析：`open_conversation(canonical)` = `session.list{title:"Bot Chat",include_hidden:true}` → miss 则 `session.create{hidden:true, idempotency_key}` + `session.title` 落行 + `session.list` 复核；hit 则 `session.resume{lazy:true,inline_images:false}`。`create_conversation`/`history` 独立实现，history 原样返回 partial 行。
- 发送：`send` 接收调用方预生成的 `requestId`；`prompt.submit`；超时/断连 → `UnknownSendResult` → `session.events.since` reconcile（查 `persisted_turn.user_row_id`/`row_ids` 或 `session.history` 行号），结果只分「证实已落地/未证实」，**未证实绝不自动重发**（bounded 重放不能证缺——设计 §4.3 无 exactly-once）。turn 完成按 P0.5 判定式：该轮 `message.complete.persisted_turn.user_row_id` 配对即 emit `TurnDone`；`persisted_turn` 缺失**不归因**——`TurnStatus{status:"unknown"}` + `session.history` resync。MVP 每会话同时只允许一笔未完结本地 send（pending 时新 send 拒 `SendBusy`）；queued/steered/redirected 只记观测状态，不假装完成。
- server→client：`clarify`→emit `ClarifyRequest` + 等 `bot_clarify_respond`（超时→cancel-all）；`approval`→`ApprovalRequest`（choices 过滤为 once/deny）；贵价模型守卫是 `profiles.configure` 的**同步响应** `confirm_required`/`confirm_message`（非 server request，无远端 id）→ `ModelGuardRequest{本地 confirm_id}` + 等 `bot_confirm_model`，`allow:true` 重发原请求带 `confirm_expensive_model:true`（默认拒绝）；其余（`sudo`/`secret`/`vault.*`/`terminal.*`/`preview.*`/`window.*`/`tour`）→ 自动 `request.answer` 取消 + `TurnStatus{status:"unsupported-request"}`。
- 事件：emit 前四元组校验 `(conn_epoch, profile, runtime_sid, request_id)`；所有 turn 事件必带 `conv_id`+`request_id`；serde `BotEvent` 序列化进 `app.emit("bot-event", …)`；`BotsChanged`/`ConversationsChanged` 在 bots/bot_conversations 写后 emit。
- 凭据：`HermesConfig` 只含 env var 名，secret 值读入后 `secrecy`-式包装（无新依赖则手写 `Debug` 脱敏 struct）；日志帧对 `api_key|token|ticket|password` 键白名单脱敏；`model.save_key` 值只过 ws，不落表。
- 任务取消：ws 读任务/挂起请求按 `pi::Request`/`pi::Job` 的取消模式照抄（`pi.rs:69-76`）。**注意**：Pi `Job`/`kill_on_drop` 的“杀掉子进程”语义**不适用**远端 agent——远端 turn 不是本地进程，`bot_stop` 只发 `session.interrupt`，manager Drop 只 abort 本地 ws 读任务，**绝不**对远端 profile/session 做任何 kill 语义操作。

fixture `tests/fixtures/hermes-ws.js`：node ws server 脚本——`profiles.create/configure/describe/list`（可模拟 4062、owner 标记缺失/不匹配、`profiles.list` 回传 `install_id`/`ui_meta`，P0.1/P0.2 已证实）、`session.list/create/resume/title`、`session.history`（全量 TranscriptMessage，无分页）、`prompt.submit`（回 `streaming` + 推 `message.delta`/`message.complete`；busy 时回 `queued`/`steered`/`redirected`，**queued 不回 `user_row_id`**——P0.6）、turn 终帧 `message.complete` 携 `persisted_turn{row_ids,complete,user_row_id}`（可注入 `persisted_turn:null` 场景验证「缺失不归因→unknown + resync」保守路径）、`session.events.since`（`last_seen`→`{events,latest_seq,truncated,epoch,open_requests}`）、`session.interrupt/close`、`session.delete`、`approval`/`clarify` 注入、`configure` 的 `confirm_required` 响应注入、不支持请求注入、`gateway.ready{skin,change_events,heartbeat,replay_epoch}`（无 install_id）。无模型、确定性、可脚本化故障（断连、epoch 翻转、`truncated`、create 响应丢失、创建竞态）。

验收：`cargo test` 含设计 §7 用例 1-10（fixture 驱动）；断言限用户可见行为（DTO/状态/事件），不数私有 helper 与附带 ws 帧序。

## 4. T2 — Frontend（前端 worker）

1. `settings.html`：第 6 tab “Bots”（`tabs` 数组第 41-47 行区）。**连接卡片**先行：endpoint URL、env var 名输入、`connectionState`/`installId` 展示、`hermes_configure`/`hermes_reconnect` 按钮、端点校验错误内联提示——**MVP 无 auth 模式选择器，固定 `token_env`**（P0.8：gated 与非 gated 都走 `?token=`）。然后 bot 卡片列表 + 创建/编辑表单；字段：`name`、`soul`（textarea）、`provider`/`model`、`toolPolicy`（`disabledSkills`/`enabledToolsets`/`enabledMcpServers` 三字段，`approvals.mode` 不暴露）、`reuseLaunchCredentials`（勾选旁附**知情同意**文本：“将把 launch profile 的 .env/auth.json 整体复制给该 bot”）、`botMode`；`provisionState`/`lastError` 横幅 + 重试按钮（`bot_provision_retry`）；`ambiguous` 状态显示“需人工确认”徽标；归档/恢复按钮。凭据输入控件随提交即清空本地状态（设计 §5：不返回/不持久化/不日志）。
2. `chat.html`：侧栏会话分组加 bot 组（`loadList` 分组模式 `chat.html:242-271`）+ 每 bot “新会话”入口（`create_bot_conversation`）；bot 会话窗口打开走 `open_bot_conversation` → 前端生成 `requestId` → `bot_send`；历史经 `get_bot_history`，`partial` 行照常渲染；事件监听 `bot-event` 按 `convId`+`requestId` 过滤（仿 `chat.html:334-357`）；`TurnDelta`/`TurnDone` 渲染复用现有 markdown 流式路径但**不**写 `sessions` 表（transcript 归 Hermes，本地只缓存当前视图；partial 可见性以远端为准）。
3. approval/clarify/model-guard 卡片：bot 会话内内嵌，`bot_approval_respond`/`bot_clarify_respond`/`bot_confirm_model`（confirm_id 为本地 id，卡片显示远端 `confirmMessage` 原文）；unsupported 请求显示一次性提示条。
4. `tauri.conf.json` 不动：复用 chat 窗口，无新窗口标签。
5. `tests/test-ui.cjs`：新增 bot 段——fixture ws URL 注入 + 隔离 APPDATA（`:8-13` 先例）→ 建 bot → 发消息 → 断言渲染；归档恢复；approval/model-guard 卡片 once/deny 与 confirm/deny；`ambiguous` 徽标；**断言无 `session.archive` 语义帧发出**。

验收：`scripts/build.cjs` 打包通过（`fs.cpSync` 自动收新文件）；test-ui bot 段全绿；现 alpha17-23 段回归。

## 5. T3 — 集成（Integration worker，唯一挂接者）

- T1 完成后由 Integration worker **唯一**在 `main.rs` 落 `invoke_handler!` 全部 bot 命令（薄壳：锁 `AppState`、调 `hermes::` 方法、失败转 `BotError` JSON）、`AppState.hermes` 初始化、`bots-changed` emit——Backend/Frontend 均不写 `main.rs`。
- Backend/Frontend 产物合并、修 `main.rs` 挂接遗漏、全仓 `cargo test` + `tests/test-ui.cjs` 完整跑。
- 检查既有后端零回归：`chat_send` 四后端分发（`main.rs:807-885`）字节级未改——bot 走新命令不进入该分支。
- 确认 `git status` 中 30 个用户暂存项**索引条目逐字节保留**（`git diff --cached` 不动）；frontend rename 文件的工作区 bot 改动属 Frontend worker 产出，不得被误 `git add`；diff 中不得出现其他用户文件的修改。

**T3 现状（2026-10-21，main wiring 已落）**：`AppState.sessions` 已 Arc 化为 `hermes::SharedSessions`（`Arc<Mutex<Option<SessionStore>>>`，全仓仅一处 DB 句柄）；`HermesManager<Wry>` 作为独立 Tauri state 管理（未加 `AppState.hermes` 字段——等价且更简）；21 个薄命令注册于 `invoke_handler!`，命令名/camelCase 参数键与 frontend 实际 invoke 逐一核对；`create_bot` 调 `provision("", input)`——`_bot_id` 为保留缝、行 id 由 manager 内部生成，不产生重复行。`cargo check`/`cargo test`（53 过 0 败）/`cargo build` 全绿。待办：T2 settle 后合并跑 `tests/test-ui.cjs` + `npm run build`；WebView2 真机验收属 T5。

## 6. T4 — Hermes 测试服务验收（**门槛**：**用户本人**显式批准共享远端写入后才执行——协调者批准不替代用户批准）

- 目标：用户显式配置的 Hermes dashboard 测试实例；只用 `s2ai-bot-*`/`s2ai-test-*` 前缀 profile；不碰 `default` 与既有 profile；验收后**手动**列出产物，REST DELETE 仅在批准范围内执行。
- 执行设计 §7 用例 11-13；实测 turn 完成帧型验证 P0.5 结论（若实测与 P0.5 不符 → 回填设计与 fixture 判定式后回报）；产出验收记录附于本计划目录（`docs/plans/2026-10-21-hermes-bots-acceptance.md`，执行时生成）。
- 未批准：交付停在 T3 + fixture 证据，UI 上服务状态为 `setup-required`。

## 7. T5 — UI 渲染检查（Verifier）

- CDP 驱动真实 WebView2（`test-ui.cjs` harness，隔离 APPDATA）：连接卡片、Bots tab、创建表单+知情同意文本、会话分组、canonical 标记、approval/clarify/model-guard 卡片、`ambiguous` 标识、错误横幅——每面截图存档 + DOM 断言；结果写验收记录。

## 8. 任务分派摘要

| 阶段 | 执行者 | 前置 | 出口判据 |
|---|---|---|---|
| P0 | Integration worker | —（纯只读源码核对） | §1.5 九条全闭环：已证实+行号 或 已证伪→设计已改 |
| T0 | Integration worker | **P0 全部关闭** | build 绿 + 迁移测试 + IPC 签名/schema/DTO 冻结 |
| T1 | Backend worker | T0 | `cargo test` 设计 §7 用例 1-10 全绿 |
| T2 | Frontend worker | T0 | build.cjs 通过 + test-ui bot 段绿 |
| T3 | Integration worker | T1+T2 | main.rs 挂接完成 + 全套件回归 + 暂存区未动 |
| T4 | Backend worker + Integration | T3 + **用户**显式批准 | 设计 §7 用例 11-13 记录 |

串行点只有 T0→{T1,T2} 与 T3 收敛；T4/T5 可并行。任何阶段发现 Hermes 行为与静态证据不符 → 记 `docs/plans/…acceptance.md` 偏差节并回报协调者，不静默改契约。
