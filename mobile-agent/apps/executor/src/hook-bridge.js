#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook 入口（薄客户端，不含业务逻辑）。
 *
 * 契约注意：不同版本 Claude Code 的 hook 返回格式不同（exit code vs JSON 字段），
 * 所以这里同时输出两套字段，并在不可达时 **fail-closed**（拒绝）。
 * 上线前必须用真实 CLI 版本跑一次探针确认 —— 这是设计文档列出的头号风险。
 */
const port = process.env.WB_BRIDGE_PORT;
const failClosed = (reason) => {
  process.stdout.write(JSON.stringify({ permissionDecision: 'deny', permissionDecisionReason: reason, decision: 'block', reason }) + '\n');
  process.exit(0);
};

if (!port) failClosed('执行端未就绪（缺少 WB_BRIDGE_PORT），已按安全默认拒绝');

const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', async () => {
  let raw = {};
  try {
    raw = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    failClosed('hook 输入无法解析，已按安全默认拒绝');
  }

  const payload = {
    tool: raw.tool_name ?? raw.toolName ?? raw.tool ?? '',
    params: raw.tool_input ?? raw.toolInput ?? raw.params ?? {},
    cwd: raw.cwd ?? process.cwd(),
  };

  try {
    const res = await fetch(`http://127.0.0.1:${port}/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(11 * 60 * 1000),
    });
    const out = await res.json();
    process.stdout.write(
      JSON.stringify({
        permissionDecision: out.permissionDecision,
        permissionDecisionReason: out.permissionDecisionReason ?? '',
        decision: out.permissionDecision === 'allow' ? 'approve' : 'block',
        reason: out.permissionDecisionReason ?? '',
      }) + '\n',
    );
    process.exit(0);
  } catch (err) {
    failClosed(`审批桥不可达（${err.message}），已按安全默认拒绝`);
  }
});
