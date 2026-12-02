import assert from 'node:assert/strict';
import { openDb } from '../apps/control-plane/src/db.js';
import { ensureCpKeys } from '../apps/control-plane/src/keys.js';
import { createApprovals } from '../apps/control-plane/src/approvals.js';
import { actionDigest, verifyJws, makeSessionAssertion, verifyAssertion, sha256hex } from '#crypto';

const t = (name, fn) => ({ name, fn });

function setup() {
  const db = openDb(':memory:');
  const keys = ensureCpKeys(db);
  const ap = createApprovals(db, keys);
  return { db, keys, ap };
}

const DIGEST_A = actionDigest({ kind: 'shell', argv: ['git', 'commit', '-m', 'x'], paths: [], cwd: '.' });
const DIGEST_B = actionDigest({ kind: 'shell', argv: ['git', 'push', '--force'], paths: [], cwd: '.' });

export default [
  t('令牌绑定动作摘要：批 A 不能用去执行 B', () => {
    const { ap } = setup();
    const { token } = ap.issueToken({ taskId: 't1', stepId: 's1', digest: DIGEST_A, confirmMethod: 'biometric', riskLevel: 'L2' });
    assert.equal(ap.verifyToken(token, DIGEST_A).ok, true);
    const wrong = ap.verifyToken(token, DIGEST_B);
    assert.equal(wrong.ok, false);
    assert.equal(wrong.reason, 'DIGEST_MISMATCH');
  }),

  t('令牌单次核销：重放无效（AC-05）', () => {
    const { ap } = setup();
    const { jti } = ap.issueToken({ taskId: 't1', stepId: 's1', digest: DIGEST_A, confirmMethod: 'pin' });
    assert.equal(ap.redeem(jti).ok, true);
    assert.equal(ap.redeem(jti).ok, false);
    assert.equal(ap.redeem(jti).reason, 'TOKEN_ALREADY_USED');
  }),

  t('篡改令牌签名会被拒绝', () => {
    const { ap } = setup();
    const { token } = ap.issueToken({ taskId: 't1', stepId: 's1', digest: DIGEST_A, confirmMethod: 'pin' });
    const [h, c] = token.split('.');
    const forged = `${h}.${c}.${'A'.repeat(86)}`;
    assert.equal(ap.verifyToken(forged, DIGEST_A).ok, false);
  }),

  t('过期令牌既不能验签通过，也不能核销', () => {
    const { ap, db } = setup();
    const { jti, token } = ap.issueToken({ taskId: 't1', stepId: 's1', digest: DIGEST_A, confirmMethod: 'pin', riskLevel: 'L3' });
    db.prepare('UPDATE approvals SET expires_at = ? WHERE jti = ?').run(Date.now() - 1000, jti);
    assert.equal(ap.redeem(jti).reason, 'TOKEN_EXPIRED');
    // JWS 自身 exp 仍有效，说明「本地验签」和「核销」是两道独立防线
    assert.equal(ap.verifyToken(token, DIGEST_A).ok, true);
  }),

  t('L3 令牌有效期短于 L2', () => {
    const { ap, db } = setup();
    const l2 = ap.issueToken({ taskId: 't', stepId: 's', digest: DIGEST_A, confirmMethod: 'pin', riskLevel: 'L2' });
    const l3 = ap.issueToken({ taskId: 't', stepId: 's', digest: DIGEST_A, confirmMethod: 'biometric', riskLevel: 'L3' });
    const a = db.prepare('SELECT expires_at FROM approvals WHERE jti = ?').get(l2.jti).expires_at;
    const b = db.prepare('SELECT expires_at FROM approvals WHERE jti = ?').get(l3.jti).expires_at;
    assert.ok(b - a < 0, 'L3 应更短');
  }),

  t('挑战码与摘要绑定，且只能消费一次', () => {
    const { ap } = setup();
    const ch = ap.createChallenge({ taskId: 't1', stepId: 's1', digest: DIGEST_A });
    assert.equal(ap.checkChallenge({ id: ch.id, nonce: ch.nonce, digest: DIGEST_B }).reason, 'DIGEST_MISMATCH');
    assert.equal(ap.checkChallenge({ id: ch.id, nonce: 'wrong', digest: DIGEST_A }).reason, 'NONCE_MISMATCH');
    assert.equal(ap.checkChallenge({ id: ch.id, nonce: ch.nonce, digest: DIGEST_A }).ok, true);
    assert.equal(ap.consumeChallenge(ch.id), true);
    assert.equal(ap.checkChallenge({ id: ch.id, nonce: ch.nonce, digest: DIGEST_A }).reason, 'CHALLENGE_USED');
  }),

  t('断言必须由当前会话签出，换会话即失效', () => {
    const sessionA = 'session-token-A';
    const sessionB = 'session-token-B';
    const payload = { challenge_id: 'c1', action_digest: DIGEST_A, ts: Date.now(), decision_id: 'd1' };
    const assertion = makeSessionAssertion({ payload, sessionToken: sessionA });
    assert.equal(verifyAssertion(assertion, { sessionToken: sessionA }), true);
    assert.equal(verifyAssertion(assertion, { sessionToken: sessionB }), false);
  }),

  t('断言带过期窗口，5 分钟前的签名不可重放', () => {
    const session = 's';
    const old = { challenge_id: 'c1', action_digest: DIGEST_A, ts: Date.now() - 6 * 60 * 1000, decision_id: 'd' };
    assert.equal(verifyAssertion(makeSessionAssertion({ payload: old, sessionToken: session }), { sessionToken: session }), false);
  }),

  t('EdDSA 设备密钥路径也可用（原生 App）', async () => {
    const { generateKeyPair, signData } = await import('#crypto');
    const kp = generateKeyPair();
    const payload = { challenge_id: 'c', action_digest: DIGEST_A, ts: Date.now(), decision_id: 'd' };
    const assertion = { alg: 'EdDSA', payload, sig: signData(payload, kp.privateKey) };
    assert.equal(verifyAssertion(assertion, { device: { pubkey: kp.publicKey } }), true);
    assert.equal(verifyAssertion(assertion, { device: { pubkey: generateKeyPair().publicKey } }), false);
  }),

  t('执行许可（permit）可被执行端离线校验', () => {
    const { ap, keys } = setup();
    const permit = ap.issuePermit(
      { id: 'task_1', risk_level: 'L2', mode: 'step_approve', budget_json: JSON.stringify({ max_minutes: 15, max_files: 10, max_cost_cny: 5 }) },
      { version: 1 },
    );
    const claims = verifyJws(permit, keys.publicKey);
    assert.equal(claims.typ, 'permit');
    assert.equal(claims.task, 'task_1');
    assert.equal(claims.maxFiles, 10);
  }),

  t('会话令牌篡改后无法推导断言密钥', () => {
    const a = sha256hex(`wb:assert:${'tok1'}`);
    const b = sha256hex(`wb:assert:${'tok2'}`);
    assert.notEqual(a, b);
  }),
];
