/**
 * 任务编排：状态机 + 决策幂等 + 执行端事件折叠。
 * 这里是「唯一能写 tasks.state 的地方」。
 */
import { assertTransition, canTransition, stateVisual } from '#protocol';
import { randomId, verifyAssertion, actionDigest, mergeActionDescriptor } from '#crypto';
import { tx, j, s, now } from './db.js';
import { appendEvent } from './events.js';
import { audit } from './audit.js';
import { parseInstruction } from './planner.js';
import { saveArtifact } from './artifacts.js';

const colClean = (v) => (typeof v === 'boolean' ? (v ? 1 : 0) : v);

export function rowToTask(r) {
  if (!r) return null;
  return {
    id: r.id,
    goal: r.goal,
    target: j(r.target_json, {}),
    intent: r.intent,
    constraints: j(r.constraints_json, []),
    acceptance: j(r.acceptance_json, []),
    deliverable: r.deliverable,
    mode: r.mode,
    notify: r.notify,
    budget: j(r.budget_json, {}),
    budgetUsed: j(r.budget_used_json, {}),
    riskLevel: r.risk_level,
    riskHits: j(r.risk_hits_json, []),
    state: r.state,
    reviewRequired: !!r.review_required,
    approvedPlanVersion: r.approved_plan_version,
    planId: r.plan_id,
    executorId: r.executor_id,
    createdBy: r.created_by,
    confidence: r.confidence,
    stepIndex: r.step_index,
    stepTotal: r.step_total,
    checklist: j(r.checklist_json, []),
    pendingAction: j(r.pending_action_json, null),
    result: j(r.result_json, null),
    mergedAt: r.merged_at,
    version: r.version,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function getTask(db, id) {
  return rowToTask(db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
}

export function getPlan(db, taskId, version) {
  const r = version
    ? db.prepare('SELECT * FROM plans WHERE task_id = ? AND version = ?').get(taskId, version)
    : db.prepare('SELECT * FROM plans WHERE task_id = ? ORDER BY version DESC LIMIT 1').get(taskId);
  if (!r) return null;
  return {
    id: r.id,
    version: r.version,
    summary: r.summary,
    steps: j(r.steps_json, []),
    impact: j(r.impact_json, {}),
    rollback: r.rollback,
    acceptance: j(r.acceptance_json, []),
    status: r.status,
  };
}

export function latestSeq(db, taskId) {
  return db.prepare('SELECT COALESCE(MAX(seq),0) AS s FROM events WHERE task_id = ?').get(taskId).s;
}

function updateTask(db, id, fields) {
  const cols = Object.keys(fields);
  const sql = `UPDATE tasks SET ${cols.map((c) => `${c} = ?`).join(', ')}, version = version + 1, updated_at = ? WHERE id = ?`;
  db.prepare(sql).run(...cols.map((c) => colClean(fields[c])), now(), id);
}

export function createTaskService({ db, approvals, notifier, getGateway, llm, artifactDir }) {
  /** 状态转移的唯一入口：先校验转移合法性，再落库，再写事件 */
  function transition(taskId, to, eventType, { actor = 'system', payload = {}, patch = {} } = {}) {
    const task = getTask(db, taskId);
    if (!task) throw new Error(`任务不存在: ${taskId}`);
    assertTransition(task.state, to, eventType);
    updateTask(db, taskId, { ...patch, state: to });
    appendEvent(db, { taskId, type: eventType, payload, actor });
    return getTask(db, taskId);
  }

  function pickExecutor() {
    return db
      .prepare("SELECT * FROM devices WHERE kind = 'executor' AND status = 'active' ORDER BY paired_at DESC LIMIT 1")
      .get();
  }

  function projectRow(task) {
    return db.prepare('SELECT * FROM projects WHERE id = ?').get(task.target?.project) ?? null;
  }

  /** 下发执行任务：项目路径与作用域由控制面给出，执行端不再自行推断 */
  function runTaskMessage(t, plan, permit) {
    const pr = projectRow(t);
    return {
      type: 'run_task',
      task: { id: t.id, goal: t.goal, mode: t.mode, riskLevel: t.riskLevel, budget: t.budget, target: t.target },
      plan,
      permit,
      projectPath: pr?.repo_path ?? null,
      scope: pr ? j(pr.scope_json, {}) : {},
    };
  }

  function dispatch(task, msg) {
    const gw = getGateway?.();
    const executorId = task.executorId ?? pickExecutor()?.id;
    if (!gw || !executorId) return false;
    // taskId 统一在这里补，避免各调用点漏字段（曾导致合并时摘要算错、被自己的校验拦下）
    return gw.send(executorId, { taskId: task.id, ...msg });
  }

  async function create(rawGoal, deviceId) {
    const inst = await parseInstruction(db, rawGoal, { llm });
    const card = inst.card;
    const taskId = randomId('task_');
    const ts = now();

    tx(db, () => {
      db.prepare(
        `INSERT INTO tasks (id, goal, target_json, intent, constraints_json, acceptance_json, deliverable, mode, notify,
          budget_json, budget_used_json, risk_level, risk_hits_json, state, created_by, confidence, step_total, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        taskId,
        card.goal,
        s(card.target),
        card.intent,
        s(card.constraints),
        s(inst.kind === 'plan' ? inst.plan.acceptance : card.acceptance),
        card.deliverable,
        inst.mode,
        card.notify,
        s(card.budget),
        s({ minutes: 0, files: 0, cost: 0 }),
        inst.riskLevel,
        s(inst.riskHits),
        'draft',
        deviceId,
        inst.confidence,
        inst.kind === 'plan' ? inst.plan.steps.length : 0,
        ts,
        ts,
      );
      appendEvent(db, {
        taskId,
        type: 'task.created',
        actor: 'user',
        payload: { goal: card.goal, risk: inst.riskLevel, confidence: inst.confidence, source: inst.source ?? 'heuristic' },
      });
    });

    if (inst.kind === 'plan') {
      const planId = randomId('pln_');
      db.prepare(
        'INSERT INTO plans (id, task_id, version, summary, steps_json, impact_json, rollback, acceptance_json, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      ).run(planId, taskId, 1, inst.plan.summary, s(inst.plan.steps), s(inst.plan.impact), inst.plan.rollback, s(inst.plan.acceptance), 'pending', now());

      updateTask(db, taskId, {
        plan_id: planId,
        checklist_json: s(inst.plan.acceptance.map((t) => ({ text: t, status: 'pending' }))),
      });
      const t = transition(taskId, 'plan_pending', 'parse.ok', { actor: 'system', payload: { planVersion: 1 } });
      notifier.pushForTask(t, inst.project, 'plan_ready');
      audit(db, { actorDevice: deviceId, taskId, action: 'task.created', result: 'plan_pending' });
      return getTask(db, taskId);
    }

    const t = transition(taskId, 'clarifying', 'parse.low_confidence', {
      actor: 'system',
      payload: { questions: inst.clarification.questions },
    });
    notifier.pushForTask(t, inst.project, 'clarify_needed');
    audit(db, { actorDevice: deviceId, taskId, action: 'task.created', result: 'clarifying' });
    return getTask(db, taskId);
  }

  function snapshot(taskId) {
    const task = getTask(db, taskId);
    if (!task) return null;
    const plan = getPlan(db, taskId, task.approvedPlanVersion ?? undefined);
    const beat = db.prepare('SELECT * FROM heartbeats WHERE task_id = ?').get(taskId);
    const events = db
      .prepare('SELECT * FROM events WHERE task_id = ? ORDER BY seq DESC LIMIT 20')
      .all(taskId)
      .reverse()
      .map((e) => ({ seq: e.seq, type: e.type, payload: j(e.payload_json, {}), actor: e.actor, milestone: e.milestone, at: e.created_at }));

    let pending = null;
    if (task.state === 'clarifying') {
      const ev = db.prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'parse.low_confidence' ORDER BY seq DESC LIMIT 1").get(taskId);
      pending = { kind: 'clarify', questions: j(ev?.payload_json, {}).questions ?? [] };
    } else if (task.state === 'plan_pending') {
      pending = { kind: 'approve_plan', planVersion: plan?.version, summary: plan?.summary, risk: task.riskLevel };
    } else if (task.state === 'step_pending' && task.pendingAction) {
      pending = { kind: 'approve_step', ...task.pendingAction };
    } else if (task.state === 'paused') {
      pending = { kind: 'resume', hint: '任务已暂停，是否继续' };
    } else if (task.state === 'blocked') {
      pending = { kind: 'resume', hint: '执行端不可达，是否重试' };
    } else if (task.state === 'done') {
      pending = { kind: task.mergedAt ? 'archive' : 'merge', hint: task.mergedAt ? '已合并' : '改动待验收' };
    } else if (task.state === 'failed') {
      pending = { kind: 'retry', hint: '是否重试或回滚' };
    }

    return {
      as_of_seq: latestSeq(db, taskId),
      state: task.state,
      visual: stateVisual(task.state),
      task: {
        id: task.id,
        goal: task.goal,
        target: task.target,
        intent: task.intent,
        riskLevel: task.riskLevel,
        riskHits: task.riskHits,
        mode: task.mode,
        budget: task.budget,
        budgetUsed: task.budgetUsed,
        confidence: task.confidence,
        reviewRequired: task.reviewRequired,
        checklist: task.checklist,
      },
      progress: {
        stepIndex: task.stepIndex,
        stepTotal: task.stepTotal,
        lastBeatSecondsAgo: beat ? Math.round((now() - beat.last_beat_at) / 1000) : null,
        // 明确不使用百分比（需求 §5.5）
      },
      plan,
      pending,
      events,
      result: task.result,
      mergedAt: task.mergedAt,
    };
  }

  function inbox() {
    const actionable = db
      .prepare("SELECT * FROM tasks WHERE state IN ('clarifying','plan_pending','step_pending') ORDER BY updated_at DESC LIMIT 50")
      .all()
      .map(rowToTask);
    const recent = db
      .prepare("SELECT * FROM tasks WHERE state IN ('done','failed') ORDER BY updated_at DESC LIMIT 10")
      .all()
      .map(rowToTask);
    const active = db
      .prepare("SELECT * FROM tasks WHERE state IN ('queued','running','paused','blocked') ORDER BY updated_at DESC LIMIT 20")
      .all()
      .map(rowToTask);
    const strip = (t) => ({
      id: t.id,
      goal: t.goal,
      state: t.state,
      visual: stateVisual(t.state),
      riskLevel: t.riskLevel,
      stepIndex: t.stepIndex,
      stepTotal: t.stepTotal,
      updatedAt: t.updatedAt,
      reviewRequired: t.reviewRequired,
    });
    return { actionable: actionable.map(strip), active: active.map(strip), recent: recent.map(strip) };
  }

  /** 决策：幂等入口 + 状态校验 + 副作用 */
  async function applyDecision(taskId, decision, ctx = {}) {
    const { deviceId, sessionToken } = ctx;
    const d = decision;

    // ① 幂等：同一个 decision_id 只处理一次
    const ins = db
      .prepare('INSERT INTO decisions (decision_id, task_id, kind, payload_json, device_id, client_ts, server_ts) VALUES (?,?,?,?,?,?,?) ON CONFLICT(decision_id) DO NOTHING')
      .run(d.decision_id, taskId, d.kind, s(d.payload ?? {}), deviceId ?? null, d.client_ts ?? now(), now());

    if (ins.changes === 0) {
      const prev = db.prepare('SELECT result_json FROM decisions WHERE decision_id = ?').get(d.decision_id);
      return { ok: true, replayed: true, result: j(prev?.result_json, {}) };
    }

    const task = getTask(db, taskId);
    if (!task) return { ok: false, error: 'TASK_NOT_FOUND' };

    let result = { ok: true };

    switch (d.kind) {
      case 'approve_plan': {
        if (task.state !== 'plan_pending') return fail('STATE_CONFLICT', `当前状态 ${task.state} 不能批准计划`);
        const plan = getPlan(db, taskId);
        const permit = approvals.issuePermit(task, plan);
        const t = transition(taskId, 'queued', 'decision.approve_plan', {
          actor: 'user',
          payload: { planVersion: plan.version, deviceId },
          patch: { approved_plan_version: plan.version },
        });
        const sent = dispatch(t, runTaskMessage(t, plan, permit));
        if (!sent) {
          transition(taskId, 'blocked', 'executor.offline', { actor: 'system', payload: { reason: '执行端未连接' } });
          notifier.push({ taskId, template: 'task_blocked', vars: { projectAlias: projectAlias(t) }, level: 'urgent' });
          result = { ok: true, blocked: true };
        }
        audit(db, { actorDevice: deviceId, taskId, action: 'approve_plan', result: sent ? 'queued' : 'blocked' });
        break;
      }

      case 'reject_plan': {
        if (task.state !== 'plan_pending') return fail('STATE_CONFLICT', `当前状态 ${task.state} 不能拒绝`);
        transition(taskId, 'paused', 'decision.reject_plan', { actor: 'user', payload: { reason: d.payload?.reason ?? null } });
        audit(db, { actorDevice: deviceId, taskId, action: 'reject_plan', result: 'paused' });
        break;
      }

      case 'approve_step': {
        if (task.state !== 'step_pending') return fail('STATE_CONFLICT', `当前状态 ${task.state} 无待审批步骤`);
        const pa = task.pendingAction;
        if (!pa) return fail('NO_PENDING_ACTION', '没有待审批动作');

        const a = d.payload?.assertion;
        const challengeId = d.payload?.challenge_id ?? a?.payload?.challenge_id;
        const digest = a?.payload?.action_digest;

        // ② 断言必须绑定「同一个挑战码 + 同一个动作摘要」
        if (!a) return fail('ASSERTION_REQUIRED', '缺少本地确认断言');
        if (digest !== pa.digest) return fail('DIGEST_MISMATCH', '确认的动作与待审批动作不一致');

        const chk = approvals.checkChallenge({ id: challengeId, nonce: d.payload?.nonce, digest });
        if (!chk.ok) return fail(chk.reason, '挑战码无效或已过期，请重新打开审批卡');

        const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(deviceId);
        if (!verifyAssertion(a, { device, sessionToken })) return fail('ASSERTION_INVALID', '本地确认断言验签失败');

        approvals.consumeChallenge(challengeId);
        const { token, jti, expiresAt } = approvals.issueToken({
          taskId,
          stepId: pa.stepId,
          digest: pa.digest,
          confirmMethod: a.alg === 'EdDSA' ? 'biometric' : 'pin',
          riskLevel: pa.risk,
        });

        dispatch(task, { type: 'approval_granted', stepId: pa.stepId, token });
        transition(taskId, 'running', 'decision.approve_step', {
          actor: 'user',
          payload: { stepId: pa.stepId, digest: pa.digest },
          patch: { pending_action_json: null },
        });
        audit(db, {
          actorDevice: deviceId,
          taskId,
          action: 'approve_step',
          targetDigest: pa.digest,
          result: `token:${jti}`,
          confirmMethod: a.alg === 'EdDSA' ? 'biometric' : 'pin',
        });
        result = { ok: true, expiresAt };
        break;
      }

      case 'skip_step': {
        if (task.state !== 'step_pending') return fail('STATE_CONFLICT', '没有待审批步骤');
        dispatch(task, { type: 'skip_step', stepId: task.pendingAction?.stepId });
        transition(taskId, 'running', 'decision.skip_step', { actor: 'user', payload: {}, patch: { pending_action_json: null } });
        audit(db, { actorDevice: deviceId, taskId, action: 'skip_step', result: 'running' });
        break;
      }

      case 'reject_step': {
        if (task.state !== 'step_pending') return fail('STATE_CONFLICT', '没有待审批步骤');
        dispatch(task, { type: 'cancel' });
        transition(taskId, 'failed', 'decision.reject_step', { actor: 'user', payload: {}, patch: { pending_action_json: null } });
        audit(db, { actorDevice: deviceId, taskId, action: 'reject_step', result: 'failed' });
        break;
      }

      case 'cancel': {
        if (!canTransition(task.state, 'cancelled', 'decision.cancel')) return fail('STATE_CONFLICT', `当前状态 ${task.state} 不能取消`);
        dispatch(task, { type: 'cancel' });
        transition(taskId, 'cancelled', 'decision.cancel', { actor: 'user', payload: {} });
        audit(db, { actorDevice: deviceId, taskId, action: 'cancel', result: 'cancelled' });
        break;
      }

      case 'resume': {
        if (task.state === 'paused') {
          transition(taskId, 'running', 'decision.resume', { actor: 'user', payload: {} });
          dispatch(task, { type: 'resume' });
        } else if (task.state === 'blocked') {
          const t = transition(taskId, 'queued', 'decision.resume', { actor: 'user', payload: {} });
          const plan = getPlan(db, taskId);
          const permit = approvals.issuePermit(t, plan);
          dispatch(t, runTaskMessage(t, plan, permit));
        } else {
          return fail('STATE_CONFLICT', `当前状态 ${task.state} 无需恢复`);
        }
        audit(db, { actorDevice: deviceId, taskId, action: 'resume', result: 'running' });
        break;
      }

      case 'retry': {
        if (!canTransition(task.state, 'queued', 'decision.retry')) return fail('STATE_CONFLICT', `当前状态 ${task.state} 不能重试`);
        const t = transition(taskId, 'queued', 'decision.retry', { actor: 'user', payload: {}, patch: { pending_action_json: null } });
        const plan = getPlan(db, taskId);
        const permit = approvals.issuePermit(t, plan);
        dispatch(t, runTaskMessage(t, plan, permit));
        audit(db, { actorDevice: deviceId, taskId, action: 'retry', result: 'queued' });
        break;
      }

      case 'rollback': {
        if (!canTransition(task.state, 'rolled_back', 'decision.rollback')) return fail('STATE_CONFLICT', `当前状态 ${task.state} 不能回滚`);
        dispatch(task, { type: 'rollback' });
        transition(taskId, 'rolled_back', 'decision.rollback', { actor: 'user', payload: {} });
        audit(db, { actorDevice: deviceId, taskId, action: 'rollback', result: 'rolled_back' });
        break;
      }

      case 'merge': {
        if (task.state !== 'done') return fail('STATE_CONFLICT', '任务未完成，不能合并');
        // 合并本身也是外部副作用：签发一个绑定 merge 动作的令牌，执行端校验后才动手
        const descriptor = mergeActionDescriptor(taskId);
        const digest = actionDigest(descriptor);
        const { token, jti } = approvals.issueToken({ taskId, stepId: 'merge', digest, confirmMethod: 'explicit_click', riskLevel: 'L2' });
        dispatch(task, { type: 'merge', token, digest });
        updateTask(db, taskId, { merged_at: now() });
        appendEvent(db, { taskId, type: 'decision.merge', actor: 'user', payload: { digest } });
        audit(db, { actorDevice: deviceId, taskId, action: 'merge', targetDigest: digest, result: `token:${jti}` });
        result = { ok: true, digest };
        break;
      }

      case 'clarify_answer': {
        if (task.state !== 'clarifying') return fail('STATE_CONFLICT', '当前不在澄清状态');
        const answer = String(d.payload?.answer ?? '').slice(0, 500);
        const merged = `${task.goal}（补充：${answer}）`;
        const inst = await parseInstruction(db, merged, { llm });

        if (inst.kind !== 'plan') {
          appendEvent(db, { taskId, type: 'decision.clarify_answer', actor: 'user', payload: { answer, stillAmbiguous: true } });
          appendEvent(db, { taskId, type: 'parse.low_confidence', actor: 'system', payload: { questions: inst.clarification.questions } });
          result = { ok: true, stillClarifying: true, questions: inst.clarification.questions };
          break;
        }

        const nextVersion = (db.prepare('SELECT COALESCE(MAX(version),0) AS v FROM plans WHERE task_id = ?').get(taskId).v ?? 0) + 1;
        const planId = randomId('pln_');
        db.prepare(
          'INSERT INTO plans (id, task_id, version, summary, steps_json, impact_json, rollback, acceptance_json, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
        ).run(planId, taskId, nextVersion, inst.plan.summary, s(inst.plan.steps), s(inst.plan.impact), inst.plan.rollback, s(inst.plan.acceptance), 'pending', now());

        appendEvent(db, { taskId, type: 'decision.clarify_answer', actor: 'user', payload: { answer } });
        const t = transition(taskId, 'plan_pending', 'parse.ok', {
          actor: 'system',
          payload: { planVersion: nextVersion },
          patch: {
            plan_id: planId,
            step_total: inst.plan.steps.length,
            risk_level: inst.riskLevel,
            mode: inst.mode,
            checklist_json: s(inst.plan.acceptance.map((x) => ({ text: x, status: 'pending' }))),
          },
        });
        notifier.pushForTask(t, null, 'plan_ready');
        break;
      }

      default:
        return fail('UNKNOWN_DECISION', `未知决策类型 ${d.kind}`);
    }

    db.prepare('UPDATE decisions SET result_json = ? WHERE decision_id = ?').run(s(result), d.decision_id);
    return result;

    function fail(code, message) {
      const r = { ok: false, error: code, message };
      db.prepare('UPDATE decisions SET result_json = ? WHERE decision_id = ?').run(s(r), d.decision_id);
      return r;
    }
  }

  function projectAlias(task) {
    const p = db.prepare('SELECT alias FROM projects WHERE id = ?').get(task.target?.project);
    return p?.alias ?? '项目';
  }

  /** 执行端上行事件：折叠成里程碑，驱动状态机 */
  function onExecutorEvent(deviceId, msg) {
    const taskId = msg.taskId;
    const task = getTask(db, taskId);
    if (!task) return;

    switch (msg.type) {
      case 'claimed': {
        if (task.state === 'queued') {
          transition(taskId, 'running', 'executor.claimed', { actor: 'executor', payload: { deviceId }, patch: { executor_id: deviceId } });
        }
        break;
      }
      case 'step_started': {
        updateTask(db, taskId, { step_index: msg.stepIndex ?? task.stepIndex });
        appendEvent(db, { taskId, type: 'executor.step_started', actor: 'executor', payload: { stepIndex: msg.stepIndex, title: msg.title } });
        beat(taskId, msg.stepIndex, deviceId);
        break;
      }
      case 'step_completed': {
        appendEvent(db, { taskId, type: 'executor.step_completed', actor: 'executor', payload: { stepIndex: msg.stepIndex } });
        beat(taskId, msg.stepIndex, deviceId);
        if (Array.isArray(msg.checklist)) updateTask(db, taskId, { checklist_json: s(msg.checklist) });
        if (msg.budgetUsed) updateTask(db, taskId, { budget_used_json: s(msg.budgetUsed) });
        break;
      }
      case 'heartbeat': {
        beat(taskId, msg.stepIndex, deviceId);
        break;
      }
      case 'approval_required': {
        if (task.state !== 'running') break;
        const action = msg.action;
        const challenge = approvals.createChallenge({ taskId, stepId: action.stepId, digest: action.digest });
        const pendingAction = {
          stepId: action.stepId,
          stepIndex: msg.stepIndex ?? task.stepIndex,
          summary: action.summary,
          digest: action.digest,
          risk: action.risk,
          descriptor: action.descriptor,
          challengeId: challenge.id,
          nonce: challenge.nonce,
          expiresAt: challenge.expiresAt,
        };
        transition(taskId, 'step_pending', 'executor.approval_required', {
          actor: 'executor',
          payload: { stepId: action.stepId, digest: action.digest, risk: action.risk },
        });
        updateTask(db, taskId, { pending_action_json: s(pendingAction) });
        notifier.pushForTask(getTask(db, taskId), { alias: projectAlias(task) }, 'approval_required');
        audit(db, { actorDevice: deviceId, taskId, action: 'approval_required', targetDigest: action.digest, result: 'step_pending' });
        break;
      }
      case 'action_denied': {
        appendEvent(db, {
          taskId,
          type: 'executor.action_denied',
          actor: 'executor',
          payload: { reason: msg.reason, action: msg.action?.summary ?? null, digest: msg.action?.digest ?? null },
        });
        notifier.pushForTask(task, { alias: projectAlias(task) }, 'task_blocked');
        break;
      }
      case 'completed': {
        const uncertain = msg.result?.uncertain === true;
        const saved = [];
        if (Array.isArray(msg.result?.artifacts)) {
          for (const a of msg.result.artifacts) {
            if (typeof a?.content !== 'string') continue;
            try {
              saved.push(saveArtifact(db, artifactDir, { taskId, type: a.type ?? 'file', name: a.name ?? 'artifact', content: a.content }));
            } catch {
              /* 产物落盘失败不应让整个任务失败 */
            }
          }
        }
        transition(taskId, 'done', 'executor.completed', {
          actor: 'executor',
          payload: { summary: msg.result?.summary ?? null },
          patch: {
            result_json: s({ ...(msg.result ?? {}), artifacts: saved }),
            review_required: uncertain,
            step_index: task.stepTotal,
            pending_action_json: null,
          },
        });
        notifier.pushForTask(getTask(db, taskId), { alias: projectAlias(task) }, 'task_completed', { elapsedSeconds: msg.result?.elapsedSeconds });
        audit(db, { actorDevice: deviceId, taskId, action: 'task.completed', result: uncertain ? 'needs_review' : 'done' });
        break;
      }
      case 'failed': {
        transition(taskId, 'failed', 'executor.failed', {
          actor: 'executor',
          payload: { error: msg.error ?? null },
          patch: { pending_action_json: null },
        });
        notifier.pushForTask(getTask(db, taskId), { alias: projectAlias(task) }, 'task_failed');
        audit(db, { actorDevice: deviceId, taskId, action: 'task.failed', result: msg.error ?? 'error' });
        break;
      }
      case 'merged': {
        updateTask(db, taskId, { merged_at: now() });
        appendEvent(db, { taskId, type: 'executor.merged', actor: 'executor', payload: { branch: msg.branch } });
        audit(db, { actorDevice: deviceId, taskId, action: 'task.merged', result: 'merged' });
        break;
      }
      case 'rolled_back': {
        if (task.state === 'done' || task.state === 'failed') {
          transition(taskId, 'rolled_back', 'executor.rolled_back', { actor: 'executor', payload: {} });
        }
        audit(db, { actorDevice: deviceId, taskId, action: 'task.rolled_back', result: 'rolled_back' });
        break;
      }
      case 'blocked': {
        if (task.state === 'running' || task.state === 'queued') {
          transition(taskId, 'blocked', 'executor.blocked', { actor: 'executor', payload: { reason: msg.reason } });
          notifier.pushForTask(getTask(db, taskId), { alias: projectAlias(task) }, 'task_blocked');
        }
        break;
      }
      default:
        break;
    }
  }

  function beat(taskId, stepIndex, deviceId) {
    db.prepare(
      'INSERT INTO heartbeats (task_id, step_index, last_beat_at, executor_id) VALUES (?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET step_index=excluded.step_index, last_beat_at=excluded.last_beat_at, executor_id=excluded.executor_id',
    ).run(taskId, stepIndex ?? 0, now(), deviceId ?? null);
  }

  return { create, snapshot, inbox, applyDecision, onExecutorEvent, transition, projectAlias };
}
