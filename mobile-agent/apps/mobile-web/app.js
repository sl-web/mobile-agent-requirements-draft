/* 手机端原型：无构建、无框架，直接调真实接口。
   目标不是好看，是把「审批台」的交互约束跑通：每屏一个主操作、无百分比进度、危险动作长按 + 倒计时。 */

const $ = (s) => document.querySelector(s);
const view = $('#view');
const sheet = $('#sheet');
const mask = $('#mask');

const S = {
  creds: JSON.parse(localStorage.getItem('wb.creds') || 'null'),
  token: null,
  tab: 'inbox',
  screen: 'inbox',
  taskId: null,
  snap: null,
  inbox: null,
  tasks: [],
  notifId: Number(localStorage.getItem('wb.notif') || 0),
  timer: null,
};

/* ---------------- 基础工具 ---------------- */

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json', ...(S.token ? { authorization: `Bearer ${S.token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
  return data;
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function sha256Hex(str) {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str)));
}

async function hmacHex(keyStr, msg) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(keyStr), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg)));
}

/* 必须与服务端 canonicalize 逐字节一致，否则断言验签必失败 */
function canonicalize(v) {
  if (v === null) return 'null';
  const t = typeof v;
  if (t === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
  if (t === 'boolean') return v ? 'true' : 'false';
  if (t === 'string') return JSON.stringify(v);
  if (t === 'undefined') return 'null';
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonicalize(x))).join(',')}]`;
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(v[k])}`).join(',')}}`;
}

const ulid = () => 'dec_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

const ago = (s) => (s == null ? '—' : s < 1 ? '刚刚' : s < 60 ? `${s} 秒前` : `${Math.floor(s / 60)} 分钟前`);

const BADGE_COLOR = { running: 'var(--run)', pending: 'var(--wait)', done: 'var(--ok)', failed: 'var(--bad)', paused: 'var(--idle)' };
const BADGE_ICON = { running: '▶', pending: '!', done: '✓', failed: '✕', paused: '‖' };

function badge(visual) {
  const c = BADGE_COLOR[visual.bucket] ?? 'var(--idle)';
  return `<span class="badge" style="color:${c}"><span class="dot"></span>${BADGE_ICON[visual.bucket] ?? ''} ${esc(visual.label)}</span>`;
}

function toast(text) {
  const t = document.createElement('div');
  t.textContent = text;
  t.style.cssText =
    'position:absolute;left:14px;right:14px;top:12px;background:#1D1E20;color:#fff;font-size:12.5px;padding:10px 12px;border-radius:10px;z-index:30;opacity:0;transition:opacity .2s;';
  $('#app').appendChild(t);
  requestAnimationFrame(() => (t.style.opacity = '1'));
  setTimeout(() => {
    t.style.opacity = '0';
    setTimeout(() => t.remove(), 250);
  }, 2600);
}

/* ---------------- 启动 ---------------- */

async function boot() {
  if (!S.creds) {
    // 演示环境（控制面以 WB_DEV=1 启动）首次打开直接配对，省掉手动步骤；
    // 生产环境没有 /v1/dev/pair，会回落到扫码配对页。
    try {
      const creds = await api('/v1/dev/pair', { method: 'POST', body: {} });
      localStorage.setItem('wb.creds', JSON.stringify(creds));
      S.creds = creds;
    } catch {
      return renderPair();
    }
  }
  try {
    const { token } = await api('/v1/auth/token', { method: 'POST', body: { deviceId: S.creds.deviceId, deviceSecret: S.creds.deviceSecret } });
    S.token = token;
    go('inbox');
    startPolling();
  } catch (err) {
    localStorage.removeItem('wb.creds');
    S.creds = null;
    renderPair(err.message);
  }
}

function renderPair(err) {
  $('#tabs').style.display = 'none';
  $('#fab').style.display = 'none';
  view.innerHTML = `
    <div class="pair-wrap">
      <h2>配对你的电脑</h2>
      <p>在电脑上运行执行端，会显示 6 位配对码。手机扫码或输入配对码后，还需要在电脑侧确认一次 —— 只扫码不给权限。</p>
      ${err ? `<div class="banner">${esc(err)}</div>` : ''}
      <input class="input mono" id="code" placeholder="000000" maxlength="6" inputmode="numeric">
      <button class="btn" id="doClaim">输入码配对</button>
      <button class="btn ghost" id="doDemo">一键演示配对（使用已有执行端）</button>
      <div class="sr-note">演示环境会跳过电脑侧确认；生产必须保留双端确认</div>
    </div>`;

  $('#doDemo').onclick = async () => {
    try {
      const creds = await api('/v1/dev/pair', { method: 'POST', body: {} });
      localStorage.setItem('wb.creds', JSON.stringify(creds));
      S.creds = creds;
      await boot();
    } catch (e) {
      toast(e.message);
    }
  };

  $('#doClaim').onclick = async () => {
    const code = $('#code').value.trim();
    if (code.length !== 6) return toast('请输入 6 位配对码');
    try {
      const claim = await api('/v1/pairing/claim', { method: 'POST', body: { code, name: '我的手机' } });
      $('#doClaim').disabled = true;
      $('#doClaim').textContent = '等待电脑侧确认…';
      const poll = setInterval(async () => {
        const r = await api(`/v1/pairing/claim/${claim.claimId}`).catch(() => ({}));
        if (r.status === 'confirmed') {
          clearInterval(poll);
          const creds = { deviceId: r.deviceId, deviceSecret: r.deviceSecret };
          localStorage.setItem('wb.creds', JSON.stringify(creds));
          S.creds = creds;
          $('#tabs').style.display = '';
          $('#fab').style.display = '';
          await boot();
        }
      }, 1500);
    } catch (e) {
      toast(e.message);
    }
  };
}

/* ---------------- 导航 ---------------- */

function go(screen, taskId) {
  S.screen = screen;
  if (taskId) S.taskId = taskId;
  $('#tabs').style.display = '';
  $('#fab').style.display = screen === 'inbox' || screen === 'tasks' ? '' : 'none';
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', t.dataset.tab === (screen === 'task' ? S.tab : screen)));
  if (screen === 'inbox') renderInbox();
  else if (screen === 'tasks') renderTasks();
  else if (screen === 'settings') renderSettings();
  else if (screen === 'task') renderTask();
}

async function refresh() {
  if (S.screen === 'inbox') await renderInbox();
  else if (S.screen === 'tasks') await renderTasks();
  else if (S.screen === 'task') await renderTask();
  else if (S.screen === 'settings') await renderSettings();
  pollNotifications();
}

function startPolling() {
  clearInterval(S.timer);
  S.timer = setInterval(refresh, 1500);
}

async function pollNotifications() {
  try {
    const { notifications } = await api(`/v1/notifications?since_id=${S.notifId}`);
    for (const n of notifications) {
      S.notifId = Math.max(S.notifId, n.id);
      localStorage.setItem('wb.notif', S.notifId);
      toast(`${n.level === 'urgent' ? '● ' : ''}${n.body}`);
    }
  } catch {
    /* 忽略 */
  }
}

/* ---------------- 收件箱 ---------------- */

function taskCard(t, opts = {}) {
  const v = t.visual ?? { bucket: 'paused', label: t.state };
  const c = BADGE_COLOR[v.bucket] ?? 'var(--idle)';
  const progress = t.stepTotal ? `步骤 ${t.stepIndex}/${t.stepTotal}` : '';
  return `<div class="card tap" data-task="${t.id}" style="--bar:${c}">
    <div class="card-head">${badge(v)}<span class="meta" style="margin:0 0 0 auto">${progress}</span></div>
    <div class="goal">${esc(t.goal)}</div>
    <div class="meta">${esc(t.riskLevel ?? '')} ${opts.hint ? '· ' + esc(opts.hint) : ''}</div>
  </div>`;
}

async function renderInbox() {
  const data = await api('/v1/inbox');
  S.inbox = data;
  const act = data.actionable;
  const body = act.length
    ? act.map((t) => taskCard(t, { hint: t.state === 'step_pending' ? '等你确认一个动作' : t.state === 'plan_pending' ? '计划待批准' : '需要补充信息' })).join('')
    : `<div class="empty"><div class="big">没有需要你处理的事</div>长任务在后台跑，有结果会推给你</div>`;

  const running = data.active.filter((t) => t.state === 'running' || t.state === 'queued');

  view.innerHTML = `
    <div class="topbar"><h1>收件箱</h1><span class="sub">${act.length ? act.length + ' 项待处理' : '全部处理完了'}</span></div>
    <div class="scroll">
      ${act.length ? '<div class="section-label">待我决策</div>' : ''}
      ${body}
      ${running.length ? '<div class="section-label">正在跑</div>' + running.map((t) => taskCard(t)).join('') : ''}
      ${data.recent.length ? '<div class="section-label">刚完成</div>' + data.recent.slice(0, 3).map((t) => taskCard(t)).join('') : ''}
    </div>`;
  bindTaskClicks();
}

async function renderTasks() {
  const data = await api('/v1/inbox');
  const all = [...data.actionable, ...data.active, ...data.recent];
  view.innerHTML = `
    <div class="topbar"><h1>任务</h1><span class="sub">${all.length} 个</span></div>
    <div class="scroll">${
      all.length ? all.map((t) => taskCard(t)).join('') : '<div class="empty">还没有任务<br>点右下角发起一个</div>'
    }</div>`;
  bindTaskClicks();
}

function bindTaskClicks() {
  view.querySelectorAll('[data-task]').forEach((n) => {
    n.onclick = () => go('task', n.dataset.task);
  });
}

async function renderSettings() {
  const devices = await api('/v1/devices').catch(() => []);
  view.innerHTML = `
    <div class="topbar"><h1>设置</h1></div>
    <div class="scroll">
      <div class="section-label">设备</div>
      ${devices
        .map(
          (d) => `<div class="card"><div class="card-head">${badge({ bucket: d.status === 'active' ? 'done' : 'failed', label: d.status === 'active' ? '已配对' : '已吊销' })}
          <span class="meta" style="margin:0 0 0 auto">${d.kind === 'executor' ? '执行端' : '手机'}${d.online ? ' · 在线' : ''}</span></div>
          <div class="goal">${esc(d.name)}</div>
          <div class="meta">${esc(d.role)} · ${esc(d.id)}</div>
          ${d.status === 'active' && d.kind === 'phone' ? `<button class="btn quiet" style="margin-top:10px" data-revoke="${d.id}">吊销此设备</button>` : ''}
        </div>`,
        )
        .join('')}
      <div class="section-label">安全</div>
      <div class="card">
        <div class="goal">危险动作清单</div>
        <div class="meta">删除文件、强推、改生产配置、重启线上服务、装系统依赖、对外发消息 —— 这些一律需要二次确认，且令牌只对当时那一个动作有效。</div>
      </div>
      <button class="btn ghost" id="unpair">解除本机配对</button>
    </div>`;

  view.querySelectorAll('[data-revoke]').forEach((b) => {
    b.onclick = async () => {
      await api(`/v1/devices/${b.dataset.revoke}`, { method: 'DELETE' });
      toast('设备已吊销');
      renderSettings();
    };
  });
  $('#unpair').onclick = () => {
    localStorage.removeItem('wb.creds');
    location.reload();
  };
}

/* ---------------- 任务详情 ---------------- */

async function renderTask() {
  const snap = await api(`/v1/tasks/${S.taskId}/snapshot`);
  S.snap = snap;
  const t = snap.task;
  const v = snap.visual;
  const p = snap.progress;

  const head = `
    <div class="topbar">
      <h1 style="font-size:16px">任务</h1>
      <span class="sub" data-back style="cursor:pointer">返回</span>
    </div>`;

  const status = `<div class="statusbar">
      ${badge(v)}
      <span class="txt">${p.stepTotal ? `步骤 ${p.stepIndex}/${p.stepTotal}` : '准备中'}</span>
      <span class="beat">最近活动 ${ago(p.lastBeatSecondsAgo)}</span>
    </div>`;

  let body = '';

  if (snap.state === 'plan_pending') body = planCard(snap);
  else if (snap.state === 'clarifying') body = clarifyCard(snap);
  else if (snap.state === 'step_pending') body = approvalCard(snap);
  else if (snap.state === 'done') body = resultCard(snap);
  else if (snap.state === 'failed' || snap.state === 'blocked' || snap.state === 'paused') body = problemCard(snap);
  else body = progressCard(snap);

  view.innerHTML = `${head}<div class="scroll">${status}
    <div class="card"><div class="meta">你的原话</div><div class="goal" style="margin-top:2px">${esc(t.goal)}</div>
      <div class="meta" style="margin-top:6px">${esc(t.target?.project ?? '')} · ${esc(t.intent)} · 风险 ${esc(t.riskLevel)}</div>
    </div>
    ${body}</div>`;

  view.querySelector('[data-back]').onclick = () => go(S.tab);

  bindPlanActions();
  bindApprovalActions(snap);
  bindResultActions(snap);
  bindProblemActions(snap);
  bindClarifyActions(snap);
}

function planCard(snap) {
  const p = snap.plan;
  const steps = p.steps
    .map((s) => `<li><span class="n">${s.idx}</span><span>${esc(s.title)}</span><span class="rk">${s.risk}</span></li>`)
    .join('');
  return `<div class="card">
    <div class="card-head">${badge({ bucket: 'pending', label: '待你确认' })}<span class="meta" style="margin:0 0 0 auto">置信度 ${Math.round((snap.task.confidence ?? 0) * 100)}%</span></div>
    <div class="plan-summary">${esc(p.summary)}</div>
    <ul class="steps">${steps}</ul>
    <div class="kv">
      <span>文件 <b>${p.impact.files}</b></span>
      <span>触网 <b>${p.impact.touches_network ? '是' : '否'}</b></span>
      <span>花钱 <b>${p.impact.spends_money ? '是' : '否'}</b></span>
      <span>预计 <b>${p.impact.minutes} 分钟</b></span>
    </div>
    <details class="fold"><summary>验收条件（${p.acceptance.length}）与回滚方式</summary>
      <div style="margin-top:8px">${p.acceptance.map((a) => `· ${esc(a)}`).join('<br>')}</div>
      <div style="margin-top:8px;color:var(--muted)">回滚：${esc(p.rollback)}</div>
    </details>
    <button class="btn" data-act="approve_plan">批准执行</button>
    <div class="row">
      <button class="btn quiet" data-act="edit_plan" style="margin-top:8px">调整计划</button>
      <button class="btn ghost" data-act="reject_plan" style="margin-top:8px">拒绝</button>
    </div>
  </div>`;
}

function clarifyCard(snap) {
  const qs = snap.pending?.questions ?? [];
  const opts = qs.flatMap((q) => q.options ?? []);
  return `<div class="card">
    <div class="card-head">${badge({ bucket: 'pending', label: '需要补充' })}</div>
    <div class="plan-summary">${esc(qs[0]?.question ?? '能再说具体一点吗？')}</div>
    <div class="chips">${opts.map((o) => `<button class="chip" data-answer="${esc(o)}">${esc(o)}</button>`).join('')}</div>
    <div class="meta">澄清最多 3 轮；再模糊就只能按默认理解继续，并标注假设。</div>
  </div>`;
}

function approvalCard(snap) {
  const pa = snap.pending;
  const left = Math.max(0, Math.round(((pa.expiresAt ?? Date.now()) - Date.now()) / 1000));
  const danger = pa.risk === 'L3';
  return `<div class="card" style="--bar:var(--wait)">
    <div class="card-head">${badge({ bucket: 'pending', label: '需要你确认' })}<span class="meta" style="margin:0 0 0 auto">${left}s 后失效</span></div>
    <div class="plan-summary">${esc(pa.summary)}</div>
    <div class="kv"><span>风险 <b>${esc(pa.risk)}</b></span><span>步骤 <b>${pa.stepIndex}</b></span></div>
    <details class="fold"><summary>这一步到底要执行什么</summary>
      <pre class="diff">${esc(JSON.stringify(pa.descriptor, null, 2))}</pre>
      <div style="margin-top:6px">摘要 ${esc(String(pa.digest).slice(0, 30))}…</div>
    </details>
    ${
      danger
        ? `<div class="banner" style="margin-top:10px">高风险动作：需要长按 1 秒确认，之后还有 10 秒可取消。</div>
           <button class="btn danger hold" data-hold="approve_step" id="holdBtn"><span class="fill" id="holdFill"></span><span class="lbl">长按确认执行</span></button>
           <button class="btn ghost" data-act="reject_step">放弃这一步</button>`
        : `<button class="btn" data-act="approve_step">允许</button>
           <div class="row">
             <button class="btn quiet" data-act="skip_step" style="margin-top:8px">跳过</button>
             <button class="btn ghost" data-act="reject_step" style="margin-top:8px">放弃这一步</button>
           </div>`
    }
  </div>`;
}

function progressCard(snap) {
  const p = snap.plan;
  const done = snap.progress.stepIndex;
  const steps = (p?.steps ?? [])
    .map((s) => `<li><span class="n ${s.idx < done ? 'done' : s.idx === done + 1 ? 'now' : ''}">${s.idx < done ? '✓' : s.idx}</span><span>${esc(s.title)}</span><span class="rk">${s.risk}</span></li>`)
    .join('');
  return `<div class="card">
    <div class="plan-summary">${esc(p?.summary ?? '正在准备')}</div>
    <ul class="steps">${steps}</ul>
    <div class="meta">不使用百分比进度 —— 看步骤计数和心跳就行。</div>
    <button class="btn ghost" data-act="cancel">取消任务</button>
  </div>`;
}

function resultCard(snap) {
  const r = snap.result ?? {};
  const lines = String(r.summary ?? '').split('\n');
  const diffs = (snap.artifacts ?? []).filter((a) => a.type === 'diff');
  return `<div class="card" style="--bar:var(--ok)">
    <div class="card-head">${badge({ bucket: snap.task.reviewRequired ? 'pending' : 'done', label: snap.task.reviewRequired ? '需人工验收' : '已完成' })}</div>
    <div class="plan-summary">${esc(lines[1] ?? '已完成')}</div>
    <div class="meta">${esc(lines[0] ?? '')}<br>${esc(lines[2] ?? '')}</div>
    ${
      diffs.length
        ? `<details class="fold" style="margin-top:10px"><summary>查看改动对比（只读）</summary><pre class="diff" data-diff="${diffs[0].id}">点击后加载…</pre></details>`
        : ''
    }
    ${snap.mergedAt ? '<div class="banner" style="margin-top:10px">已合并到主分支</div>' : ''}
    <div class="row" style="margin-top:10px">
      ${snap.mergedAt ? '' : `<button class="btn" data-act="merge">合并</button>`}
      <button class="btn quiet" data-act="rollback" style="margin-top:0">回滚</button>
    </div>
    <button class="btn ghost" data-act="retry">再来一次（附调整）</button>
  </div>`;
}

function problemCard(snap) {
  const msg = snap.result?.error ?? snap.pending?.hint ?? '任务停下了，需要你决定';
  return `<div class="card" style="--bar:var(--bad)">
    <div class="card-head">${badge(snap.visual)}</div>
    <div class="plan-summary">${esc(msg)}</div>
    <div class="meta">执行端状态会保留，不会丢上下文。</div>
    <button class="btn" data-act="${snap.state === 'blocked' ? 'resume' : 'retry'}">${snap.state === 'blocked' ? '重试连接' : '重新执行'}</button>
    <button class="btn ghost" data-act="cancel">取消任务</button>
  </div>`;
}

/* ---------------- 动作绑定 ---------------- */

function bindPlanActions() {
  const map = {
    approve_plan: () => decide('approve_plan'),
    reject_plan: () => decide('reject_plan', { reason: '用户拒绝' }),
    edit_plan: () => toast('P0 暂不支持在线编辑，请在原话里补充约束后重新发起'),
  };
  view.querySelectorAll('[data-act]').forEach((b) => {
    if (!map[b.dataset.act]) return;
    b.onclick = async () => {
      b.disabled = true;
      try {
        await map[b.dataset.act]();
      } catch (e) {
        toast(e.message);
        b.disabled = false;
      }
    };
  });
}

function bindClarifyActions(snap) {
  view.querySelectorAll('[data-answer]').forEach((b) => {
    b.onclick = async () => {
      const r = await decide('clarify_answer', { answer: b.dataset.answer });
      if (r?.stillClarifying) toast('还是不够明确，换个说法试试');
    };
  });
}

function bindApprovalActions(snap) {
  const pa = snap.pending;
  view.querySelectorAll('[data-act="approve_step"]').forEach((b) => (b.onclick = () => approveStep(snap)));
  view.querySelectorAll('[data-act="skip_step"]').forEach((b) => (b.onclick = () => decide('skip_step')));
  view.querySelectorAll('[data-act="reject_step"]').forEach((b) => (b.onclick = () => decide('reject_step')));

  const hold = view.querySelector('[data-hold]');
  const fill = view.querySelector('#holdFill');
  if (!hold) return;

  let t0 = 0;
  let raf = 0;
  const start = (e) => {
    e.preventDefault();
    t0 = Date.now();
    const tick = () => {
      const pct = Math.min(100, ((Date.now() - t0) / 900) * 100);
      if (fill) fill.style.width = pct + '%';
      if (pct >= 100) return arm();
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
  };
  const stop = () => {
    cancelAnimationFrame(raf);
    if (fill) fill.style.width = '0%';
  };
  hold.addEventListener('pointerdown', start);
  hold.addEventListener('pointerup', stop);
  hold.addEventListener('pointerleave', stop);

  function arm() {
    stop();
    let left = 10;
    hold.disabled = true;
    hold.innerHTML = `<span class="lbl">已确认，${left} 秒内可取消</span>`;
    const timer = setInterval(async () => {
      left -= 1;
      if (left > 0) {
        hold.innerHTML = `<span class="lbl">已确认，${left} 秒内可取消</span>`;
        return;
      }
      clearInterval(timer);
      hold.innerHTML = `<span class="lbl">执行中…</span>`;
      await approveStep(snap);
    }, 1000);
    hold.onclick = () => {
      clearInterval(timer);
      hold.disabled = false;
      hold.innerHTML = `<span class="lbl">已取消执行</span>`;
      toast('已取消，没有执行任何动作');
    };
  }
}

function bindResultActions(snap) {
  view.querySelectorAll('[data-act]').forEach((b) => {
    const act = b.dataset.act;
    if (!['merge', 'rollback', 'retry'].includes(act)) return;
    b.onclick = async () => {
      if (act === 'rollback' && !confirm('回滚会删除隔离分支上的改动，确认？')) return;
      b.disabled = true;
      try {
        await decide(act);
      } catch (e) {
        toast(e.message);
        b.disabled = false;
      }
    };
  });

  view.querySelectorAll('[data-diff]').forEach((pre) => {
    const d = pre.closest('details');
    d.addEventListener('toggle', async () => {
      if (!d.open || pre.dataset.loaded) return;
      pre.dataset.loaded = '1';
      const art = await api(`/v1/artifacts/${pre.dataset.diff}`);
      pre.innerHTML = String(art.content)
        .split('\n')
        .map((l) => `<span class="${l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : 'ctx'}">${esc(l)}</span>`)
        .join('\n');
    });
  });
}

function bindProblemActions(snap) {
  view.querySelectorAll('[data-act]').forEach((b) => {
    const act = b.dataset.act;
    if (!['resume', 'retry', 'cancel'].includes(act)) return;
    b.onclick = async () => {
      b.disabled = true;
      try {
        await decide(act);
      } catch (e) {
        toast(e.message);
        b.disabled = false;
      }
    };
  });
}

/* ---------------- 决策 ---------------- */

async function decide(kind, payload = {}, extra = {}) {
  const decision_id = ulid();
  const r = await api(`/v1/tasks/${S.taskId}/decisions`, {
    method: 'POST',
    body: { decision_id, kind, payload, client_ts: Date.now(), ...extra },
  });
  await renderTask();
  return r;
}

/** 本地确认断言：绑定「挑战码 + 动作摘要」，用会话派生密钥签名 */
async function approveStep(snap) {
  const pa = snap.pending;
  const decision_id = ulid();
  const payload = { challenge_id: pa.challengeId, action_digest: pa.digest, ts: Date.now(), decision_id };
  const key = await sha256Hex('wb:assert:' + S.token);
  const sig = await hmacHex(key, canonicalize(payload));
  await api(`/v1/tasks/${S.taskId}/decisions`, {
    method: 'POST',
    body: {
      decision_id,
      kind: 'approve_step',
      payload: { challenge_id: pa.challengeId, nonce: pa.nonce, assertion: { alg: 'HS256', payload, sig } },
      client_ts: Date.now(),
    },
  });
  await renderTask();
}

/* ---------------- 发起任务 ---------------- */

$('#fab').onclick = () => openComposer();
document.querySelectorAll('.tab').forEach((t) => {
  t.onclick = () => {
    S.tab = t.dataset.tab;
    go(t.dataset.tab);
  };
});
mask.onclick = (e) => {
  if (e.target === mask) closeSheet();
};

function closeSheet() {
  mask.classList.remove('on');
  sheet.innerHTML = '';
}

function openComposer() {
  mask.classList.add('on');
  sheet.innerHTML = `
    <h2>要做什么</h2>
    <div class="hint">说一句就行，项目默认用最近使用的</div>
    <textarea class="input" id="goal" rows="3" placeholder="例：修复 /api/orders 的 500 报错，改完跑测试并提交到分支"></textarea>
    <div class="chips">
      <button class="chip" data-tpl="/巡检 检查 order-demo 线上状态">/巡检</button>
      <button class="chip" data-tpl="修复 /api/orders 的 500 报错，改完跑测试并提交到分支">/修复</button>
      <button class="chip" data-tpl="跑测试验证当前分支">/跑测试</button>
      <button class="chip" data-tpl="清理构建产物，检查项目状态">危险示例</button>
    </div>
    <button class="btn" id="send">生成计划</button>
    <button class="btn ghost" id="cancelSheet">取消</button>`;

  sheet.querySelectorAll('[data-tpl]').forEach((c) => {
    c.onclick = () => {
      sheet.querySelector('#goal').value = c.dataset.tpl;
    };
  });
  sheet.querySelector('#cancelSheet').onclick = closeSheet;
  sheet.querySelector('#send').onclick = async () => {
    const goal = sheet.querySelector('#goal').value.trim();
    if (!goal) return toast('先说一句要做什么');
    const btn = sheet.querySelector('#send');
    btn.disabled = true;
    btn.textContent = '解析中…';
    try {
      const r = await api('/v1/tasks', { method: 'POST', body: { goal } });
      closeSheet();
      go('task', r.taskId);
    } catch (e) {
      toast(e.message);
      btn.disabled = false;
      btn.textContent = '生成计划';
    }
  };
}

boot();
