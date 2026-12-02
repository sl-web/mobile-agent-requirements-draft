# 移动端「对话式任务助理」· P0 实现

对应设计文档：`../mobile-agent-system-design.md`

一句话：在手机上用自然语言对电脑上的 Agent 下达任务，远程完成"看得见、批得动、收得回"的工作。

**零运行时依赖**：只用 Node 22 标准库（含内置 `node:sqlite`）。不需要 `npm install`，克隆下来直接跑。

---

## 快速开始

```bash
node -v            # 需要 >= 22.5（用到 node:sqlite）

npm run demo       # 端到端演示：一句话 → 计划 → 批准 → 拦截 → 完成 → 合并
npm test           # 76 项测试（协议 / 策略 / 审批 / 集成）
```

手工体验手机端原型：

```bash
npm run serve                    # 一条命令起控制面 + 执行端（首次自动初始化）
# 浏览器打开 http://127.0.0.1:4320/
```

也可以分两个终端起（便于分别看日志）：

```bash
npm run seed                     # 仅首次：准备演示项目与设备
npm run cp                       # 终端 1：控制面 http://127.0.0.1:4320
npm run executor                 # 终端 2：执行端（出向连接）
```

原型首页是**收件箱**（不是聊天列表）。点右下角 `+` 发起任务，或直接点「危险示例」看 L3 拦截。
首次打开会自动完成演示配对；生产环境（`WB_DEV=0`）会回落到扫码配对页。

## 装到手机上（PWA）

原型本身是一个 PWA，可以添加到手机主屏，全屏启动、无地址栏、断网还能开。

```bash
npm run cert      # 生成本地 CA 与服务器证书（只需一次，证书存在 certs/，重置 data 不会丢）
npm run serve     # 启动后日志会打印 https://<本机IP>:4443/
```

然后：

1. 把 `certs/ca.crt` 传到手机并安装信任
   - **Android**：设置 → 安全 → 加密与凭据 → 安装证书 → CA 证书（装完 Chrome 会提示「网络可能被监控」，属正常）
   - **iOS**：用 Safari 下载 → 设置 → 通用 → VPN与设备管理 安装描述文件 → 再到 设置 → 通用 → 关于本机 → 证书信任设置 里打开完全信任
2. 手机浏览器打开 `https://<本机IP>:4443/`
3. 菜单里选「添加到主屏幕」（iOS 必须在 Safari 里手动操作，不会自动弹）

**为什么必须 HTTPS**：service worker 只在安全上下文里注册，`http://192.168.x.x` 不算。而 service worker 没了，就没有「秒开 + 离线」，也装不成 PWA。

**为什么必须信任 CA**：自签证书如果只是点「继续访问」，浏览器会把该站点标记为不安全，仍然不给安全上下文，service worker 照样注册失败。必须真正信任根证书。

缓存策略刻意分成三类，避免把审批状态缓存成旧的：

| 请求 | 策略 | 原因 |
|---|---|---|
| `/v1/*` 接口 | 完全不拦截 | 任务状态与审批必须来自服务端，缓存会造成「看到旧状态去批准」 |
| 页面导航 | network-first | 保证拿到最新前端，断网时回退缓存 |
| 静态资源 | stale-while-revalidate | 先用缓存秒开，后台静默更新 |


---

## 实现了什么

| 设计文档章节 | 实现位置 | 状态 |
|---|---|---|
| §4 状态机 + 显式转移表 | `packages/protocol/src/states.js` | ✅ 12 状态 / 31 条转移，非法转移抛错 |
| §3 指令解析（三阶段 + 置信度） | `apps/control-plane/src/planner.js` | ✅ 启发式 + DeepSeek 可选；`confidence<0.55` 强制只出澄清卡 |
| §4.1 风险定档（双闸门） | `protocol/risk.js` + `executor/src/policy/` | ✅ 规则表只升不降；动作级拦截在 hook |
| §6.3 审批令牌绑定动作摘要 | `apps/control-plane/src/approvals.js` | ✅ 摘要绑定 + 单次核销 + 生物识别断言 |
| §4.4 超时策略 | `apps/control-plane/src/scheduler.js` | ✅ 扫表 + 咨询语义，不用 per-task 定时器 |
| §5.1 事件日志哈希链 | `apps/control-plane/src/events.js` | ✅ `seq` 单调 + 逐条可验 |
| §5.4 快照 / 幂等 | `tasks.js` `snapshot()` / `decisions` 表 | ✅ `as_of_seq` + `decision_id` 主键 |
| §5.2 里程碑折叠 | `protocol/events.js` | ✅ 6 类里程碑，原始输出不下发 |
| §7 异常与澄清 | `tasks.js` + `planner.js` | ✅ 澄清 3 轮上限、失败重试 ≤2 次即停 |
| §8.1 配对与设备 | `apps/control-plane/src/pairing.js` | ✅ 60 秒码 + 双端确认 + 吊销立即生效 |
| §8.4 审计 | `apps/control-plane/src/audit.js` | ✅ 只追加 + 哈希链 + 记录确认方式 |
| §9 通知脱敏 | `protocol/notify.js` | ✅ 白名单变量，越界抛错不降级 |
| §10 移动端交互 | `apps/mobile-web/` | ✅ PWA（可装主屏 / 离线可用 / 收件箱·计划卡·审批卡·结果卡 / 长按 + 倒计时） |
| §7.4 worktree 隔离 | `apps/executor/src/workspace.js` | ✅ 独立分支 + stash 式 checkpoint |

## 三个核心不变量（可在测试里看到）

**1. 批准的是动作，不是任务。**
令牌里带 `action_digest = sha256(规范化动作)`。执行端在执行前重算摘要，不一致直接拒绝。测试 `审批令牌绑定动作摘要` 与 `完整闭环`（用假摘要批准 → 409 `DIGEST_MISMATCH`）覆盖。

**2. 令牌单次核销。**
`UPDATE approvals SET used_at=? WHERE jti=? AND used_at IS NULL`，并发/重放只有一个能成功。

**3. 拦截发生在执行端，不在计划端。**
`apps/executor/src/policy/` 是纯函数，`tests/policy.test.js` 用 26 条危险命令变体（`rm -rf`、`git push --force`、`+refspec`、`docker restart`、`curl -X POST`、路径逃逸、复合命令）逐一注入，**零放行**。

---

## 与设计文档的偏差（都是刻意的）

| 项 | 文档 | 实现 | 原因 |
|---|---|---|---|
| 数据库 | PostgreSQL 16 | `node:sqlite` | 保持零依赖、开箱即跑；语义等价（唯一索引 + 条件更新 + 事务）。PG 版 DDL 在文档 §8.2，迁移只需换驱动 |
| 实时通道 | WSS | 自写最小 WebSocket（`packages/channel`） | 避免 `ws` 依赖；只实现文本帧 + ping/pong + close，接口与 `ws` 一致，生产可直接替换 |
| 移动端 | React Native | PWA（同构交互，可装主屏） | RN/Flutter 需在本机构建，当前环境内存不足；PWA 零构建、可直接装机验证，交互约束（单主操作、无百分比、长按+倒计时）已实现 |
| Agent 执行 | Claude Code | 双驱动 | `drivers/claude-code.js` 走真实 CLI（`-p --output-format stream-json` + PreToolUse hook）；环境无 `claude` 时回落到 `drivers/simulated.js`，后者会**真的改文件、真的跑测试、真的 commit** |
| 一键配对 | — | `POST /v1/dev/pair`（`WB_DEV=0` 关闭） | 仅为浏览器原型方便；生产必须关闭，否则等于绕过双端确认 |

## 尚未验证的部分（诚实说明）

1. **Claude Code hook 契约**：`hook-bridge.js` 同时输出两套字段（`permissionDecision` 与 `decision`）并 fail-closed，但**没有在真实 CLI 上跑过**。这是设计文档列的头号风险，上真机第一天就该做探针：用一条 `rm` 验证能否被 deny。
2. **推送**：P0 用「落库 + 客户端轮询」模拟 APNs/FCM，`notify.js` 的 `transport` 是替换点。
3. **端到端加密**：产物目前明文落盘，`artifacts.enc_algo='none'` 是预留字段。
4. **移动端是 PWA，不是原生 App**：可装主屏、可离线、全屏启动；但 iOS 的 Web Push 要求 16.4+ 且能力弱于原生，后台唤醒与角标这类体验要迁到 RN/Expo 或 Flutter 才补得齐。
5. **多机 / 定时 / 语音 / 通知内决策**：按 §12 属 P1，未实现。

## 目录

```
packages/
  protocol/   状态机、事件契约、校验、风险规则、通知模板（三端共用）
  crypto/     稳定序列化、动作摘要、Ed25519、紧凑 JWS、断言
  channel/    最小 WebSocket（RFC6455 子集）
apps/
  control-plane/  状态真相源：编排 / 审批 / 事件 / 审计 / 调度 / 配对
  executor/       守护进程：策略引擎 / worktree / 驱动 / checkpoint / hook 桥
  mobile-web/     手机端 PWA（无构建）：index.html / app.js / sw.js / manifest / 图标
demo-project/     演示用最小项目（含一个真实缺陷）
certs/            本地 CA 与服务器证书（npm run cert 生成，不入库）
scripts/          seed / demo / serve / make-cert
tests/            76 项测试
```

## 下一步建议

1. 用真实 `claude` 验证 hook 能否 deny（半天，决定安全模型是否成立）。
2. 把 `db.js` 换成 PG 驱动，跑一遍 `tests/e2e.test.js` 作为回归。
3. 接一个真实推送通道（APNs/FCM），把 `transport` 换掉。
4. 移动端从原型迁到 Expo，`apps/mobile-web/app.js` 的渲染分支可以 1:1 搬。
