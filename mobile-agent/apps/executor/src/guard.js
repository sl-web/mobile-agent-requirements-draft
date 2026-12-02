/**
 * 统一的「执行前守卫」：runner 与 hook 桥共用同一段逻辑。
 * 任何要落地的动作都必须过这里，这是「0 例可跳过二次确认」的物理保证。
 */
import { evaluate } from './policy/engine.js';

export function createGuard({ client, emit, taskId }) {
  /**
   * @returns {{ok:boolean, reason?:string, verdict?:any}}
   */
  return async function guard({ tool, params, cwd, scope, stepId, stepIndex, token }) {
    const v = evaluate({ tool, params, cwd, scope });

    if (v.verdict === 'allow') return { ok: true, verdict: v };

    if (v.verdict === 'deny') {
      emit({
        type: 'action_denied',
        taskId,
        reason: v.summary,
        rule: v.rule,
        action: { summary: v.summary, digest: v.digest, risk: v.level },
      });
      return { ok: false, reason: v.summary, verdict: v, denied: true };
    }

    // need_approval —— 先看调用方是否已经带了合法令牌
    let approvalToken = token;
    if (!approvalToken) {
      emit({
        type: 'approval_required',
        taskId,
        stepIndex,
        action: {
          stepId,
          summary: v.summary,
          digest: v.digest,
          risk: v.level,
          rule: v.rule,
          descriptor: v.action,
        },
      });
      try {
        approvalToken = await client.waitApproval(stepId);
      } catch (err) {
        emit({ type: 'failed', taskId, error: '等待审批超时，任务已暂停' });
        return { ok: false, reason: 'APPROVAL_TIMEOUT', verdict: v };
      }
    }

    // ① 本地验签 + ② 摘要必须与「此刻要执行的动作」一致 + ③ 原子核销
    const claims = client.verifyToken(approvalToken);
    if (!claims) {
      emit({ type: 'action_denied', taskId, reason: '令牌验签失败', rule: 'BAD_TOKEN', action: { digest: v.digest } });
      return { ok: false, reason: 'BAD_TOKEN', verdict: v, denied: true };
    }
    if (claims.ad !== v.digest) {
      emit({
        type: 'action_denied',
        taskId,
        reason: '批准的动作与实际要执行的动作不一致',
        rule: 'DIGEST_MISMATCH',
        action: { digest: v.digest, approved: claims.ad },
      });
      return { ok: false, reason: 'DIGEST_MISMATCH', verdict: v, denied: true };
    }
    const redeemed = await client.redeem(claims.jti);
    if (!redeemed.ok) {
      emit({ type: 'action_denied', taskId, reason: `令牌不可用：${redeemed.reason}`, rule: 'TOKEN_UNUSABLE', action: { digest: v.digest } });
      return { ok: false, reason: redeemed.reason, verdict: v, denied: true };
    }

    return { ok: true, verdict: v };
  };
}
