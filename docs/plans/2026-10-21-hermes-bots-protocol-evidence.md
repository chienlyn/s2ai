# P0 — Hermes Bots 协议证据（源码只读核对）

日期：2026-10-21。核对者：P0 worker（Integration 路径，只读）。
**证据性质**：SSH `t14:~/.hermes/hermes-agent` 源码静态阅读，commit 已核实为
`bd0affe5e5f723579df8902852f5d0c47795f355`（`git rev-parse HEAD`，工作区无未提交改动）。
无任何 RPC/运行时验证、无写入、无暂存区改动。下文「行号」均指该 commit 的工作树行号。

---

## P0.1 — `profiles.list` 是否回传 `ui_meta` 原文 → **已证实：回传**

契约：`tui_gateway/contracts/profiles_vault_complete_foreign_subagents.py:151-170`
`ProfileRow` 含 `ui_meta_revisions: dict[str,int]`（:167）与 `ui_meta: dict[str,JsonValue] | None`（:168）；
`ProfilesListResult` 含 `install_id: str`（:182）。

实现：`tui_gateway/methods_profiles.py:281-302` —— `profiles.list` 对每行调
`_profile_ui_meta_fields(row, Path(str(p.path)))`（:296），其 `_read()`（:259-268）从
`profile.yaml` 读 `ui_meta` 与 `_ui_meta_revisions`，非空 dict 即原样回填（经 YAML→JSON
标量强制，`default=_yaml_scalar_to_json`）；`install_id` 经 `get_install_id()` 写入响应（:301-302）。

决定性摘录（`methods_profiles.py:260-268`）：

```python
raw_meta = _read_profile_yaml(profile_dir)
ui_meta, revisions = raw_meta.get("ui_meta"), raw_meta.get("_ui_meta_revisions")
fields = {"ui_meta_revisions": _try(lambda: _clean_revisions(revisions), {}) ...}
if isinstance(ui_meta, dict) and ui_meta:
    fields["ui_meta"] = json.loads(json.dumps(ui_meta, default=_yaml_scalar_to_json))
```

**结论**：`profiles.list` 每行回传 `ui_meta`（CAS 后 `ui_meta_revisions` 恒在）；
`ui_meta` 仅在非空 dict 时出现——写入 `s2ai` 标记后读面可用。**注意**：ui_meta 是
per-key 可变 CAS 字段（`_configure_ui_meta` `methods_profiles.py:599-650`），任何
`profiles.configure` 客户端均可改写；只作相关性核对，不是安全边界。

## P0.2 — `gateway.ready` 首帧字段全集 → **已证实：无 `install_id`**

`tui_gateway/ws.py:364-370`（`handle_ws` accept 后首帧，唯一 write）：

```python
{"jsonrpc": "2.0", "method": "event",
 "params": {"type": "gateway.ready", "payload": {
     "skin": skin_payload, "change_events": True, "heartbeat": True,
     "replay_epoch": replay_epoch()}}}
```

字段集 = `{skin, change_events, heartbeat, replay_epoch}`，**无 `install_id`**。
`install_id` 唯一来源 = `profiles.list` 响应（P0.1，`methods_profiles.py:302`）。
契约侧 `GatewayReadyPayload`（`contracts/events.py:51`）一致。

## P0.3 — `profiles.configure` 贵价模型守卫响应形态 → **已证实：同步 RPC 结果，非 server request**

实现：`tui_gateway/methods_profiles.py:653-672`（`_configure_model`）—

```python
if not is_truthy_value(params.get("confirm_expensive_model", False)):
    warn = _lazy("hermes_cli.model_selection_guards", "combined_selection_warning")
    confirm_message = _try(lambda: getattr(warn(model, provider=provider or None), "message", None), None)
if confirm_message is None:
    applied["model"] = _best_effort(lambda: _pin_profile_model(profile_dir, provider, model))
return confirm_message
```

响应拼装 `:402-408`：`{"ok":…, "applied":{…}, "confirm_required": True,
"confirm_message": <msg>}`——只在 `confirm_message is not None` 时附加，且**不写任何
model/provider**。重发同一请求附 `confirm_expensive_model:true` 即绕过守卫落 pin。

契约：`profiles_vault_complete_foreign_subagents.py:280`（`confirm_expensive_model`
参数）、`:306-311`（`confirm_required: bool|None`、`confirm_message: str|None`，
"mirrors ``config.set``"）。

**结论**：守卫是 `profiles.configure` 的**同步响应字段**，无远端 confirmation id、
非 `server→client` request 帧；往返 = 本地生成 `confirm_id` → UI 按 `confirm_message`
原文明示 → `allow:true` 时原请求重发 + `confirm_expensive_model:true`。

## P0.4 — `prompt.submit` 是否也走贵价模型守卫/其他同步 confirm → **已证实：否（模型守卫无）；仅有截断同意**

`prompt.submit` handler（`tui_gateway/methods_prompt.py:657-796`）全文无
`confirm_expensive_model`/`confirm_required` 分支；`_run_prompt_submit` 同样无。
唯一同步确认面是**截断同意**：`confirm_truncate` + `truncate_before_*` 锚
（`prompt_voice.py:29-45` 参数契约；`methods_prompt.py:326-335,634-637` 校验——
未带锚的截断参数报错 4029/4000 系，普通 submit 不得带 truncation）。

`prompt_turn.py:851` 的 `confirm_expensive_model=False` 是 **MoA one-shot 模型恢复**
的内部调用（session 内 `_apply_model_switch`，非 ws 应答面），与 `prompt.submit`
客户端路径无关。

**结论**：`prompt.submit` **不**触发贵价模型守卫；守卫只活在
`profiles.configure` 与 `config.set model` 两条配置路径。MVP 的 `bot_send` 无需
模型守卫往返；`bot_confirm_model` 仅服务 provision/edit 的 `profiles.configure`。
（截断同意属 rewind/edit 面，MVP 不发截断 submit，无需实现。）

## P0.5 — turn 完成判定式 → **已证实：存在 turn 生命周期事实，但无独立 "turn settle" 帧型；复合判定成立**

**已证实事实**（`tui_gateway/prompt_turn.py:1147-1240`，`_run_prompt_submit.run_body`）：

1. 一次被接受的 prompt 恰发一对端点帧：`message.start`（:1147，`muted` 时不发）
   → agent 运行 → `message.complete`（:1175，`_emit("message.complete", sid, payload)`，
   `payload` 来自 `_complete_turn_payload` :920）。`message.complete` 的
   `status` ∈ `{complete,error,interrupted}`（`events.py:138-144 TurnStatus`），
   `usage`/`failure_reason`/`error_surface`/`partial`/`persisted_turn` 均在 payload。
2. **`message.complete` 发出后**，线程才在 `finally` 块置 `session["running"]=False`（:1216）；
   `run()` 随后调 `_run_post_turn_followups`（:1239-1241）→ `_drain_queued_prompt`
   （`session_auto_continue.py:444`）把 `queued_prompt` 出队并**再发一对**
   `message.start`/`message.complete`。
3. 因此**一轮用户 turn ≠ 一次 message.complete**：排队消息在上一轮 complete 之后
   作为新 turn 对运行。每个被 dispatch 的 submit 恰好对应一对 start/complete；
   两个 turn 对不会并发交错（`running` 标志 + `history_lock` 串行化）。
4. `message.complete` payload 的 `persisted_turn`（`PersistedTurn`，
   `events.py:171-181`）携 `{row_ids, complete, user_row_id, final_assistant_row_id}`——
   `complete:true` 表示该 turn 的尾部行已全部落库，`user_row_id` 回填发起行。

**协议上不存在**独立 `turn.settle`/`turn.complete` 帧型；`contracts/events.py`
全部注册事件见 :93-580，无此类帧。

**判定式（已证实可实现的复合式）**：对每个 `bot_send` 跟踪其 `user_row_id`；
当收到 `message.complete` 且 `persisted_turn.user_row_id == 该轮 user_row_id`（或
该轮 drain 出的 turn 的 complete）时，该 turn 终态 = `status` 字段。
**风险（诚实标注，2026-10-21 安全修正后措辞）**：`persisted_turn` 在
compaction/redirect/部分写入下可为 `None` 或 `complete:false`（docstring
:172-176）。**跨重连/外部 dashboard 客户端/远端 queued 输入下，
`persisted_turn.user_row_id` 缺失 ⇒ 无法用行号强关联**——FIFO 顺序配对
在这些场景**不能安全归因**，故设计 §4.3 已改为保守契约：缺失归因保持
unknown + `session.history` 行号 resync，不制造完成关联、不自动重发；
MVP 每会话一笔未完结本地 send（pending 时拒 `SendBusy`）。同进程内
`running` 串行使"同连接、无外部干预"的 FIFO 观测成立，但它**不是**跨
重连/外部客户端的安全归属证据。（原文"只能按 FIFO 顺序配对/兜底"的
表述按上述修正阅读。）

## P0.6 — turn 事件↔request 关联 → **已证实：关联键 = `session_id`（帧级）+ `persisted_turn.user_row_id`（turn 终帧）；无逐帧 request id**

帧封装：`tui_gateway/server.py:693-695` —— 每个 event 帧
`params = {"type":<ev>, "session_id":<sid>, "seq":<n>(由 _stamp_event), "payload":{…}}`；
`_stamp_event`（`event_replay.py:52-95`）加 per-session 单调 `seq`。
**所有 turn 级事件（delta/tool.*/status/complete）都以 `session_id` 归属**，不携带
发起 `prompt.submit` 的 RPC id 或 turn id。

turn 级关联键：仅 `message.complete.persisted_turn`（`events.py:184-203`）携
`user_row_id`/`row_ids`/`final_assistant_row_id`；`prompt.submit` 结果返回
`user_row_id`（`prompt_voice.py:70`；"Absent on queued/steered/redirected inputs"）。
**queued/steered/redirected 的 submit 不回 `user_row_id`**（`session_auto_continue.py:443`
`_handle_busy_submit` 仅回 `{status:"queued"}`；drain 时新 turn 的 complete 才回填
`persisted_turn`）。

**disconnect 未知-send 语义**：`session.events.since`（`methods_session.py:2599-2614`）
回放 `{events[], latest_seq, truncated, epoch, open_requests}`；事件环为
per-session 有界 FIFO（`_REPLAY_BUFFER_MAX=512` 帧 / 4MiB / 进程 64MiB / 64 sessions，
`event_replay.py:24-36`），evict 后 `truncated:true` → 客户端须 `session.resume`
重取 snapshot 而非信任带洞 replay。**bounded 重放不能证缺**——断连时 submit 是否落地
只能查 transcript（`session.history` 的 `row_id`s / `user_row_id`），不能靠
events.since 反向证明。

**结论**：适配层归属键 = `(connection_epoch, profile, session_id, seq)` +
终帧 `persisted_turn.user_row_id` 配对 submit 轮；queued submit 的轮归属在 drain 的
complete 帧解析。设计 §4.3 的四元组校验保留，但 `request_id` 是**本地生成**的关联键
（调用方预生成），远端帧不含它——远端关联靠 `user_row_id`/`seq`/`session_id`。

## P0.7 — 历史读面与分页 → **已证实：transcript 权威 = `session.history`（无分页参数）+ `session.resume`/`session.create` 内联快照；`events.since` 是事件重放非历史**

- `session.history`（`contracts/sessions.py:483-492`；`methods_session.py:1993-2013`）：
  返回 `{count, messages: list[TranscriptMessage]}`，**无任何 limit/before/page 参数**；
  实现读 `db.get_messages_as_conversation(row_session, include_ancestors=True,
  include_row_ids=True)`——全量祖先+当前 lineage，每行 `row_id` 是 durable 锚。
  `TranscriptMessage`（`contracts/common.py:158-176`）：`role/text/content/tool_call_id/
  timestamp/row_id/display_kind/display_metadata/name/context/args/labels/reasoning`。
- `session.resume`/`session.create` 内联 `messages[]`（`LiveSessionSnapshot`，
  `sessions.py:73-97`；`omit_messages`/`defer_history`/`lazy` 可裁剪），`row_id` 同源。
- `session.events.since`（P0.6）= **事件帧重放**（`message.delta`/`tool.*`/`status.*`
  等流式帧），不是 transcript；用它读历史会丢非流式持久行（如 queued 用户行）且
  受 512 帧环限制。
- **`session.history` 无分页**：大 canonical 会话全量读回。`get_bot_history` 的
  `limit`/`before_seq` 不能由远端分页支撑——MVP 收缩为「`session.history` 全量拉取，
  本地按 `row_id` 倒序截断 `limit` 条」；`before_seq` 语义改为 `before_row_id`
  （durable row id 锚），或直接 MVP 只暴露「最近 N 条」。**设计 §3 `BotHistory` 的
  `before_seq` 字段应按此改写**（见 §1.5 回填）。

**结论**：usable history read = `session.history`（全量、带 row_id）；
分页 MVP 本地截断 + 以 `row_id` 为锚。**不支持**远端 `before_seq` 向前翻页。

## P0.8 — gated 部署 ticket 面 → **已证实：token 路（?token= 用户 session access token）在 gated 下可行；ticket 30s 单次不是持久凭据；MVP 可保留 token_env**

`_ws_auth_reason`（`hermes_cli/web_server_chat.py:247-362`）认证决策树：

- `auth_required=False`（loopback/desktop-owned 后端，`web_server.py:1159-1166`
  `should_require_auth`/`_desktop_loopback_auth_exempt`）：`?token=` 与进程内
  `_SESSION_TOKEN` 常量时间比较（:356-361）。
- `auth_required=True`（gated）：依次试 `?internal=`（进程内 cred，server-spawned
  专用，不可作外部凭据）→ `?ticket=`（`consume_ticket`，**30s TTL 单次使用**，
  `ws_tickets.py:18-62`；`POST /api/auth/ws-ticket` 需 `_require_session` cookie 会话，
  `routes.py:485-494`——非 token 路线，外部 headless 客户端拿不到）→ `?token=`
  （**经 `_verify_access_token` 走 dashboard auth session providers 校验**，
  `web_server_chat.py:325-352`；"a token-mode Remote desktop connection bakes its
  stored session token into the WS URL"）。

**结论**：gated 下 `?token=` 持**用户 session access token** 是唯一可用的长期凭据
（与 REST bearer 同一 `verify_session` seam）；`?ticket=` 单次 30s 不可作持久凭据，
且换发端点要求已认证 cookie session（MVP 无）。`?internal=` 禁用作外部凭据。
**MVP `token_env` 模式对 gated 与非 gated 均成立**——token 语义不同（gated: dashboard
session access token；非 gated: `_SESSION_TOKEN`），但都是 env var 持有的可复用
token。**重连过期语义**：session access token 若被 providers 判过期/吊销 → 下次
`?token=` 校验失败（4401），客户端需重取新 token——token 不是静态一次性票据，
是 providers 校验的会话凭据；文档不承诺"永久有效"，重连失败按 `AuthFailed` 落地。
**gated 部署不要求 ticket**：MVP 文案应改为「token_env 对两种部署均有效；token 取自
dashboard session access token（gated）或服务进程 `_SESSION_TOKEN`（非 gated）」，
而非「gated 未解决」。

## P0.9 — `config.set{key:"approvals.mode"}` 合法值与作用域 → **已证实：manual|smart|off；`@_profile_scoped`；唯一审批模式通道**

`tui_gateway/methods_config_set.py:345` —
`"approvals.mode": (_word, _APPROVAL_MODES, "unknown approval mode: {value}; pick one of
manual|smart|off", λw: _write_config_key("approvals.mode", w) …)`；
`_APPROVAL_MODES = frozenset({"manual","smart","off"})`（`server.py:1877`）。
`config.set` handler 带 `@_profile_scoped`（`methods_config_set.py:490-491`）→
带 `profile` 参数的调用在 `_session_profile_runtime_scope` 内运行，写该 profile 的
`config.yaml`（`server.py:592` `_profile_scoped`）。

**结论**：合法值 = `manual|smart|off`（**无 `yolo` 字面值**——`yolo` 是另一个
config key `_set_yolo`，`scope="session"` 只翻 session 旗、`scope="global"` 翻
`approvals.mode` off↔manual 二进制；`approvals.mode` 本身仅三值）。**profile 作用域
成立**（`@_profile_scoped` + `profile` param）。它是审批模式唯一已验证通道：
`profiles.configure` 契约无 approvals 分节。MVP 固定 `manual`（不发 yolo），
写法 = `config.set{profile:<bot>, key:"approvals.mode", value:"manual"}`。

---

## 汇总（9/9 闭环）

| # | 结论 | 对设计的影响 |
|---|---|---|
| P0.1 | `profiles.list` 回传 `ui_meta` + `install_id` | §2.3 ownership readback 可用；`ui_meta` 仅相关性核对（可变 CAS） |
| P0.2 | `gateway.ready` = `{skin,change_events,heartbeat,replay_epoch}`，无 install_id | §4.1 连接图正确；install_id 经 `profiles.list` |
| P0.3 | `confirm_required`/`confirm_message` 同步字段；resend + `confirm_expensive_model:true` | §3 模型守卫往返形态正确（本地 confirm_id） |
| P0.4 | `prompt.submit` 无模型守卫；仅截断同意 | `bot_send` 无需守卫；`bot_confirm_model` 仅服务 configure |
| P0.5 | 无独立 settle 帧；`message.complete` 对每 dispatch 恰一次，`persisted_turn.user_row_id` 强关联；缺失→unknown+resync（安全修正：无 FIFO 归因） | §4.3 判定式可落地；queued submit 的轮归属在 drain complete |
| P0.7 | `session.history` 全量带 row_id 无分页；`events.since` 是事件重放非历史 | `get_bot_history` 改全量拉取+本地截断；`before_seq`→`before_row_id` 或砍 |
| P0.8 | gated 下 `?token=` session access token 可行；ticket 30s 单次非持久；token_env 双部署有效 | §1.1 `token_env` 为 MVP 唯一模式（措辞修正：非「gated 未解决」） |
| P0.9 | `approvals.mode` ∈ manual\|smart\|off；`@_profile_scoped`；唯一通道 | §4.4 写法固定 `config.set{profile,key:"approvals.mode",value:"manual"}` |

**遗留 blocker**：无阻塞性 blocker。两处如实收窄（经安全修正）：
(a) P0.5 `persisted_turn` 在部分写入/compaction 下可缺 → **已证实的**归属以
`user_row_id` 配对为准；缺失时**不做** FIFO 归因——记 unknown + `session.history`
行号 resync，不制造完成关联、不自动重发、绝不把外部 turn 标成自己的；MVP
每会话一笔未完结本地 send（设计 §4.3）；
(b) P0.7 历史无远端分页 → `BotHistory.before_seq` 改 `before_row_id`（durable 锚）
或 MVP 仅「最近 N 条」。

**T0 可派发**：是——9 条全部有行号结论，两条收窄已明确改法。
