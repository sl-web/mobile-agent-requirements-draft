/**
 * 审批服务：执行许可（permit）+ 单动作令牌（approval token）+ 挑战码（challenge）。
 *
 * 安全模型的三条不变量：
 *   1. 令牌里带 action_digest —— 批的是「这个动作」，不是「这个任务」
 *   2. 令牌单次核销（used_at 条件更新）—— 重放无效
 *   3. 令牌只在收到「生物识别签名断言」后才签发 —— 客户端布尔值不可信
 */
import { issueJws, verifyJws, randomId, randomSecret, actionDigest } from '#crypto';
import { now } from './db.js';

const PERMIT_TTL = 4 * 3600;
const TOKEN_TTL = { L3: 60, default: 120 };
const CHALLENGE_TTL_MS = 120_000;

export function createApprovals(db, keys) {
  return {
    issuePermit(task, plan) {
      return issueJws(
        {
          typ: 'permit',
          task: task.id,
          planVersion: plan.version,
          risk: task.risk_level,
          mode: task.mode,
          maxMinutes: task.budget_json ? JSON.parse(task.budget_json).max_minutes : 15,
          maxFiles: task.budget_json ? JSON.parse(task.budget_json).max_files : 10,
          maxCostCny: task.budget_json ? JSON.parse(task.budget_json).max_cost_cny : 5,
        },
        keys.privateKey,
        PERMIT_TTL,
      );
    },

    verifyPermit(token) {
      const c = verifyJws(token, keys.publicKey);
      return c && c.typ === 'permit' ? c : null;
    },

    /** 客户端点开审批卡时拿到的挑战码，签断言时必须带上它（防重放到别的动作上） */
    createChallenge({ taskId, stepId, digest }) {
      const id = randomId('chl_');
      const nonce = randomSecret(16);
      db.prepare('INSERT INTO challenges (id, task_id, step_id, action_digest, nonce, expires_at) VALUES (?,?,?,?,?,?)').run(
        id,
        taskId,
        stepId,
        digest,
        nonce,
        now() + CHALLENGE_TTL_MS,
      );
      return { id, nonce, expiresAt: now() + CHALLENGE_TTL_MS };
    },

    /** 校验断言里的挑战码：必须未过期、未使用、且摘要完全一致 */
    checkChallenge({ id, nonce, digest }) {
      const row = db.prepare('SELECT * FROM challenges WHERE id = ?').get(id);
      if (!row) return { ok: false, reason: 'CHALLENGE_NOT_FOUND' };
      if (row.used_at) return { ok: false, reason: 'CHALLENGE_USED' };
      if (row.expires_at < now()) return { ok: false, reason: 'CHALLENGE_EXPIRED' };
      if (row.action_digest !== digest) return { ok: false, reason: 'DIGEST_MISMATCH' };
      if (nonce && row.nonce !== nonce) return { ok: false, reason: 'NONCE_MISMATCH' };
      return { ok: true, row };
    },

    consumeChallenge(id) {
      const info = db.prepare('UPDATE challenges SET used_at = ? WHERE id = ? AND used_at IS NULL').run(now(), id);
      return info.changes === 1;
    },

    issueToken({ taskId, stepId, digest, confirmMethod, riskLevel = 'L2' }) {
      const jti = randomId('apr_');
      const ttl = riskLevel === 'L3' ? TOKEN_TTL.L3 : TOKEN_TTL.default;
      const expiresAt = now() + ttl * 1000;
      db.prepare(
        'INSERT INTO approvals (jti, task_id, step_id, action_digest, confirm_method, scope, issued_at, expires_at) VALUES (?,?,?,?,?,?,?,?)',
      ).run(jti, taskId, stepId, digest, confirmMethod, 'act_once', now(), expiresAt);
      const token = issueJws({ typ: 'approval', jti, ad: digest, task: taskId, step: stepId, scope: 'act_once' }, keys.privateKey, ttl);
      return { jti, token, expiresAt };
    },

    /** 原子核销：并发/重放只有一个能拿到 changes=1 */
    redeem(jti) {
      const row = db.prepare('SELECT * FROM approvals WHERE jti = ?').get(jti);
      if (!row) return { ok: false, reason: 'TOKEN_NOT_FOUND' };
      if (row.expires_at < now()) return { ok: false, reason: 'TOKEN_EXPIRED' };
      const info = db.prepare('UPDATE approvals SET used_at = ? WHERE jti = ? AND used_at IS NULL').run(now(), jti);
      if (info.changes !== 1) return { ok: false, reason: 'TOKEN_ALREADY_USED' };
      return { ok: true, row };
    },

    /** 执行端本地校验（不依赖控制面在线）：签名 + 过期 + 摘要一致 */
    verifyToken(token, expectedDigest) {
      const c = verifyJws(token, keys.publicKey);
      if (!c || c.typ !== 'approval') return { ok: false, reason: 'BAD_SIGNATURE' };
      if (c.ad !== expectedDigest) return { ok: false, reason: 'DIGEST_MISMATCH' };
      return { ok: true, claims: c };
    },

    digestOf(descriptor) {
      return actionDigest(descriptor);
    },
  };
}
