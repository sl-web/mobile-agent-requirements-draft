# 移动端「对话式任务助理」系统实现方案

> 版本 v1.0 · 2026-12-02  
> 对应需求：`mobile-agent-requirements-draft.md` v0.1  
> 定位：从需求文档到可开发的技术方案，覆盖架构、数据模型、状态机、接口契约、执行端机制、移动端实现、安全实现、验收映射与落地排期。

---

## 0. 方案摘要（30 秒版）

系统由**三个进程 + 一条非对称通道**组成：

1. **App（审批台）**：React Native，无长连接，靠 Push 唤醒 + 快照拉取。
2. **控制面（真相源）**：Fastify + PostgreSQL，唯一持有状态机、事件日志、审批令牌签发权。
3. **执行端守护进程（手和脚）**：跑在用户电脑上，出向 WS 连控制面（自解 NAT），驱动 Claude Code headless 执行，用 PreToolUse hook 做动作级硬拦截。

三条不可动摇的架构红线：

| 红线                     | 实现方式                                                         |
| ---------------------- | ------------------------------------------------------------ |
| **状态只能有一个真源**          | 只有控制面能写 `tasks.state`；App 与执行端都是投影，客户端乐观更新必须被 `as_of_seq` 覆盖 |
| **审批必须绑定到具体动作**        | 不是"批准这个任务"，而是"批准 `sha256(动作描述)` 这一次，120 秒内有效，单次核销"           |
| **危险动作的拦截点在执行端，不在计划端** | 计划端只做定档；真正的 deny 发生在工具调用前的 hook 里，模型改不了                      |

这三条决定了后面所有设计。需求文档里"中继只转发密文"与"服务端是状态真相源"是冲突的，本文档 §2 给出明确解法。

---

## 1. 架构总览

```
┌─────────────────────────────┐
│   手机 App (React Native)    │
│  收件箱 / 任务 / 设置         │
└──────────┬──────────────────┘
           │ ① HTTPS REST（拉快照、提交决策）
           │ ② APNs / FCM（服务端单向推）
           ▼
┌──────────────────────────────────────────────┐
│           控制面 Control Plane                │
│  ┌────────────┬────────────┬──────────────┐  │
│  │ 任务编排    │ 状态机      │ 审批令牌签发  │  │
│  │ Orchestrator│ StateMachine│ ApprovalSvc  │  │
│  ├────────────┼────────────┼──────────────┤  │
│  │ 指令解析    │ 事件日志    │ 通知脱敏渲染  │  │
│  │ Planner     │ EventLog    │ Notifier     │  │
│  └────────────┴────────────┴──────────────┘  │
│         PostgreSQL 16 + Redis 7              │
│         对象存储（密文产物）                   │
└──────────┬───────────────────────────────────┘
           │ ③ 出向 WSS 长连接（执行端主动拨号）
           │    命令下发 / 心跳 / 里程碑事件
           ▼
┌──────────────────────────────────────────────┐
│        执行端 Daemon（用户电脑）               │
│  ┌────────────┬────────────┬──────────────┐  │
│  │ Supervisor │ PolicyEngine│ Checkpointer │  │
│  │ 进程守护    │ 策略引擎    │ 断点续跑      │  │
│  ├────────────┼────────────┼──────────────┤  │
│  │ Claude Code│ git worktree│ BudgetGuard  │  │
│  │ (headless) │ 隔离工作区   │ 预算守卫      │  │
│  └────────────┴────────────┴──────────────┘  │
│        项目目录白名单 + 本地密钥库             │
└──────────────────────────────────────────────┘
```

### 1.1 通道为什么是非对称的

需求 §5.4 明确"手机端不维持长连接"。据此：

| 通道        | 方向         | 技术                    | 理由                                           |
| --------- | ---------- | --------------------- | -------------------------------------------- |
| App ↔ 控制面 | App 主动拉    | HTTPS REST + 短轮询/前台重连 | 手机可能被系统杀、可能弱网、可能锁屏数小时                        |
| 控制面 → App | 服务端单推      | APNs / FCM            | 唯一能穿透锁屏的方式；不走自建长连接                           |
| 执行端 ↔ 控制面 | 执行端主动拨号，长连 | WSS                   | 执行端在 NAT 后无公网 IP（R2），只能出向连接；且执行端是常驻进程，长连成本可控 |

**关键推论**：一次"批准"的完整链路是 `App 提交决策 → 控制面改状态 → 控制面通过已有 WSS 唤醒执行端`。手机永远不直接和执行端通信，这让所有权限校验都收敛在控制面一处。

### 1.2 职责边界（谁不做什么）

| 能力         | App               | 控制面          | 执行端         |
| ---------- | ----------------- | ------------ | ----------- |
| 槽位解析、计划生成  | ✗                 | ✓            | ✗           |
| 风险定档（计划级）  | 只展示               | ✓            | 可再升级        |
| **危险动作拦截** | ✗                 | ✗（不可靠，模型可绕过） | **✓ 唯一可信点** |
| 状态写入       | ✗（只提交意图）          | **✓ 独占**     | ✗（只上报事件）    |
| 审批令牌签发     | ✗                 | **✓ 独占**     | 只校验与核销请求    |
| 生物识别验证     | **✓ 本地执行 + 签名断言** | 验签后签令牌       | ✗           |
| 文件/代码处理    | ✗                 | 只存密文         | **✓**       |

---

## 2. 需求内部的三处张力与消解

需求文档不是自洽的，开发前必须先定这三件事，否则会在第 3 周返工。

### 张力 1：中继只转发密文 vs 服务端是状态真相源

- 冲突点：§8.1 说"中继服务只转发密文"，§5.1 说"服务端状态为准"。若全部密文，控制面无法执行状态机、无法做超时扫描、无法生成脱敏通知。
- **解法：按数据敏感度分层，而不是全链路加密。**

| 数据类别        | 内容                                     | 控制面可见性   | 存储                                         |
| ----------- | -------------------------------------- | -------- | ------------------------------------------ |
| **元数据（明文）** | task_id、状态、风险等级、时间戳、步骤序号、槽位数、预算消耗、项目代号 | 明文可见     | PostgreSQL                                 |
| **指令文本**    | goal 原文、constraints                    | 明文（解析需要） | PostgreSQL，30 天后字段级脱敏                      |
| **产物（密文）**  | diff、文件内容、stdout 日志、截图                 | **不可见**  | 对象存储，客户端加密（X25519 + AES-GCM），密钥只在 App 与执行端 |
| **凭据**      | 项目 token、SSH key                       | 从不经过控制面  | 执行端本地 Keychain                             |

结论：控制面是"状态的真相源"，但**不是"内容的真相源"**。这条要在 PRD 里补一句话，避免后续被"端到端加密"这个词绑死。若客户/合规强制要求全密文，则控制面必须退化为纯信令转发，状态机下沉到执行端，代价是：无法做跨端一致快照、无法做服务端超时、App 换机拿不到历史 —— 不建议 P0 走这条路。

### 张力 2：通知即界面 vs P0 不做通知内决策

- 冲突点：§0 说"通知即界面，80% 交互在通知栏"，§12 把"通知内一键批准"划到 P1。
- **解法：P0 通知做"感知层"到位，动作层留接口。**
  - P0 通知携带：项目代号、任务一句话、状态、**深链**（点开直达计划卡，2 次点击内完成批准）。
  - P0 不做 inline action 按钮，但通知 payload 预留 `actions[]` 字段，`Notifier` 模块只填 `{type:'view', deepLink}`。P1 只需在 payload 里追加 `{type:'approve', decisionRef}` 并在 App 侧实现 `UNNotificationAction` 回调 → 复用同一套 `POST /decisions` 接口。
  - 这样 P1 的改造成本是"加一个 action 定义 + 一个深链处理"，不是重写通知模块。

### 张力 3：服务端状态为真 vs 乐观更新/离线队列

- 冲突点：§10.3 要求"操作乐观更新 + 失败回滚"，§5.1 要求"以服务端状态为准"。
- **解法：分层乐观。** 只对**幂等且可预测**的操作做乐观更新（如"已读"、"折叠/展开"、决策提交后的按钮置灰），**不对状态标签做乐观更新**。用户点了"批准"后，卡片进入 `submitting` 本地态（视觉是"提交中"，不是"已批准"），收到快照后才变 `plan_pending → queued`。这样 AC-04（断网重连状态 100% 一致）天然成立，因为客户端从未自行编造服务端状态。

---

## 3. 技术选型

| 层        | 选型                                                                                                                      | 理由                                                                                   | 备选与代价                                            |
| -------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------ |
| 移动端框架    | **React Native 0.76 + Expo SDK 52 + TypeScript**                                                                        | 一套代码双端；`expo-notifications` 抹平 APNs/FCM；`expo-local-authentication` 直接拿生物识别；单人开发效率最高 | Flutter：渲染更稳、长列表更顺，但推送/生物识别要自写平台通道，工期 +30%       |
| 服务端状态    | **Zustand（本地 UI 态）+ TanStack Query（服务端态）**                                                                              | 强制区分两类状态，避免"把服务端状态塞进 store 再手动同步"这个经典坑                                               | Redux Toolkit：样板代码多                              |
| 本地存储     | **MMKV（加密）+ expo-sqlite（outbox / 事件缓存）**                                                                                | MMKV 读快用于首屏缓存；SQLite 用于离线决策队列与事件游标                                                   | WatermelonDB：同步能力强但过重                            |
| 列表       | **FlashList**                                                                                                           | 100 条不丢帧（AC-10）                                                                      | FlatList：60fps 需大量调优                             |
| 控制面      | **Node 20 + Fastify + TypeScript**                                                                                      | 与执行端同语言同类型系统，事件 schema 可共享一个 `packages/protocol` 包，避免前后端 schema 漂移                   | NestJS（结构更重）、Go（性能过剩、类型共享难）                      |
| 数据库      | **PostgreSQL 16**                                                                                                       | 幂等唯一索引、`SELECT FOR UPDATE`、JSONB、事件表顺序写、审计哈希链                                        | MySQL（JSON 与部分索引弱）                               |
| 缓存/幂等    | **Redis 7**                                                                                                             | 决策幂等键 TTL、执行端在线状态、限流                                                                 | —                                                |
| 实时通道     | **ws（执行端）+ APNs/FCM（手机）**                                                                                               | 见 §1.1                                                                               | MQTT：多一层 broker，无收益                              |
| 执行端      | **Node 20 + TS，systemd/launchd 托管**                                                                                     | 直接驱动 Claude Code CLI、能写 hook 脚本、与协议包共享类型                                             | Python：若后续要复用 LangGraph 编排可换，但 hook 与进程管理仍需 Node |
| Agent 执行 | **Claude Code headless**：`claude -p <prompt> --output-format stream-json --permission-mode default`，配 `PreToolUse` hook | 不依赖交互式 TUI 会话（R5），可被程序化驱动与中断                                                         | Agent SDK：封装更好但版本迭代快，P0 先用 CLI + 结构化 prompt      |
| 解析模型     | **DeepSeek-chat（JSON mode）**                                                                                            | 槽位抽取与计划生成是短输入短输出，成本低；国内可直连                                                           | GPT-4o-mini：延迟更低但要代理；本地 Qwen2.5-14B：满足"仅本地模型"开关  |
| 对象存储     | **COS/S3 兼容 + 客户端加密**                                                                                                   | 产物密文落库，控制面拿不到明文                                                                      | 直接存 DB：大于 5MB 就崩                                 |
| 部署       | **Docker Compose（腾讯云单机）**                                                                                               | 与现有习惯一致，P0 日活 <100 无需 K8s                                                            | —                                                |

### 3.1 仓库结构（monorepo）

```
mobile-agent/
├── packages/
│   ├── protocol/          # 唯一真相的 zod schema + TS 类型 + 状态机枚举
│   │   ├── src/task.ts        # TaskCard / Plan / Step / Decision
│   │   ├── src/events.ts      # 事件类型枚举与 payload 契约
│   │   └── src/state.ts       # 状态枚举 + 合法转移表（前后端共用）
│   └── crypto/            # 信封加密、动作摘要、令牌校验（App/执行端共用）
├── apps/
│   ├── control-plane/     # Fastify + PG + Redis
│   ├── executor/          # 守护进程 + 策略引擎 + hook
│   └── mobile/            # Expo RN
└── docs/
```

> `packages/protocol` 是整个方案的地基：状态转移表、事件 schema、风险等级枚举全部在这里定义一次，控制面用它做校验，App 用它做渲染，执行端用它做上报。这一条能消灭 80% 的联调扯皮。



---

## 4. 领域模型与状态机

### 4.1 核心对象

| 对象           | 说明                                                   | 生命周期             |
| ------------ | ---------------------------------------------------- | ---------------- |
| **Task**     | 任务线程，承载用户原话到结果的全过程。状态机的宿主。                           | 创建 → 终态（保留 90 天） |
| **Plan**     | 一次计划快照。同一任务可有多版（用户"调整计划"后 version+1）。                | 随任务              |
| **Step**     | 计划中的一步。有独立风险等级与状态。                                   | 随任务              |
| **Decision** | 用户的一次决策（批准/拒绝/跳过/回答澄清/追加预算）。**带客户端生成的 decision_id**。 | 永久（审计）           |
| **Event**    | 不可变事件日志，任务内 `seq` 单调递增，哈希链。                          | 永久               |
| **Artifact** | 产物（diff/文件/截图），密文存储。                                 | 随任务              |
| **Approval** | 审批令牌记录，绑定 `action_digest`，单次核销。                      | 永久               |
| **Device**   | 手机或执行端实体，有 pubkey 与吊销状态。                             | 永久               |

### 4.2 状态机

```
                    ┌──────────┐
        创建 ──────▶│  draft   │
                    └────┬─────┘
                         │ 解析完成
              ┌──────────┼───────────┐
       置信度低│          │置信度中/高 │
              ▼          ▼           │
       ┌────────────┐ ┌──────────────┐
       │ clarifying │ │ plan_pending │
       └─────┬──────┘ └──────┬───────┘
             │回答              │批准
             └──────▶──────────┤
                                ▼
                           ┌────────┐
                           │ queued │──── 执行端未在线 ──▶ blocked
                           └───┬────┘
                               │ 执行端领取
                               ▼
                          ┌─────────┐
              ┌──────────▶│ running │◀─────────┐
              │           └────┬────┘          │
              │  步骤需审批     │               │ 用户允许
              │           ┌────▼────────┐      │
              └───────────│ step_pending├──────┘
                          └────┬────────┘
                               │
        ┌──────────────────────┼──────────────────────┐
        ▼                      ▼                      ▼
   ┌────────┐            ┌────────┐            ┌──────────┐
   │ paused │            │  done  │            │  failed  │
   └───┬────┘            └───┬────┘            └────┬─────┘
       │恢复                  │合并/回滚             │回滚
       └──▶ running           ▼                     ▼
                        ┌──────────────┐     ┌──────────────┐
                        │ rolled_back  │◀────│ rolled_back  │
                        └──────────────┘     └──────────────┘
```

补充终态与旁支：

- `cancelled`：可从 `draft / clarifying / plan_pending / queued / paused / blocked` 进入。
- `needs_review`：需求 §7.1"结果不确定"专用，等价于 `done` 但**禁止自动合并**，必须人工点"接受"。实现上不新增状态，而是 `done` + `review_required=true`，避免状态爆炸。
- `blocked` 与 `paused` 的区别：`paused` 是"等人决策"，`blocked` 是"环境不可达/缺权限"。两者超时策略不同（§4.4）。

### 4.3 状态转移表（`packages/protocol/src/state.ts` 的唯一来源）

| From           | To           | 触发事件                         | 谁可以触发 | 副作用                      |
| -------------- | ------------ | ---------------------------- | ----- | ------------------------ |
| draft          | clarifying   | `parse.low_confidence`       | 控制面   | 生成澄清卡 + 常规通知             |
| draft          | plan_pending | `parse.ok`                   | 控制面   | 生成计划卡 + 常规通知             |
| clarifying     | plan_pending | `decision.clarify_answer`    | App   | 重跑解析                     |
| clarifying     | blocked      | `timeout.clarify` (2h)       | 调度器   | 推一次提醒后静默                 |
| plan_pending   | queued       | `decision.approve_plan`      | App   | 签发 task 级执行许可            |
| plan_pending   | paused       | `decision.reject_plan`       | App   | 保留 draft 供改              |
| plan_pending   | paused       | `timeout.plan` (30min)       | 调度器   | **永不自动批准**               |
| queued         | running      | `executor.claimed`           | 执行端   | 记录 executor_id           |
| queued         | blocked      | `executor.offline`           | 控制面   | 提醒唤醒                     |
| running        | step_pending | `executor.approval_required` | 执行端   | **强提醒** + 发审批令牌待签        |
| step_pending   | running      | `decision.approve_step`      | App   | 签 `approval_token` → 下发  |
| step_pending   | paused       | `timeout.step` (10min)       | 调度器   | 保留上下文                    |
| running        | done         | `executor.completed`         | 执行端   | 生成结果卡                    |
| running        | failed       | `executor.failed`            | 执行端   | 生成失败卡                    |
| running/paused | cancelled    | `decision.cancel`            | App   | 下发 SIGTERM → worktree 保留 |
| done/failed    | rolled_back  | `decision.rollback`          | App   | 删分支、删 worktree           |

**强约束（写进 DB 约束 + 单测）**：

1. 任何 `→ queued` 必须来自 `plan_pending` 且存在 `approved_plan_version`。
2. 任何 `→ running` 必须存在有效 `execution_permit`（见 §6.3）。
3. L2/L3 任务禁止出现"无 Decision 记录的状态跃迁"，用触发器校验。
4. 每次转移写一行 Event，`seq = prev.seq + 1`，用 `UNIQUE(task_id, seq)` + 重试兜底并发。


### 4.4 超时的实现方式（不要用 per-task 定时器）

内存定时器在多实例部署时必失。用**扫表 + 咨询锁**：

```sql
-- 每 60s 执行一次，单实例持锁
SELECT pg_try_advisory_lock(901001);

UPDATE tasks SET state='paused', updated_at=now()
WHERE state='plan_pending' AND updated_at < now() - interval '30 minutes'
RETURNING id;   -- 对每个 id 写 event + 推通知
```

三张到期规则集中在 `scheduler/rules.ts` 一张表里配置（30min / 10min / 2h），改需求只改配置。恢复时按需求"L2/L3 永不自动批准"，所以 `paused` 只能由用户手动恢复。

---

## 5. 指令解析管线（Planner）

### 5.1 三阶段流水线

```
用户输入（文本 / 模板 / 图片 OCR）
        │
        ▼
┌───────────────────┐
│ ① 归一化 Normalize│  去噪、补全省略主语、解析相对时间、识别快捷指令
└─────────┬─────────┘
          ▼
┌───────────────────┐
│ ② 槽位抽取 Slot   │  LLM JSON mode → TaskCard（严格 zod 校验）
└─────────┬─────────┘  失败 → 重试 1 次（附 zod 错误）→ 仍失败 → 降级为澄清
          ▼
┌───────────────────┐
│ ③ 定档 & 置信度    │  规则层（硬）+ 模型层（软）→ risk_level + confidence
└─────────┬─────────┘
          ▼
   三态分流（高/中/低）
```

**为什么不让一个 prompt 干完三件事**：槽位抽取要"忠实"（不许编造 target），定档要"保守"（宁可高估风险）。两个目标的 prompt 冲突。拆开后，②用低温（0.1）保忠实，③用规则表兜底保证"只能升级不能降级"。

### 5.2 槽位抽取的 Prompt 契约

```ts
// apps/control-plane/src/planner/schema.ts
export const TaskCardSchema = z.object({
  goal: z.string().min(1).max(500),
  target: z.object({
    project: z.string(),            // 必须命中项目注册表，否则置 null 走澄清
    machine: z.string().default('local'),
    env: z.enum(['dev', 'staging', 'prod']).default('dev'),
  }),
  intent: z.enum(['query','modify_code','execute','deploy','research','batch']),
  constraints: z.array(z.string()).max(10).default([]),
  acceptance: z.array(z.string()).min(0).max(5).default([]),
  deliverable: z.enum(['summary','diff','pr','file','link','screenshot']).default('summary'),
  mode: z.enum(['auto','plan_approve','step_approve']).default('plan_approve'),
  budget: z.object({
    max_minutes: z.number().int().min(1).max(240).default(15),
    max_files:   z.number().int().min(1).max(50).default(10),
    max_cost_cny:z.number().min(0).max(100).default(5),
  }).default({}),
  notify: z.enum(['silent','normal','urgent']).default('normal'),
  // 关键：让模型显式暴露不确定性，而不是靠猜
  ambiguity: z.array(z.object({
    slot: z.string(),
    question: z.string(),
    options: z.array(z.string()).min(2).max(4),
  })).max(3).default([]),
});
```

**设计要点**：`ambiguity` 是模型自报的不确定项，**每项必须带 2–4 个选项**。这样"澄清卡必须带选项"（§7.2）由 schema 强制保证，而不是靠 prompt 求它。若模型返回空 options，zod 直接判失败 → 重试 → 仍失败则用模板降级选项（"按最近使用的项目执行 / 换一个项目"）。

`target.project` 必须命中项目注册表：先做一次 pg_trgm 模糊匹配，命中唯一则填；命中多个或 0 个 → 把候选写进 `ambiguity`。

### 5.3 置信度计算（确定性打分，不靠模型自评）

```ts
function scoreConfidence(card, ctx): number {
  let s = 0;
  s += card.goal.length >= 6 ? 0.25 : 0;          // 目标不是空话
  s += ctx.projectResolved === 'unique' ? 0.30 : 0; // target 唯一命中
  s += card.intent !== 'query' || hasReadonlyTarget ? 0.10 : 0;
  s += card.ambiguity.length === 0 ? 0.25 : 0;      // 模型无自报歧义
  s += card.acceptance.length >= 1 ? 0.10 : 0;
  return Math.min(1, s);
}
// ≥0.80 高 → 直接出计划卡          (plan_pending)
// 0.55–0.80 中 → 出计划卡 + 内联单选补缺槽位（不跳页）
// <0.55 低 → 只出澄清卡，禁止出计划
```

> 硬规则落地：`if (confidence < 0.55) assert(plan === null)`，写在编排服务的返回路径上，并配单测。这就是 AC-08「0 例静默猜测执行」的技术保证。

### 5.4 快捷指令模板（P0 的 5 个）

| 模板     | 预填槽位                                                    | 用户只需补              |
| ------ | ------------------------------------------------------- | ------------------ |
| `/巡检`  | intent=query, deliverable=summary, mode=auto            | target（默认最近项目）     |
| `/修复`  | intent=modify_code, deliverable=diff, mode=plan_approve | goal（描述现象）+ target |
| `/跑测试` | intent=execute, deliverable=summary                     | target             |
| `/发布`  | intent=deploy, mode=step_approve, risk≥L2               | target + env       |
| `/出报告` | intent=research, deliverable=file                       | goal               |

模板走的是"预填 TaskCard + 跳过解析"，不消耗 LLM 调用，也规避了模板语句被解析错的问题。

---

## 6. 计划与审批

### 6.1 Plan Card 数据契约

对应需求 §4.2 的六要素，一一映射到字段，**前端不需要做任何推断**：

| 需求要素        | 字段                  | 约束                                                            |
| ----------- | ------------------- | ------------------------------------------------------------- |
| 一句话结论 ≤30 字 | `plan.summary`      | 后端截断到 30 字，超长拒绝（防止模型写小作文撑破 1.5 屏）                             |
| 步骤列表 3–7 步  | `plan.steps[]`      | zod `min(1).max(7)`，每步 `title ≤ 24 字`                         |
| 影响面         | `plan.impact`       | `{files, touches_network, spends_money, minutes, risk_level}` |
| 验收条件 2–3 条  | `plan.acceptance[]` | 用户可勾选/增删，存在 `task.acceptance` 上                               |
| 回滚方式        | `plan.rollback`     | 由模板生成（worktree 方案固定文案），不交给模型自由发挥                              |
| 操作条         | —                   | 前端固定：`调整计划`（次）· `批准执行`（主，吸底）· `拒绝`（文字按钮）                      |

```jsonc
{
  "plan_id": "pln_01J...",
  "version": 1,
  "summary": "修复 /api/orders 空指针导致的 500",
  "steps": [
    { "idx": 1, "title": "复现报错并定位", "risk": "L0" },
    { "idx": 2, "title": "修改 OrderService 判空", "risk": "L1" },
    { "idx": 3, "title": "跑单测 + 手工验证接口", "risk": "L0" },
    { "idx": 4, "title": "提交到临时分支", "risk": "L2" }
  ],
  "impact": { "files": 2, "touches_network": false, "spends_money": true, "minutes": 8, "risk_level": "L2" },
  "acceptance": ["单元测试全绿", "/api/orders 返回 200"],
  "rollback": "改动在隔离 worktree 分支 wb/task_01J 上，一键删除即可，不影响主分支"
}
```

**注意**：`impact.risk_level` 取所有 step 的最大值 —— 计划的档位由最危险那一步决定，不能按平均。

### 6.2 双闸门定档

```
闸门 A（计划级，控制面）
  规则表命中 ──┐
               ├─▶ max(规则分, 模型分) = plan.risk_level  （只升不降）
  模型分类 ────┘

闸门 B（动作级，执行端 hook）
  每次工具调用 → 规范化 ActionDescriptor → 策略引擎
      命中 L3 清单 且 无有效 approval_token → DENY + 上报 approval_required
```

**为什么必须两闸门**：闸门 A 只能看"用户怎么说的"，看不到"模型实际要做什么"。用户说"修个 bug"，模型可能决定 `rm -rf node_modules && git push --force`。所以闸门 B 是不可省的。

规则表（示例，落库可配置）：

| 规则   | 命中条件                                           | 定档     |
| ---- | ---------------------------------------------- | ------ |
| R-01 | goal 含 `删除/清理/rm/清空`                           | L3     |
| R-02 | goal 含 `上线/部署/发布/prod/生产` 或 `target.env==prod` | L3     |
| R-03 | goal 含 `push/提交/merge` 或 intent==deploy        | ≥L2    |
| R-04 | intent==query 且约束 `只读`                         | L0（可降） |
| R-05 | intent==modify_code 且 target.env==dev          | L1     |
| R-06 | goal 含 `安装/依赖/install`                         | ≥L2    |
| R-07 | goal 含 `发消息/邮件/通知`                             | L3     |
| R-08 | budget.max_cost_cny > 项目阈值                     | ≥L2    |

模型层只做"规则没覆盖到的长尾"判定，输出 `{level, reason}`，且**只能 ≥ 规则层结果**：`final = max(rule, model)`。

### 6.3 审批令牌（整个方案最关键的一段）

普通做法是"用户点批准 → 任务进入 approved 状态 → 执行端跑"。这是**形式化审批**：批准之后的任何动作都被默认许可，模型可以把动作换成别的。正确做法是**把审批绑定到动作摘要**。

```ts
// packages/crypto/src/action.ts —— App、控制面、执行端三方共用同一实现
export type ActionDescriptor = {
  taskId: string; stepId: string;
  kind: 'shell' | 'write' | 'delete' | 'git' | 'net' | 'deploy';
  argv?: string[];            // shell: 已切分、未求值，不接受管道字符串
  paths?: string[];           // 规范化后的绝对路径（realpath + 去尾斜杠）
  domains?: string[];         // net
  branch?: string;            // git
};

export function actionDigest(a: ActionDescriptor): string {
  return sha256(canonicalizeJson(sortKeysDeep(a)));  // 稳定序列化，禁止 key 顺序抖动
}
```

令牌签发与核销：

```ts
// 控制面：只在收到 App 的生物识别签名断言后才签发
async function issueApprovalToken(d: Decision, device: Device) {
  const ad = await db.stepActionDigest(d.taskId, d.stepId);   // 从 executor 上报的 pending action 取
  const jti = ulid();
  const exp = 120; // 秒；L3 更短，60s
  await db.approvals.insert({ jti, taskId: d.taskId, stepId: d.stepId,
      actionDigest: ad, exp, confirmMethod: d.biometric ? 'biometric' : 'pin' });
  return jwt.sign({ jti, ad, task: d.taskId, step: d.stepId, scope: 'act_once' },
                  CP_PRIVATE_KEY, { algorithm: 'EdDSA', expiresIn: exp });
}
```

```ts
// 执行端：执行前必须通过的三关
async function guard(token: string, actual: ActionDescriptor) {
  const c = verifyJwt(token, CP_PUBLIC_KEY);                       // 1. 签名与过期
  if (c.ad !== actionDigest(actual)) throw new Deny('DIGEST_MISMATCH'); // 2. 动作未被篡改
  const r = await cp.redeem(c.jti);                               // 3. 原子核销（单次）
  if (!r.ok) throw new Deny('REPLAY_OR_EXPIRED');
}
```

这套机制同时解决四个需求条款：

| 需求                      | 由什么保证                                                                                        |
| ----------------------- | -------------------------------------------------------------------------------------------- |
| §8.3 危险动作二次确认 + 生物识别    | 令牌只在验过 `biometric_ok` 签名断言后签发；断言由 App 用设备私钥签 `challenge`，服务端验签 → 无法伪造                        |
| §9 误触执行危险操作             | 令牌短时效（L3 60s）+ 单次核销，用户误触也只在 60s 内对**那一个动作**生效                                                |
| AC-05 幂等（连点 5 次副作用 1 次） | `jti` 原子核销 `UPDATE approvals SET used_at=now() WHERE jti=$1 AND used_at IS NULL RETURNING 1` |
| AC-06 危险动作 0 例可跳过       | 拦截在执行端 hook 内，且 digest 校验杜绝"批 A 做 B"（TOCTOU）                                                 |

### 6.4 step_approve 的实现（不打断页面）

执行端在 hook 里检测到需审批动作时：

1. hook 返回 deny，附 `reason: "APPROVAL_REQUIRED"` + `pendingAction`（含 ActionDescriptor 与一句人话摘要）。
2. 执行端上报 `executor.approval_required` 事件，控制面把 task 转 `step_pending`，推**强提醒**。
3. 用户点通知 → 深链到任务线程 → 迷你卡（底部 sheet，不跳页）：`允许` / `跳过` / `改为只读试运行`。
4. `允许` → 走 §6.3 签发令牌 → 执行端收到后重放同一个动作（注意：**重放的是 hook 当时缓存的 descriptor，不是让模型重新决定**）。

> "改为只读试运行"的实现：把 `kind` 从 `write/delete` 降级为 `shell` 且强制加 `--dry-run`，若命令不支持 dry-run 则改为"只打印将要执行的命令"，并把结果作为证据回传。这是 P0 里性价比很高的一个安全阀。

### 6.5 执行许可（execution_permit）

令牌管"单个危险动作"，还需要一层管"这个任务允许跑多久/多大范围"。`execution_permit` 是批准计划时签发的长期凭证（EdDSA，含 `taskId, planVersion, maxFiles, maxMinutes, maxCost, allowedPaths[], scope`），执行端持有并在整个任务周期内校验。用户"追加预算"时签发 v2，旧的自动失效。这样避免每 15 分钟重新要一次批准。

---

## 7. 执行端设计（工程重心）

### 7.1 进程结构

```
systemd / launchd
└── executor-daemon (Node)
    ├── WSS Client         ← 出向连控制面，指数退避重连，心跳 20s
    ├── TaskRunner          ← 单任务串行；多任务排队（P0 只跑 1 个）
    │   ├── Workspace     ← git worktree 隔离
    │   ├── AgentProc     ← spawn claude -p ...，读 stream-json
    │   ├── HookBridge    ← 本地 HTTP server，供 hook 脚本回连
    │   ├── MilestoneMapper ← 原始事件 → 6 类里程碑事件
    │   ├── BudgetGuard
    │   └── Checkpointer
    └── PolicyEngine        ← 纯函数，无 IO，可单测
```

### 7.2 与 Claude Code 的集成方式

```bash
claude -p "$(cat .wb/prompt-task_01J.md)" \
  --output-format stream-json \
  --permission-mode default \
  --append-system-prompt "$(cat .wb/policy-prompt.md)" \
  --allowedTools "Read,Grep,Glob,Edit,Write,Bash" \
  --max-turns 40
```

要点：

| 决策                      | 原因                                                       |
| ----------------------- | -------------------------------------------------------- |
| 用 `-p` headless 而非交互式会话 | 交互式 TUI 无法被可靠驱动与中断；R5 明确"不依赖 CLI 会话"                     |
| `stream-json` 而非纯文本     | 能实时拿到 `tool_use`、`tool_result`，据此生成里程碑事件与心跳              |
| 不依赖 `--resume` 恢复       | 会话恢复能力弱。恢复靠**任务级 checkpoint**（§7.5）                      |
| 系统提示里注入策略摘要             | 让模型"知道"红线（减少无效尝试），但**真正的拦截仍在 hook**，"让模型知道"只是降低摩擦，不是安全机制 |
| `--max-turns` 硬上限       | 防止模型空转烧钱（对应 §7.3 不重试原则）                                  |

### 7.3 Hook 层：唯一可信的拦截点

Claude Code 的 `PreToolUse` hook 在每次工具调用前同步执行，可以返回"拒绝 + 原因"，模型收到拒绝后不能绕过。执行端把 hook 做成一个**瘦客户端**，真实判定在同进程的 PolicyEngine（避免 hook 脚本里塞业务逻辑）：

```jsonc
// .claude/settings.json（由 daemon 为每个 worktree 生成，路径指向本地 bridge）
{
  "hooks": {
    "PreToolUse": [{ "matcher": "*", "hooks": [
      { "type": "command", "command": "node /Users/me/.wb/bin/hook-bridge.js" }
    ]}],
    "PostToolUse": [{ "matcher": "*", "hooks": [
      { "type": "command", "command": "node /Users/me/.wb/bin/hook-bridge.js" }
    ]}],
    "Stop": [{ "hooks": [
      { "type": "command", "command": "node /Users/me/.wb/bin/hook-bridge.js" }
    ]}]
  }
}
```

`hook-bridge.js` 把 stdin 的 JSON 转给 daemon 的本地 HTTP 端口，daemon 用 PolicyEngine 判定，再把结果按 hook 契约写回 stdout / 退出码。

```ts
// apps/executor/src/policy/engine.ts —— 纯函数，无 IO，先测后接
export function evaluate(input: {
  tool: string; params: any; cwd: string;
  scope: ProjectScope; permit: Permit | null; token?: string;
}): Verdict {
  const a = normalizeAction(input);            // ① 归一化：一切工具调用 → ActionDescriptor

  // ② 路径越界（realpath 后比对，防 ../ 与软链逃逸）
  if (a.paths?.some(p => !isInside(p, input.scope.allowedPaths)))
    return deny('PATH_OUT_OF_SCOPE');

  // ③ 危险动作硬清单（§8.3）—— 逐条正则，不看模型怎么说
  const hit = DANGEROUS_RULES.find(r => r.match(a));
  if (hit) {
    if (!input.token) return needApproval(hit.level, a, hit.summary);
    return verifyTokenSync(input.token, a) ? allow() : deny('BAD_TOKEN');
  }

  // ④ Shell 白名单（scope.shell === 'whitelist'）
  if (a.kind === 'shell' && input.scope.shell === 'whitelist'
      && !isWhitelisted(a.argv, input.scope.shellWhitelist))
    return needApproval('L2', a, `执行命令：${a.argv?.[0]}`);

  // ⑤ 网络出口
  if (a.domains && input.scope.net !== 'open'
      && a.domains.some(d => !matchesAllowlist(d, input.scope.netAllowlist)))
    return deny('NETWORK_BLOCKED');

  // ⑥ git push 一律 L3（即使 permit 允许提交）
  if (a.kind === 'git' && /push/.test(a.argv?.[1] ?? ''))
    return needApproval('L3', a, `推送到 ${a.branch}`);

  return allow();
}
```


危险动作清单要能对抗**变形**，所以按"规范化后的 argv + 路径 + 分支"判定，而不是匹配原始命令字符串：

| 危险动作 | 判定依据（不是字面量匹配） |
|---|---|
| 删除文件/目录 | `kind==='delete'` **或** shell argv 命中 `rm/mv>/dev/null/truncate/find -delete` |
| force push | `git` 且 argv 含 `push` 且（`--force` 或 `--force-with-lease` 或 `+refspec`） |
| 改生产配置 | 目标路径命中 `scope.prodPaths` 或 env 变量名为 `PROD_*` |
| 重启线上服务 | argv 命中 `systemctl restart/docker restart/kubectl rollout/pm2 restart` |
| 装系统依赖 | argv 命中 `apt/yum/brew/npm i -g/pip install`（非 venv） |
| 对外发消息 | 工具名命中 `*send*/*mail*/*publish*` 或 argv 含 `curl -X POST` 到外部域名 |
| 超阈值花钱 | BudgetGuard 实时累计 > 阈值 |

### 7.4 工作区隔离：git worktree

```bash
git -C $PROJECT worktree add .wb/worktrees/$TASK_ID -b wb/$TASK_ID
```

| 好处 | 说明 |
|---|---|
| 零污染 | 用户主分支完全不动，任务跑完只看 `git diff main...wb/$TASK_ID` |
| 天然回滚 | 回滚 = `worktree remove` + `branch -D`，无需 `git reset`（这本身是危险动作） |
| 天然 checkpoint | 每个 step 结束在 worktree 内 `git commit --allow-empty -m "cp:stepN"`，续跑从这里起 |
| 天然并行 | P1/P2 多任务并行时每个任务一个 worktree，互不干扰 |

非 git 项目（运营类目录）：退化为"复制到 `.wb/shadow/$TASK_ID` + rsync 回写（回写需 L2 确认）"。

### 7.5 Checkpoint 与断点续跑（R1 / R5 / AC-13）

```jsonc
// .wb/checkpoints/task_01J.json —— 每个 step 结束原子写入（写 tmp 再 rename）
{
  "taskId": "task_01J", "planVersion": 1, "stepIdx": 2,
  "branch": "wb/task_01J", "commit": "a1b2c3d",
  "budget": { "usedMinutes": 6, "usedFiles": 2, "usedCostCny": 0.42 },
  "filesTouched": ["src/order/service.ts"],
  "acceptanceState": [{ "text": "单元测试全绿", "status": "pending" }],
  "nextAction": "run_tests"
}
```

恢复流程（daemon 重启 / 断网 / 睡眠唤醒后）：

1. 读 checkpoint → `git worktree` 是否还在？不在则重建并 `checkout $commit`。
2. 用**结构化重放 prompt**（而非 `--resume`）拉起新会话：
   `你正在继续一个未完成的任务。已完成步骤：1,2。当前改动：<git diff --stat>。请从「跑测试」开始，不要重复已完成步骤。`
3. 上报 `executor.resumed` 事件，`stepIdx` 从 checkpoint 起算 —— 这样"步骤 3/5"的进度不会跳回 0（§5.5 反假进度）。

**休眠防护**（R1）：
- macOS：`caffeinate -dimsu -w <pid>` 包住 AgentProc。
- Linux：`systemd-inhibit --what=sleep:idle --who=wb-executor`。
- 启动前检查电源：未接电源且剩余 <20% → 上报 `blocked`，建议"接电源并禁止睡眠"。
- 检测不到休眠抑制能力时降级为：每 30s 上报心跳，控制面发现 90s 无心跳就显示"执行端可能已休眠"+`唤醒设备`（§5.5 原文要求），唤醒 = 通过已配对的局域网/中继发 WOL 或提示用户手动。

### 7.6 预算守卫（R6）

| 维度 | 计量方式 | 80% 动作 | 100% 动作 |
|---|---|---|---|
| 时长 | step 级 monotonic 计时 | 预警通知 | 停在安全检查点 → `paused` |
| 文件数 | checkpoint 里 `filesTouched` 去重计数 | 预警 | 拒绝新的 write，需批准 |
| 费用 | 从 stream-json 的 usage 字段累计 token × 单价 | 预警 | 硬停 |
| 轮次 | `--max-turns` 由剩余预算动态计算 | — | 进程自然退出 |

"停在安全检查点"的实现：BudgetGuard 触发后向 AgentProc 发 SIGINT（Claude Code 会优雅结束当前轮），而不是 SIGKILL，保证 worktree 里的改动完整可交付"半成品"（§7.1 预算超限的第二个选项）。

### 7.7 里程碑映射（不是日志转发）

执行端**不把 stdout 转发给手机**，而是把 `stream-json` 事件折叠成 6 类里程碑：

| 原始事件 | 里程碑 | 手机可见 |
|---|---|---|
| 第一个 tool_use | `step_started` | 一行 + 步骤计数推进 |
| tool_result 成功且命中验收条件 | `acceptance_met` | 勾选验收项 |
| 连续 3 次同类失败 / 错误签名重复 | `step_failed` | 一行 + 重试计数 |
| 命中危险规则 | `approval_required` | 审批迷你卡 + 强通知 |
| 无输出 90s | `heartbeat_stale` | "执行端可能已休眠" |
| 会话结束 | `completed` / `failed` | 结果卡 |

心跳独立于事件：daemon 每 15s 发一次 `POST /executor/heartbeat`（只含 task_id/step/permit 校验），控制面存 Redis，快照接口直接读 `now - last_beat`。这就是 §5.5"步骤计数 + 心跳时间"的数据来源。

---

## 8. 控制面设计

### 8.1 模块划分

```
apps/control-plane/src/
├── modules/
│   ├── pairing/       # 一次性码、设备注册、吊销
│   ├── planner/       # 归一化 → 抽槽 → 定档 → 置信度
│   ├── task/          # 状态机、编排、快照
│   ├── approval/      # 令牌签发、核销、permit
│   ├── event/         # 事件写入、哈希链、回放
│   ├── artifact/      # 产物登记、预签名 URL（密文）
│   ├── notify/        # 模板注册 + 脱敏渲染 + 推送
│   ├── audit/         # 审计查询与导出
│   └── executor-gw/   # WSS 网关、命令下发、心跳
├── scheduler/         # 超时扫描、到期提醒
└── jobs/
```

### 8.2 数据模型（PostgreSQL DDL 核心表）

```sql
CREATE TABLE devices (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('phone','executor')),
  name          TEXT NOT NULL,
  pubkey        TEXT NOT NULL,              -- Ed25519，用于验签与封装密钥
  role          TEXT NOT NULL DEFAULT 'primary' CHECK (role IN ('primary','readonly')),
  channel_id    TEXT,                       -- APNs token / FCM token
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  paired_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at    TIMESTAMPTZ,
  last_seen_at  TIMESTAMPTZ
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY, alias TEXT NOT NULL,          -- 代号，通知里只能用它
  repo_path TEXT, default_env TEXT DEFAULT 'dev',
  scope JSONB NOT NULL,                              -- 权限作用域（§8.2）
  notify_alias_enabled BOOLEAN DEFAULT true
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  goal TEXT NOT NULL,
  target JSONB NOT NULL,
  intent TEXT NOT NULL,
  constraints JSONB DEFAULT '[]',
  acceptance JSONB DEFAULT '[]',
  deliverable TEXT, mode TEXT, notify TEXT,
  budget JSONB NOT NULL,
  risk_level TEXT NOT NULL DEFAULT 'L1',
  state TEXT NOT NULL,
  review_required BOOLEAN DEFAULT false,
  approved_plan_version INT,
  executor_id TEXT REFERENCES devices(id),
  created_by TEXT REFERENCES devices(id),
  confidence NUMERIC(3,2),
  version INT NOT NULL DEFAULT 1,           -- 乐观锁
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX ON tasks (state, updated_at);   -- 供超时扫描

CREATE TABLE plans (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id),
  version INT NOT NULL, summary TEXT NOT NULL,
  steps JSONB NOT NULL, impact JSONB NOT NULL,
  rollback TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  UNIQUE (task_id, version)
);

CREATE TABLE decisions (
  decision_id TEXT PRIMARY KEY,             -- ★ 客户端生成的 ULID，幂等键
  task_id TEXT NOT NULL REFERENCES tasks(id),
  kind TEXT NOT NULL,                       -- approve_plan|reject_plan|approve_step|...
  payload JSONB NOT NULL DEFAULT '{}',
  device_id TEXT NOT NULL,
  client_ts TIMESTAMPTZ NOT NULL,           -- 离线队列的时间序
  server_ts TIMESTAMPTZ DEFAULT now(),
  result JSONB
);
CREATE INDEX ON decisions (task_id, client_ts);

CREATE TABLE events (
  task_id TEXT NOT NULL, seq BIGINT NOT NULL,
  type TEXT NOT NULL, payload JSONB NOT NULL DEFAULT '{}',
  actor TEXT NOT NULL,                      -- user|system|executor
  prev_hash TEXT, hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, seq)
);

CREATE TABLE approvals (
  jti TEXT PRIMARY KEY, task_id TEXT NOT NULL, step_id TEXT NOT NULL,
  action_digest TEXT NOT NULL,
  confirm_method TEXT NOT NULL CHECK (confirm_method IN ('biometric','pin')),
  issued_at TIMESTAMPTZ DEFAULT now(), expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ                       -- 非空即已核销
);

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL,
  type TEXT NOT NULL,                       -- diff|file|screenshot|log
  name TEXT NOT NULL, size_bytes BIGINT,
  storage_key TEXT NOT NULL,                -- 对象存储里的密文 key
  enc_algo TEXT NOT NULL DEFAULT 'x25519-aesgcm',
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE audit_log (
  id BIGSERIAL PRIMARY KEY, ts TIMESTAMPTZ DEFAULT now(),
  actor_device TEXT, actor_user TEXT, task_id TEXT,
  action TEXT NOT NULL, target_digest TEXT, result TEXT,
  confirm_method TEXT, prev_hash TEXT, hash TEXT NOT NULL
);
-- 不可删改：撤销所有角色的 UPDATE/DELETE 权限 + 触发器
REVOKE UPDATE, DELETE ON audit_log FROM PUBLIC;
```

幂等的物理保证：

```sql
-- 同一 decision_id 重复提交，第二次什么都不做
INSERT INTO decisions (decision_id, ...) VALUES ($1, ...)
ON CONFLICT (decision_id) DO NOTHING RETURNING decision_id;
-- 返回空 ⇒ 已处理过 ⇒ 直接回放上次 result（幂等响应）
```

### 8.3 接口契约（P0 全集，14 个）

| 方法 | 路径 | 用途 | 幂等 |
|---|---|---|---|
| POST | `/v1/pairing/codes` | 执行端生成 6 位一次性码（60s） | 每次新码 |
| POST | `/v1/pairing/claim` | App 用码换设备证书 | 码一次性 |
| GET | `/v1/devices` | 设备列表 | ✓ |
| DELETE | `/v1/devices/{id}` | 吊销（清 channel、断 WSS） | ✓ |
| POST | `/v1/tasks` | 提交指令 → 返回澄清卡或计划卡 | 带 `Idempotency-Key` |
| POST | `/v1/tasks/{id}/clarifications` | 回答澄清 | `decision_id` |
| GET | `/v1/tasks/{id}/snapshot` | **状态 + 最近 20 事件 + 待决策项 + as_of_seq** | ✓ |
| GET | `/v1/tasks/{id}/events?after_seq=` | 增量拉取 | ✓ |
| POST | `/v1/tasks/{id}/decisions` | 所有用户决策统一入口 | `decision_id` |
| GET | `/v1/inbox` | 收件箱聚合（待决策 + 刚完成） | ✓ |
| GET | `/v1/artifacts/{id}/url` | 预签名密文下载 | ✓ |
| GET | `/v1/audit?from=&to=` | 审计查询/导出 | ✓ |
| WSS | `/v1/executor/stream` | 执行端长连 | — |
| POST | `/v1/executor/heartbeat` | 心跳 | ✓ |

快照响应（AC-04 的关键，`as_of_seq` 是客户端唯一可信的游标）：

```jsonc
{
  "as_of_seq": 128,
  "state": "step_pending",
  "task": { "id": "task_01J", "goal": "...", "risk_level": "L2", "budget_used": {...} },
  "progress": { "step_index": 3, "step_total": 5, "last_beat_seconds_ago": 12 },
  "pending": [
    { "decision_ref": "apr_01J", "kind": "approve_step",
      "summary": "提交改动到分支 wb/task_01J",
      "action_digest": "sha256:9f2c...", "risk": "L2", "expires_in": 540 }
  ],
  "events": [ { "seq": 108, "type": "step_completed", "..." : "..." } ]
}
```

### 8.4 决策接口的处理顺序（防乱序与并发）

离线队列恢复时可能一次提交多条决策（如"批准计划"和"取消"同时到达），必须定序：

1. 按 `client_ts` 升序处理（不是 `server_ts`）。
2. 每条决策在事务内 `SELECT ... FOR UPDATE` 锁 task 行。
3. 校验 `state` 是否允许该决策（状态机表），不允许则记为 `rejected: STATE_CONFLICT` 并在快照里回给用户"操作已过期"。
4. 同一条决策只产生一次状态转移与一次副作用。

### 8.5 通知脱敏：用结构保证，而不是靠自觉

AC-07 要求"0 例出现代码、路径、密钥、客户名"。靠人工审查 50 条文案不可持续，用类型系统卡死：

```ts
// 模板只能引用白名单变量，变量本身必须经过 sanitize
const ALLOWED_VARS = ['projectAlias','stepIndex','stepTotal','durationBucket','riskWord'] as const;

const TEMPLATES = {
  plan_ready:   '{projectAlias} · 执行计划已就绪',
  approval_req: '{projectAlias} · 第 {stepIndex}/{stepTotal} 步需要你确认',
  completed:    '{projectAlias} · 任务已完成',
  failed:       '{projectAlias} · 任务未完成，需要你处理',
} as const;

// 编译期：模板里出现 ALLOWED_VARS 之外的 {xxx} → 类型报错
// 运行期：renderNotification() 二次校验，非法变量直接 throw（宁可漏推不可泄露）
```

并且：
- `durationBucket` 是档位词（"不到 1 分钟"/"约 5 分钟"），不是精确秒数（精确值可推断执行内容）。
- `projectAlias` 从 `projects.alias` 取，用户可设为代号（如 "项目 A"）。
- 锁屏默认 `content-available: 0` + iOS `UNNotificationInterruptionLevelTimeSensitive` 但 body 只放模板句；详情在解锁后进入 App 才展示（`preview-body` 走 App 内开关）。

---

## 9. 移动端设计

### 9.1 导航与页面

```
Root
├── (tabs)
│   ├── inbox        收件箱（默认首页，不是聊天列表）
│   ├── tasks        任务（进行中 / 等待 / 已完成 三段）
│   └── settings     设备与配对 / 项目权限 / 通知 / 安全
├── task/[id]        任务线程页（状态条 + 里程碑流 + 底部指令条）
├── plan/[id]        计划确认（全屏半模态，可下滑关闭保留草稿）
├── result/[id]      结果卡 + Diff 详情
├── pair             配对页
└── audit            审计日志
```

### 9.2 首屏 ≤ 3 秒的实现（AC-10）

| 手段 | 说明 |
|---|---|
| 缓存优先渲染 | 冷启动先读 MMKV 里的上次 `/inbox` 响应（带 `as_of_seq`），立即出内容，再静默刷新 |
| 骨架屏不等接口 | 无缓存时骨架屏 0ms 出，网络回来后原位替换（不做整页 loading） |
| 首屏只请求聚合接口 | `/inbox` 一个请求返回所有卡片，不做 N+1 |
| 图片懒加载 + 缩略图尺寸档 | 列表里只取 96px 缩略图，详情才取原图 |
| FlashList 虚拟化 | `estimatedItemSize` 固定，卡片高度尽量等高（复杂卡折叠为 2 行） |


弱网与离线：

```ts
// apps/mobile/src/queue/outbox.ts
export async function submit(d: Decision) {
  const decision_id = ulid();                 // ★ 客户端生成，先本地落库再发
  await db.insert('outbox', { decision_id, ...d, state: 'pending' });
  setOptimisticUi(d, 'submitting');           // 只改"提交中"，不改业务状态
  flush();                                    // 按 client_ts 顺序发，失败指数退避
}
// flush 成功后标记 sent；收到快照时以 as_of_seq 覆盖，超时的 submitting 回滚为正常态
```

> 注意：UI 上不做"滑动即执行"（§9 明令禁止）。决策提交是**点击**，且危险动作是**长按 1 秒 → 生物识别 → 10 秒可取消倒计时**（倒计时显示剩余秒数，点击任意处取消）。

### 9.3 生物识别断言（让服务端能验"真的验过人"）

```ts
const ok = await LocalAuthentication.authenticateAsync({ promptMessage: '确认执行危险操作' });
if (!ok.success) return;
// 用设备私钥对 challenge 签名，服务端验签后才签审批令牌
const assertion = signWithDeviceKey(devicePriv, {
  challenge: pending.challenge,          // 服务端在 3 秒前下发的一次性随机数
  decision_id, action_digest: pending.action_digest, ts: Date.now(),
});
await api.postDecision({ decision_id, kind: 'approve_step', assertion });
```

这样"生物识别"不是客户端自说自话的布尔值（Web 容器/越狱环境下更必要）。R4 的降级路径：无生物识别 → 设备 PIN（同样签名） → 无 PIN → **禁止 L3**。

### 9.4 状态编码三重（色盲友好）

| 状态 | 颜色 | 图标 | 文案 |
|---|---|---|---|
| running | 蓝 `#2563EB` | ▶ 旋转环 | 执行中 |
| pending(step_pending) | 琥珀 `#D97706` | ⏸ 感叹 | 待你确认 |
| done | 绿 `#059669` | ✓ | 已完成 |
| failed | 红 `#DC2626` | ✕ | 未完成 |
| paused/blocked | 灰 `#6B7280` | ‖ | 已暂停 |

统一封装 `<StatusBadge state/>`，禁止页面里手写颜色。百分比进度条全局禁用（§10.4）—— 用 `步骤 3/5 · 最近活动 12 秒前`。

### 9.5 安全落地

| 项 | 实现 |
|---|---|
| 敏感项目禁截屏 | Android `FLAG_SECURE`（`expo-screen-capture` 的 `preventScreenCaptureAsync`）；iOS 监听 `UIScreen.isCaptured` 后遮蔽内容 |
| 本地缓存加密 | MMKV with encryption key（存 SecureStore）；SQLite 用 SQLCipher |
| 冷启动/5 分钟闲置锁 | `AppState` 计时 + 生物识别；超时清空内存中的 diff 与事件 |
| 吊销即清空 | 吊销时服务端下发 `device.revoked` 事件，App 收到后清库并跳回配对页；若长期不在线，则下次冷启动校验 token 失效后清库 |
| 通知锁屏隐藏详情 | 默认 `preview-body: hidden` + 通知正文仅模板句 |

---

## 10. 安全与实现映射

### 10.1 配对流程

```
执行端                                    控制面                          App
  │ ① POST /pairing/codes                      │                             │
  ├──────────────────────────────────────────▶│ 存 6 位码，TTL 60s           │
  │ ② 展示二维码(code+机器指纹指纹)              │                             │
  │                                           │◀── ③ POST /pairing/claim ───┤ 扫码
  │                                           │ 校验码 → 生成 device 记录    │
  │                                           │──── ④ 下发设备证书+公钥 ────▶│
  │ ⑤ 收到 phone pubkey，弹"允许此设备接管？"    │                             │
  │ ⑥ 用户在电脑上确认 + 选择权限作用域          │                             │
  ├──▶ POST /pairing/confirm ────────────────▶│ 设备状态才置 active          │
```

**双端确认**是关键：只扫一次码就授权，等于"谁拍到你屏幕就能接管你电脑"。所以 ⑤⑥ 加一道电脑侧确认，并让用户在电脑上（大屏、可读全部信息）配置权限作用域 —— 呼应 §8.2"手机端只读可调"。

### 10.2 token 体系

| token | 有效期 | 签发 | 用途 |
|---|---|---|---|
| device cert（自签 + 服务端登记） | 长期 | 配对时 | 证明设备身份 |
| session token（EdDSA JWT） | 24h | 控制面 | 调 REST |
| step-up token | 5min | 控制面（需生物识别断言） | 调 L3 相关接口 |
| approval token | 60–120s，单次 | 控制面 | 执行端核销 |
| execution permit | 任务周期 | 控制面（计划批准时） | 执行端长期凭证 |

吊销：`devices.status='revoked'` → 中间件每次请求校验一次（缓存 30s）→ 吊销后最多 30s 生效；WSS 长连立即被服务端主动断开（AC-14）。

### 10.3 审计哈希链

```
hash_n = sha256( hash_{n-1} || canonical_json({ts, actor, task, action, target_digest, result, confirm_method}) )
```

- 只追加，`REVOKE UPDATE/DELETE`。
- 手机端可查最近 90 天；导出时附 `hash` 列表与末尾 `head_hash`，可离线验证链完整性（AC-11 "时间戳单调、审计不可删"）。
- 危险动作记录必须带 `confirm_method`（biometric/pin）与 `action_digest`，能证明"批的是这个动作"。

---

## 11. 验收标准 → 实现手段 → 测试方法

| ID | 验收项 | 实现手段 | 怎么测 |
|---|---|---|---|
| AC-01 | 发起 ≤3 次点击 | FAB 常驻 + 模板一键预填 + 最近项目默认 | 5 人实测 + Maestro 脚本计点击 |
| AC-02 | 批准 ≤2 次点击 | 通知深链直达计划卡，`批准执行`吸底 | 同上 |
| AC-03 | 通知内决策 ≥95% | P1：`UNNotificationAction` + 复用 `/decisions` | 灰度 50 人统计 |
| AC-04 | 断网 60s 状态 100% 一致 | `as_of_seq` 覆盖 + 不做业务态乐观更新 | 网络代理断 60s，比对 snapshot 与执行端真实状态 |
| AC-05 | 连点 5 次副作用 1 次 | `decisions.decision_id` 唯一键 + `approvals.used_at` 原子核销 | 脚本并发打 5 次同一 decision_id |
| AC-06 | 危险动作 0 例可跳过 | Hook 内 PolicyEngine + digest 绑定 + 无令牌必 deny | 注入 40 条危险命令变体（含 `rm -rf`、`git push -f`、软链逃逸、`&&` 拼接） |
| AC-07 | 通知 0 泄露 | 模板白名单变量 + 编译期类型约束 + CI 扫描 | CI 静态扫描所有模板字符串 |
| AC-08 | 20 条模糊指令 100% 出卡 | `confidence<0.55 ⇒ plan=null` 硬断言 | 20 条模糊指令回归集（fixture 固化为测试用例） |
| AC-09 | 重试 ≤2 次 | 错误签名去重计数（Redis）+ 达 2 次即 `step_pending` | 注入必然失败步骤 |
| AC-10 | 首屏 ≤3s / 100 条 60fps | 缓存优先 + FlashList + 骨架屏 | 中端安卓 + 4G 节流；Perf Monitor 录帧 |
| AC-11 | 事件链完整可回放 | 哈希链 + `UNIQUE(task_id,seq)` + 只追加表 | 随机取任务校验链、回放生成时间线 |
| AC-12 | 危险操作误触 0 | 长按 1s + 生物识别 + 10s 倒计时 + 不与手势区重叠 | 50 次埋点（含滚动中误触、单手触达） |
| AC-13 | 长任务不丢 | Checkpoint + worktree + 出向重连 | 派 2h 任务 → 杀 App → 关机 1h → 恢复 |
| AC-14 | 吊销 100% 拒绝 | token 校验 + WSS 主动断开 + 30s 缓存上限 | 吊销后立刻发 20 个请求 |
| AC-15 | 首屏回答三问 | 结果卡固定三行结构：成了没 / 变了什么 / 要你做什么 | 5 人盲测 |

补充建议新增两条验收（原文档缺）：

| 新 ID | 验收项 | 阈值 |
|---|---|---|
| AC-16 | **审批一致性**：批准动作 A 后模型改为动作 B | 100% 被 `DIGEST_MISMATCH` 拦截 |
| AC-17 | **执行端离线降级**：控制面不可达时执行端行为 | 不产生任何未经许可的写操作（fail-closed） |

---

## 12. 落地排期（单人视角，务实版）

需求文档给 P0 4–6 周。以单人开发 + 首次集成 Claude Code hook 的实际情况，**6 周是乐观值，7–8 周是可信值**。下面按 8 周排，前 6 周完成"可演示闭环"，后 2 周补安全与验收。

| 周 | 里程碑 | 交付物 | 完成判据 |
|---|---|---|---|
| W1 | 骨架 | monorepo、`packages/protocol`（状态机+事件 schema）、控制面 PG migrate、配对接口 | 能配对、能建 task 记录（假数据） |
| W2 | 解析 + 计划 | Planner（DeepSeek JSON mode）、置信度打分、Plan Card 生成、澄清卡 | 20 条模糊指令回归集跑通（AC-08 达标） |
| W3 | 执行端最小闭环 | daemon、WSS 出向连接、worktree、`claude -p` 打通、里程碑映射 | 手机发出一句话 → 电脑真的跑起来 → 事件回流到 App |
| W4 | 状态机 + 快照 | 全状态转移、超时扫描、`/snapshot`、事件哈希链 | 断网 60s 重连一致（AC-04） |
| W5 | 审批与安全 | 双闸门、PolicyEngine、approval token、生物识别断言、审计 | 40 条危险变体全部拦截（AC-06） |
| W6 | 交付与通知 | diff 只读组件、文件下载、合并/回滚、通知脱敏 + 深链 | 完整走通 P1 画像的 5 次点击旅程 |
| W7 | 加固 | checkpoint 续跑、预算守卫、休眠防护、设备吊销 | AC-13 / AC-14 通过 |
| W8 | 验收 | 15+2 项验收脚本化（Maestro + Jest + 注入测试）、性能调优 | 全部 AC 有自动化或可复现步骤 |

**可以砍的部分（如果只有 6 周）**：审计导出、diff 语法高亮、文件在线预览、多任务排队（P0 本来只跑 1 个任务）。**不能砍的**：W5 整周。安全项前置是需求文档明确的判定原则，砍 W5 等于把 P0 变成玩具。

### 12.1 技术风险预警（按发生概率排序）

| 风险 | 概率 | 影响 | 预案 |
|---|---|---|---|
| Claude Code hook 契约版本变动 | 高 | 拦截失效 | PolicyEngine 做成纯函数，hook bridge 只是薄适配层；锁 CLI 版本 + 启动自检（发一条测试命令验证 hook 生效，失败则拒绝启动） |
| stream-json 事件结构不稳 | 中高 | 里程碑错乱 | 解析层加"未知事件不致命"策略；单测固定几份真实样本 |
| 手机推送到达率（国产 ROM） | 高 | 通知即界面失效 | 主用厂商推送通道（小米/华为/OPPO）或自建长连降级；App 内"未读角标"兜底 |
| 长任务被系统杀（macOS App Nap / Linux cgroup） | 中 | AC-13 失败 | caffeinate 包住 + systemd 独立 unit + 心跳告警 |
| 弱网下 diff 拉取卡死 | 中 | 首屏假死 | diff 分块 + 单文件懒加载 + 超时降级为 `--stat` 摘要 |

---

## 13. 与需求文档的差异清单（供评审确认）

| # | 需求原文 | 本方案 | 原因 |
|---|---|---|---|
| 1 | "中继服务只转发密文" | 元数据明文 + 产物密文 | 否则控制面无法做状态机/超时/脱敏通知（§2） |
| 2 | "P0 不做通知内决策" | 同意，但预留 action 字段 | 把 P1 改造成本压到最低（§2） |
| 3 | 状态机含 `needs_review` | 实现为 `done + review_required` | 避免状态爆炸，行为等价 |
| 4 | "计划待批准 30 分钟转 paused" | 同意，但用扫表实现而非定时器 | 多实例部署下定时器不可靠 |
| 5 | "生物识别二次确认" | 增强为"生物识别 + 设备私钥签名断言" | 客户端布尔值在越狱/Web 容器下不可信（R4） |
| 6 | §4.4 超时"步骤审批 10 分钟" | 同意；过期后令牌作废，用户点旧卡片提示"已过期，重新发起" | 避免长尾误批 |
| 7 | 未定义"执行许可" | 新增 `execution_permit` | 令牌管单动作，还需要管预算与范围 |

---

## 14. 关键代码骨架（可直接开工的四个文件）

### 14.1 `packages/protocol/src/state.ts` —— 状态机的唯一来源

```ts
export const STATES = ['draft','clarifying','plan_pending','queued','running',
  'step_pending','paused','blocked','done','failed','cancelled','rolled_back'] as const;
export type State = typeof STATES[number];

// 显式列出所有合法转移；任何不在表里的转移都会被 stateMachine.assert() 拒绝
export const TRANSITIONS: Record<State, Partial<Record<State, string[]>>> = {
  draft:        { clarifying: ['parse.low_confidence'], plan_pending: ['parse.ok'] },
  clarifying:   { plan_pending: ['decision.clarify_answer'], blocked: ['timeout.clarify'] },
  plan_pending: { queued: ['decision.approve_plan'], paused: ['decision.reject_plan','timeout.plan'] },
  queued:       { running: ['executor.claimed'], blocked: ['executor.offline'] },
  running:      { step_pending: ['executor.approval_required'], done: ['executor.completed'],
                  failed: ['executor.failed'], paused: ['timeout.heartbeat_stale'],
                  cancelled: ['decision.cancel'] },
  step_pending: { running: ['decision.approve_step','decision.skip_step'], paused: ['timeout.step'] },
  paused:       { running: ['decision.resume'], cancelled: ['decision.cancel'] },
  blocked:      { queued: ['decision.retarget'], cancelled: ['decision.cancel'] },
  done:         { rolled_back: ['decision.rollback'] },
  failed:       { rolled_back: ['decision.rollback'] },
  cancelled:    {}, rolled_back: {},
};
```

### 14.2 `apps/executor/src/policy/rules.ts` —— 危险清单（可对抗变形）

```ts
export const DANGEROUS_RULES = [
  { id:'DEL', level:'L3' as const,
    match:(a:Action)=> a.kind==='delete' || (a.kind==='shell' && /^(rm|rmdir|truncate|shred)$/.test(a.argv![0])),
    summary:'删除文件' },
  { id:'FORCE_PUSH', level:'L3' as const,
    match:(a:Action)=> a.kind==='git' && a.argv?.[0]==='push'
      && a.argv.some(t=> /^(--force|-f)$/.test(t) || t.startsWith('+')),
    summary:'强制推送' },
  { id:'SYS_PKG', level:'L3' as const,
    match:(a:Action)=>{
      if (a.kind!=='shell') return false;
      const bin = a.argv![0];
      if (/^(apt|apt-get|yum|dnf|dnf5|brew|apk)$/.test(bin)) return true;  // 系统包管理器
      const isGlobal = a.argv!.includes('-g') || a.argv!.includes('--global');
      return /^(npm|pnpm|yarn)$/.test(bin) && isGlobal;                     // 全局 Node 包
    },
    summary:'安装系统级依赖' },
  { id:'PROD_TOUCH', level:'L3' as const,
    match:(a:Action)=> (a.paths??[]).some(p=> a.scopeProdHints?.some(h=>p.includes(h))),
    summary:'修改生产配置' },
  { id:'OUTBOUND_MSG', level:'L3' as const,
    match:(a:Action)=> /\b(send|mail|publish|tweet)\b/i.test(a.tool) || (a.kind==='net' && a.method==='POST'),
    summary:'对外发送内容' },
];
```

### 14.3 `apps/control-plane/src/modules/event/log.ts` —— 事件写入与哈希链

```ts
export async function appendEvent(tx: Tx, taskId: string, e: NewEvent) {
  const { seq, hash: prevHash } = (await tx.oneOrNone(
    `SELECT seq, hash FROM events WHERE task_id=$1 ORDER BY seq DESC LIMIT 1`, [taskId]))
    ?? { seq: 0, hash: GENESIS };
  const body = canonicalizeJson({ taskId, seq: seq+1, ...e, prevHash });
  const hash = sha256(prevHash + body);
  await tx.none(
    `INSERT INTO events (task_id,seq,type,payload,actor,prev_hash,hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`, [taskId, seq+1, e.type, e.payload, e.actor, prevHash, hash]);
  return { seq: seq+1, hash };
}
```

### 14.4 `apps/mobile/src/api/client.ts` —— 快照驱动的状态同步

```ts
export async function syncTask(taskId: string) {
  const snap = await api.get(`/v1/tasks/${taskId}/snapshot`);
  const cached = store.get(taskId);
  if (cached && cached.as_of_seq >= snap.as_of_seq) return;   // 丢掉乱序的旧快照
  store.setTask(taskId, snap);                                // 服务端状态直接覆盖，不做合并
  outbox.dropConfirmed(snap.as_of_seq);                       // 已生效的决策出队
}
```

---

## 15. 下一步建议

1. **先定 §2 的三条张力**：这是唯一可能导致返工的地方，需要产品侧确认（尤其"元数据明文"是否可接受）。
2. **W1 就写 `packages/protocol`**：状态机与事件 schema 一天能写完，但省下的联调时间以周计。
3. **W3 前先做 hook 探针**：用一个 20 行脚本验证当前 Claude Code 版本能否 deny 一次 `rm`，验证通过后再动架构。若 hook 不可用，整个安全模型要换方案（改为"执行端自己包一层 Bash 工具"），这是最需要提前证伪的假设。
4. **验收脚本与功能同步写**：AC-04/05/06/13 都是"事后补测会很痛"的类型。
