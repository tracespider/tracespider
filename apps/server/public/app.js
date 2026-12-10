const state = { session: null, permissions: new Set(), projects: [], project: null, status: 'unresolved', query: '', issue: null, events: [], view: 'issues', auditBefore: null };
const $ = (selector) => document.querySelector(selector);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const time = (value) => new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
const can = (permission) => state.permissions.has(permission);
const ROLE_LABELS = { owner: '所有者', admin: '管理员', member: '成员', viewer: '只读' };
const SCOPE_LABELS = { 'project:read': '查看项目', 'project:write': '创建/修改项目', 'issue:read': '读取 Issue 与事件', 'issue:write': '修改 Issue 状态', 'artifact:write': '上传 Source Map', 'agent:run': '触发 Agent', 'agent:configure': '配置 Agent 命令' };
const SSO_ERRORS = {
  setup_required: '实例还没有完成初始化，请先用初始化码创建所有者账号。',
  provider_unavailable: '无法连接身份提供方，请稍后再试或联系管理员。',
  denied: '身份提供方拒绝了登录。',
  expired: '登录请求已过期，请重新登录。',
  failed: '单点登录失败，请重试。',
  email_unverified: '身份提供方没有提供已验证的邮箱，无法匹配账号。',
  no_account: '这个邮箱还没有 TraceSpider 账号，请联系管理员邀请你。',
  domain_not_allowed: '这个邮箱的域名不允许通过单点登录注册。',
  disabled: '你的账号已被禁用。',
};
const VIEWS = ['issues', 'detail', 'setup', 'account', 'tokens', 'members', 'audit'];
const METHOD_LABELS = { password: '邮箱和密码', oidc: '单点登录（SSO）', passkey: '通行密钥（Passkey）' };
const TITLES = { issues: 'Issues', detail: 'Issue 详情', setup: '接入与设置', account: '账号安全', tokens: 'API Token', members: '成员', audit: '审计日志' };

async function api(path, options = {}) {
  const headers = { ...(options.body ? { 'content-type': 'application/json' } : {}), ...options.headers };
  const response = await fetch(`/api/v1${path}`, { credentials: 'same-origin', ...options, headers });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const error = Object.assign(new Error(body.error || `${response.status} ${response.statusText}`), { code: body.code, status: response.status });
    if (!path.startsWith('/auth/') && (response.status === 401 || body.code === 'mfa_setup_required')) { void boot(); }
    throw error;
  }
  return response;
}
const json = (path, options) => api(path, options).then((response) => response.status === 204 ? null : response.json());
const send = (path, method, body) => json(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
const projectPath = () => `/projects/${state.project.id}`;
const dsn = () => `${location.protocol}//${state.project.public_key}@${location.host}/api/v1/${state.project.id}`;
const formData = (form) => Object.fromEntries(new FormData(form).entries());

// ---- Authentication ----

async function boot() {
  $('#auth-error').textContent = '';
  const ssoError = new URLSearchParams(location.search).get('sso_error');
  if (ssoError) history.replaceState(null, '', location.pathname);
  let session;
  try { session = await json('/auth/session'); } catch (error) { showAuth('login'); $('#auth-error').textContent = error.message; return; }
  state.session = session;
  state.permissions = new Set(session.permissions);
  const ssoName = session.oidc?.enabled ? `使用 ${session.oidc.name} 登录` : '';
  $('#sso-login').hidden = !ssoName; $('#sso-login').textContent = ssoName;
  $('#invite-sso').hidden = !ssoName; $('#invite-sso a').textContent = ssoName && `使用 ${session.oidc.name} 接受邀请`;
  $('#login-form').hidden = session.passwordLogin === false;
  const passkeys = Boolean(session.passkeys && window.PublicKeyCredential);
  $('#passkey-login').hidden = !passkeys;
  $('#alt-login').hidden = !ssoName && !passkeys;
  if (session.setupRequired) return showAuth('setup');
  if (location.pathname === '/invite' && inviteToken()) return showInvite();
  if (location.pathname === '/reset-password' && inviteToken()) return showAuth('reset');
  if (session.mfaPending) return showAuth('mfa');
  if (!session.authenticated) {
    $('#forgot-link').hidden = !session.passwordReset;
    $('#forgot-hint').hidden = session.passwordReset || session.passwordLogin === false;
    showAuth('login');
    if (ssoError) $('#auth-error').textContent = SSO_ERRORS[ssoError] || SSO_ERRORS.failed;
    return;
  }
  if (session.mfaSetupRequired) { showAuth('force-2fa'); return renderTwoFactorSetup($('#force-2fa-body'), boot); }
  await enterApp();
}

function showAuth(panel) {
  document.body.dataset.auth = 'out';
  $('#whoami').textContent = 'Self-hosted · AI ready';
  $('#app').hidden = true; $('#auth').hidden = false;
  for (const name of ['setup', 'login', 'forgot', 'reset', 'mfa', 'invite', 'force-2fa']) $(`#auth-${name}`).hidden = name !== panel;
  $('#page-title').textContent = 'TraceSpider';
  $(`#auth-${panel} input`)?.focus();
}

const inviteToken = () => new URLSearchParams(location.hash.slice(1)).get('token');

async function showInvite() {
  showAuth('invite');
  try {
    const invite = await send('/auth/invite/lookup', 'POST', { token: inviteToken() });
    $('#invite-info').textContent = `你被邀请以「${ROLE_LABELS[invite.role] || invite.role}」身份加入，账号邮箱：${invite.email}`;
    $('#invite-form').hidden = state.session.passwordLogin === false;
  } catch (error) {
    $('#invite-info').textContent = error.message;
    $('#invite-form').hidden = true;
  }
}

function authForm(selector, handler) {
  $(selector).onsubmit = async (event) => {
    event.preventDefault();
    const button = event.target.querySelector('button:not([type=button])');
    button.disabled = true; $('#auth-error').textContent = '';
    try { await handler(formData(event.target), event.target); }
    catch (error) { $('#auth-error').textContent = error.message; }
    finally { button.disabled = false; }
  };
}

authForm('#setup-form', async (data) => { await send('/auth/setup', 'POST', data); await boot(); });
authForm('#login-form', async (data, form) => { await send('/auth/login', 'POST', data); form.reset(); await boot(); });
authForm('#mfa-form', async (data, form) => {
  const result = await send('/auth/mfa', 'POST', data);
  form.reset();
  if (result.method === 'recovery_code') toast(`已使用恢复码，还剩 ${result.recoveryCodesRemaining} 个`);
  await boot();
});
authForm('#invite-form', async (data) => {
  await send('/auth/invite/accept', 'POST', { ...data, token: inviteToken() });
  history.replaceState(null, '', '/');
  await boot();
});
authForm('#forgot-form', async (data, form) => {
  await send('/auth/password-reset', 'POST', data);
  form.hidden = true; $('#forgot-done').hidden = false;
});
authForm('#reset-form', async (data, form) => {
  await send('/auth/password-reset/confirm', 'POST', { token: inviteToken(), password: data.password });
  form.reset();
  history.replaceState(null, '', '/');
  toast('密码已重置，请用新密码登录');
  await boot();
});
$('#passkey-login').onclick = async () => {
  $('#auth-error').textContent = '';
  try {
    const options = await send('/auth/passkey/options', 'POST', {});
    const credential = await navigator.credentials.get({ publicKey: { ...options, challenge: fromB64u(options.challenge), allowCredentials: (options.allowCredentials || []).map((item) => ({ ...item, id: fromB64u(item.id) })) } });
    await send('/auth/passkey/verify', 'POST', { response: {
      id: credential.id, rawId: toB64u(credential.rawId), type: credential.type, clientExtensionResults: credential.getClientExtensionResults(), authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
      response: { clientDataJSON: toB64u(credential.response.clientDataJSON), authenticatorData: toB64u(credential.response.authenticatorData), signature: toB64u(credential.response.signature), userHandle: credential.response.userHandle ? toB64u(credential.response.userHandle) : undefined },
    } });
    await boot();
  } catch (error) { $('#auth-error').textContent = error.name === 'NotAllowedError' ? '已取消，或这台设备上没有可用的通行密钥。' : error.message; }
};
$('#forgot-link').onclick = () => { $('#forgot-form').hidden = false; $('#forgot-done').hidden = true; showAuth('forgot'); };
$('#forgot-back').onclick = () => showAuth('login');

async function logout() { await fetch('/api/v1/auth/logout', { method: 'POST', credentials: 'same-origin' }); state.projects = []; state.project = null; await boot(); }
$('#mfa-cancel').onclick = logout;
$('#force-2fa-logout').onclick = logout;
$('#logout').onclick = logout;

async function enterApp() {
  document.body.dataset.auth = 'in';
  $('#auth').hidden = true; $('#app').hidden = false;
  const user = state.session.user;
  $('#whoami').textContent = `${user.name} · ${ROLE_LABELS[user.role] || user.role}`;
  document.querySelectorAll('[data-permission]').forEach((element) => { element.hidden = !can(element.dataset.permission); });
  const data = await json('/projects');
  state.projects = data.projects;
  const deepLink = /^\/projects\/([^/]+)\/issues\/([^/]+)$/.exec(location.pathname);
  if (deepLink) history.replaceState(null, '', '/');
  const linked = deepLink && state.projects.find((project) => project.id === decodeURIComponent(deepLink[1]));
  state.project = linked || state.projects.find((project) => project.id === state.project?.id) || state.projects[0] || null;
  renderProjects();
  if (linked) { await refresh(); await openIssue(decodeURIComponent(deepLink[2])).catch((error) => toast(error.message)); }
  else if (state.project) await refresh(); else showSetup();
}

// ---- Issues ----

function renderProjects() {
  $('#project-select').innerHTML = state.projects.map((project) => `<option value="${esc(project.id)}" ${project.id === state.project?.id ? 'selected' : ''}>${esc(project.name)}</option>`).join('');
  $('#project-select').hidden = !state.projects.length;
}

async function refresh() {
  if (!state.project) return showSetup();
  showView('issues');
  const [stats, data] = await Promise.all([json(`${projectPath()}/stats`), json(`${projectPath()}/issues?status=${state.status}&query=${encodeURIComponent(state.query)}`)]);
  const metrics = [['未解决 Issue', stats.unresolved], ['总事件', stats.events], ['累计 Issue', stats.issues], ['影响用户', stats.affectedUsers]];
  if (stats.crashFreeSessions !== null) metrics.push(['无崩溃会话率', `${stats.crashFreeSessions}%`]);
  $('#metrics').innerHTML = metrics.map(([label, value]) => `<div class="metric"><span>${label}</span><strong>${typeof value === 'number' ? Number(value).toLocaleString() : esc(value)}</strong></div>`).join('');
  $('#nav-count').textContent = stats.unresolved;
  renderIssues(data.issues);
}

function renderIssues(issues) {
  $('#issue-list').innerHTML = issues.length ? issues.map((issue) => `<button class="issue-row" data-issue="${esc(issue.id)}"><span><span class="issue-title"><i class="level"></i>${esc(issue.title)}</span><span class="issue-meta">${esc(issue.culprit)} · ${esc(issue.last_release || '无 Release')} · ${esc(issue.environment)}</span></span><span class="number">${issue.event_count}</span><span class="number users">${issue.affected_users}</span><span class="number last-seen">${time(issue.last_seen)}</span></button>`).join('') : '<div class="empty">这里很安静。没有匹配的错误。</div>';
}

async function openIssue(id) {
  const data = await json(`${projectPath()}/issues/${id}`);
  state.issue = data.issue; state.events = data.events;
  showView('detail');
  renderDetail();
}

function renderDetail() {
  const issue = state.issue; const event = state.events[0]; const exception = event?.exception?.values.at(-1); const frames = exception?.stacktrace?.frames || [];
  const actions = `<button class="secondary" id="copy-ai">复制 AI 复现日志</button>${can('agent:run') ? '<button class="secondary" id="agent-run">Agent 修复 PR</button>' : ''}${can('issue:write') ? `<button id="toggle-status">${issue.status === 'resolved' ? '重新打开' : '标记已解决'}</button>` : ''}`;
  $('#detail-view').innerHTML = `<button class="back" id="back">← 返回 Issues</button><div class="detail-top"><div><p class="eyebrow">${esc(issue.level.toUpperCase())} · ${esc(issue.status.toUpperCase())}</p><h2>${esc(issue.title)}</h2><span class="issue-meta">${esc(issue.culprit)}</span></div><div class="detail-actions">${actions}</div></div><div class="tags"><span class="tag">${issue.event_count} 次事件</span><span class="tag">${issue.affected_users} 位用户</span><span class="tag">Release ${esc(issue.last_release || '—')}</span><span class="tag">${esc(issue.environment)}</span><span class="tag">首次 ${time(issue.first_seen)}</span></div><div class="detail-grid"><section class="card"><h3>调用栈 · 最早调用到抛错位置</h3><div class="stack">${frames.length ? frames.map((frame) => `<div class="frame ${frame.in_app !== false ? 'app' : ''}">${esc(frame.function || '<anonymous>')}<br><span>${esc(frame.filename || frame.abs_path)}:${frame.lineno || '?'}:${frame.colno || '?'}</span>${frame.context_line ? `<pre>${esc(frame.context_line)}</pre>` : ''}</div>`).join('') : `<pre>${esc(exception?.rawStack || event?.message || '无调用栈')}</pre>`}</div></section><section class="card"><h3>最近一次事件</h3><dl class="kv"><dt>Event ID</dt><dd>${esc(event?.event_id)}</dd><dt>时间</dt><dd>${esc(event?.timestamp)}</dd><dt>路由</dt><dd>${esc(event?.transaction || event?.contexts?.page?.path || '—')}</dd><dt>Session</dt><dd>${esc(event?.session_id || '—')}</dd><dt>Trace</dt><dd>${esc(event?.trace_id || '—')}</dd><dt>平台</dt><dd>${esc(event?.platform)}</dd></dl></section></div><section class="card ai-panel"><h3>出错前的用户与系统轨迹</h3>${event?.breadcrumbs?.length ? event.breadcrumbs.map((crumb) => `<div class="crumb"><time>${new Date(crumb.timestamp).toLocaleTimeString('zh-CN', { hour12: false })}</time><div>${esc(crumb.message)}<small>${esc(crumb.category)} ${crumb.data ? esc(JSON.stringify(crumb.data)) : ''}</small></div></div>`).join('') : '<div class="empty">此事件没有面包屑</div>'}</section><section class="card ai-panel"><h3>设备、请求与自定义上下文</h3><pre>${esc(JSON.stringify({ request: event?.request, user: event?.user, contexts: event?.contexts, tags: event?.tags, extra: event?.extra }, null, 2))}</pre></section><section class="card ai-panel" id="agent-runs"></section>`;
  $('#back').onclick = refresh;
  if ($('#toggle-status')) $('#toggle-status').onclick = toggleStatus;
  $('#copy-ai').onclick = copyAi;
  if ($('#agent-run')) $('#agent-run').onclick = startAgent;
  loadAgentRuns();
}

async function toggleStatus() {
  const status = state.issue.status === 'resolved' ? 'unresolved' : 'resolved';
  try { await send(`${projectPath()}/issues/${state.issue.id}`, 'PATCH', { status }); } catch (error) { return toast(error.message); }
  state.issue.status = status; renderDetail(); toast(status === 'resolved' ? '已解决；再次出现时自动回归打开' : '已重新打开');
}
async function copyAi() {
  const response = await api(`${projectPath()}/issues/${state.issue.id}/events/${state.events[0].event_id}/ai`);
  await navigator.clipboard.writeText(await response.text()); toast('AI 复现日志已复制');
}
async function startAgent() {
  try { await send(`${projectPath()}/issues/${state.issue.id}/agent-runs`, 'POST', {}); toast('Agent 作业已排队'); setTimeout(loadAgentRuns, 1200); }
  catch (error) { toast(error.message); }
}
async function loadAgentRuns() {
  if (state.view !== 'detail') return;
  const data = await json(`${projectPath()}/agent-runs?issueId=${state.issue.id}`);
  $('#agent-runs').innerHTML = `<h3>Agent 运行记录</h3>${data.runs.length ? data.runs.map((run) => `<div class="crumb"><time>${esc(run.status)}</time><div>${run.pr_url && /^https:\/\//.test(run.pr_url) ? `<a href="${esc(run.pr_url)}" target="_blank" rel="noreferrer">${esc(run.pr_url)}</a>` : esc(run.pr_url || run.branch || run.id)}<small>${esc(run.created_at)} ${esc(run.error || '')}</small>${run.output ? `<pre>${esc(run.output)}</pre>` : ''}</div></div>`).join('') : '<span class="issue-meta">暂无运行。Agent 默认关闭，配置后可从这里创建隔离修复作业。</span>'}`;
}

function showSetup() {
  showView('setup');
  if (!state.project) { $('#setup-view').innerHTML = `<div class="empty">${can('project:write') ? '先创建一个项目，获取 DSN。' : '还没有项目。请联系管理员创建。'}</div>`; return; }
  $('#setup-view').innerHTML = `<div class="setup-grid"><section class="card"><h3>1. 浏览器接入</h3><pre class="code">npm install @tracespider/sdk\n\nimport { init } from '@tracespider/sdk';\ninit({\n  dsn: '${esc(dsn())}',\n  release: 'web@1.0.0',\n  environment: 'production'\n});</pre></section><section class="card"><h3>2. Node / Express 接入</h3><pre class="code">import { init, requestHandler, errorHandler }\n  from '@tracespider/sdk/node';\ninit({ dsn: process.env.TRACESPIDER_DSN });\napp.use(requestHandler());\n// routes\napp.use(errorHandler());</pre></section><section class="card"><h3>当前 DSN</h3><p class="dsn">${esc(dsn())}</p><p class="issue-meta">DSN 只含公开写入密钥，不能读取事件。生产环境请限制允许来源。</p></section><section class="card"><h3>AI Agent</h3><p class="issue-meta">设置 TRACESPIDER_AGENT_COMMAND、TRACESPIDER_TARGET_REPO 和 TRACESPIDER_VERIFY_COMMAND。每个 Issue 详情可复制 AI 日志或创建修复作业，默认生成草稿 PR。只有所有者可以配置 Agent 命令。</p></section>${can('project:write') ? emailAlertsCard() : ''}</div>`;
  if ($('#email-alerts-form')) $('#email-alerts-form').onsubmit = saveEmailAlerts;
}

const TRIGGER_LABELS = { new: '新 Issue', regression: '已解决后再次出现', spike: '短时间内突增' };
function emailAlertsCard() {
  const config = state.project.settings.emailAlerts || { recipients: [] };
  const triggers = config.triggers || Object.keys(TRIGGER_LABELS);
  return `<section class="card"><h3>邮件告警</h3><form id="email-alerts-form" class="stack-form"><label>收件人（每行一个，最多 20 个；留空表示关闭）<textarea name="recipients" rows="3" placeholder="oncall@example.com">${esc(config.recipients.join('\n'))}</textarea></label><fieldset><legend>触发条件</legend>${Object.entries(TRIGGER_LABELS).map(([key, label]) => `<label class="check"><input type="checkbox" name="trigger" value="${key}" ${triggers.includes(key) ? 'checked' : ''}> ${label}</label>`).join('')}</fieldset><button>保存</button><p class="issue-meta">需要服务端配置 SMTP。同一 Issue 的同类告警在冷却期内只发一次。邮件包含错误标题和请求地址，请只发给可信的收件人。</p></form></section>`;
}
async function saveEmailAlerts(event) {
  event.preventDefault();
  const form = new FormData(event.target);
  const recipients = String(form.get('recipients')).split(/[\s,;]+/).map((item) => item.trim()).filter(Boolean);
  try {
    const result = await send(projectPath(), 'PATCH', { settings: { emailAlerts: { recipients, triggers: form.getAll('trigger') } } });
    state.project = result.project;
    state.projects = state.projects.map((project) => project.id === result.project.id ? result.project : project);
    toast(recipients.length ? '邮件告警已保存' : '邮件告警已关闭');
  } catch (error) { toast(error.message); }
}

function showView(view) {
  state.view = view;
  for (const name of VIEWS) $(`#${name}-view`).hidden = name !== view;
  $('#page-title').textContent = TITLES[view];
  document.querySelectorAll('.nav').forEach((item) => item.classList.toggle('active', item.dataset.view === (view === 'detail' ? 'issues' : view)));
}

// ---- Account security ----

async function showAccount() {
  showView('account');
  const user = state.session.user;
  const twoFactor = await json('/auth/2fa');
  $('#account-view').innerHTML = `<div class="setup-grid"><section class="card"><h3>个人信息</h3><dl class="kv"><dt>名字</dt><dd>${esc(user.name)}</dd><dt>邮箱</dt><dd>${esc(user.email)}</dd><dt>角色</dt><dd>${esc(ROLE_LABELS[user.role] || user.role)}</dd><dt>本次登录方式</dt><dd>${esc(METHOD_LABELS[state.session.sessionMethod] || '—')}</dd></dl></section>
  ${user.hasPassword ? `<section class="card"><h3>修改密码</h3><form id="password-form" class="stack-form"><label>当前密码<input name="currentPassword" type="password" autocomplete="current-password" required></label><label>新密码（至少 8 位）<input name="newPassword" type="password" autocomplete="new-password" minlength="8" maxlength="128" required></label><button>修改密码</button><p class="issue-meta">修改后，其他设备上的登录会全部失效。</p></form></section>` : `<section class="card"><h3>密码</h3><p class="issue-meta">这个账号通过单点登录创建，没有设置密码。需要密码时，请管理员运行 <code>tracespider user reset-password</code>。</p></section>`}
  <section class="card" id="twofactor-card"><h3>两步验证</h3>${twoFactor.enabled
    ? `<p>已开启 · ${time(twoFactor.enabledAt)}</p><p class="issue-meta">剩余恢复码：${twoFactor.recoveryCodesRemaining} 个</p><div class="row-actions"><button class="secondary" id="regen-codes">重新生成恢复码</button>${twoFactor.required ? '<span class="issue-meta">本实例要求开启，不能关闭</span>' : '<button class="secondary danger" id="disable-2fa">关闭两步验证</button>'}</div>`
    : '<p class="issue-meta">开启后，登录时除了密码还需要输入身份验证器 App（如 Google Authenticator、1Password）生成的动态码。</p><div id="twofactor-setup"><button id="start-2fa">开启两步验证</button></div>'}</section>${state.session.passkeys ? '<section class="card" id="passkeys-card"></section>' : ''}</div>`;
  renderPasskeys().catch((error) => toast(error.message));
  if ($('#password-form')) $('#password-form').onsubmit = async (event) => {
    event.preventDefault();
    try { await send('/auth/password', 'POST', formData(event.target)); event.target.reset(); toast('密码已修改'); } catch (error) { toast(error.message); }
  };
  if ($('#start-2fa')) $('#start-2fa').onclick = () => renderTwoFactorSetup($('#twofactor-setup'), showAccount);
  if ($('#regen-codes')) $('#regen-codes').onclick = async () => {
    const values = await ask({ title: '重新生成恢复码', text: '旧的恢复码会立即失效。', fields: [{ name: 'code', label: '身份验证器中的 6 位动态码', autocomplete: 'one-time-code' }] });
    if (!values) return;
    try { const result = await send('/auth/2fa/recovery-codes', 'POST', values); showRecoveryCodes($('#twofactor-card'), result.recoveryCodes, showAccount); } catch (error) { toast(error.message); }
  };
  if ($('#disable-2fa')) $('#disable-2fa').onclick = async () => {
    const fields = [...(user.hasPassword ? [{ name: 'password', label: '当前密码', type: 'password', autocomplete: 'current-password' }] : []), { name: 'code', label: '动态码或恢复码', autocomplete: 'one-time-code' }];
    const values = await ask({ title: '关闭两步验证', text: '关闭后用密码登录时不再需要动态码。', fields });
    if (!values) return;
    try { await send('/auth/2fa/disable', 'POST', values); toast('两步验证已关闭'); showAccount(); } catch (error) { toast(error.message); }
  };
}

const fromB64u = (value) => { const base64 = value.replace(/-/g, '+').replace(/_/g, '/'); return Uint8Array.from(atob(base64 + '='.repeat((4 - base64.length % 4) % 4)), (char) => char.charCodeAt(0)).buffer; };
const toB64u = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function renderPasskeys() {
  const card = $('#passkeys-card');
  if (!card) return;
  const data = await json('/auth/passkeys');
  card.innerHTML = `<h3>通行密钥（Passkey）</h3><p class="issue-meta">用指纹、面容或设备密码登录，不需要输入密码和动态码。通行密钥绑定了 TraceSpider 的域名，钓鱼网站无法使用。</p>${data.passkeys.length ? `<div class="list">${data.passkeys.map((item) => `<div class="list-row"><div><strong>${esc(item.name)}</strong>${item.synced ? '<span class="tag">已同步</span>' : ''}<span class="issue-meta">添加于 ${time(item.createdAt)} · ${item.lastUsedAt ? `最近使用 ${time(item.lastUsedAt)}` : '从未使用'}</span></div><button class="secondary danger" data-remove-passkey="${esc(item.id)}">删除</button></div>`).join('')}</div>` : ''}${window.PublicKeyCredential ? '<div class="row-actions"><button class="secondary" id="add-passkey">添加通行密钥</button></div>' : '<p class="issue-meta">当前浏览器不支持通行密钥。</p>'}`;
  if ($('#add-passkey')) $('#add-passkey').onclick = addPasskey;
  card.querySelectorAll('[data-remove-passkey]').forEach((button) => { button.onclick = async () => {
    if (!await ask({ title: '删除通行密钥', text: '删除后，这个设备上的通行密钥无法再登录 TraceSpider。', submit: '删除' })) return;
    try { await send(`/auth/passkeys/${encodeURIComponent(button.dataset.removePasskey)}`, 'DELETE'); toast('已删除'); renderPasskeys(); } catch (error) { toast(error.message); }
  }; });
}

async function addPasskey() {
  try {
    const options = await send('/auth/passkeys/options', 'POST', {});
    const credential = await navigator.credentials.create({ publicKey: { ...options, challenge: fromB64u(options.challenge), user: { ...options.user, id: fromB64u(options.user.id) }, excludeCredentials: (options.excludeCredentials || []).map((item) => ({ ...item, id: fromB64u(item.id) })) } });
    const values = await ask({ title: '给通行密钥起个名字', text: '方便以后识别，例如「工作 MacBook」或「iPhone」。', fields: [{ name: 'name', label: '名称' }] });
    await send('/auth/passkeys', 'POST', { name: values?.name || '', response: {
      id: credential.id, rawId: toB64u(credential.rawId), type: credential.type, clientExtensionResults: credential.getClientExtensionResults(), authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
      response: { clientDataJSON: toB64u(credential.response.clientDataJSON), attestationObject: toB64u(credential.response.attestationObject), transports: credential.response.getTransports?.() || [] },
    } });
    toast('通行密钥已添加'); renderPasskeys();
  } catch (error) {
    if (error.code === 'reauth_required') toast('为了安全，请退出后重新登录，再添加通行密钥');
    else toast(error.name === 'NotAllowedError' ? '已取消' : error.message);
  }
}

async function renderTwoFactorSetup(container, onDone) {
  let setup;
  try { setup = await send('/auth/2fa/setup', 'POST', {}); } catch (error) { container.innerHTML = `<p class="error-text">${esc(error.message)}</p>`; return; }
  container.innerHTML = `<ol class="steps"><li>用身份验证器 App 扫描二维码。</li><li>无法扫码时，手动输入密钥：<code class="secret">${esc(setup.secret.match(/.{1,4}/g).join(' '))}</code></li><li>输入 App 显示的 6 位动态码完成绑定。</li></ol><div class="qr">${setup.qrSvg}</div><form class="stack-form" id="enable-2fa-form"><label>6 位动态码<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="\\d{6}" maxlength="6" required></label><button>确认开启</button></form>`;
  container.querySelector('#enable-2fa-form').onsubmit = async (event) => {
    event.preventDefault();
    try { const result = await send('/auth/2fa/enable', 'POST', formData(event.target)); showRecoveryCodes(container, result.recoveryCodes, onDone); }
    catch (error) { toast(error.message); }
  };
}

function showRecoveryCodes(container, codes, onDone) {
  container.innerHTML = `<h3>保存恢复码</h3><p class="issue-meta">每个恢复码只能使用一次。手机丢失时，用它代替动态码登录。这些恢复码只显示这一次，请保存到密码管理器或打印出来。</p><pre class="code recovery">${codes.map(esc).join('\n')}</pre><div class="row-actions"><button class="secondary" id="copy-codes">复制</button><button class="secondary" id="download-codes">下载</button><button id="codes-done">我已保存</button></div>`;
  const text = `TraceSpider recovery codes (${state.session?.user?.email || ''})\n\n${codes.join('\n')}\n`;
  container.querySelector('#copy-codes').onclick = async () => { await navigator.clipboard.writeText(text); toast('已复制'); };
  container.querySelector('#download-codes').onclick = () => {
    const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([text], { type: 'text/plain' })), download: 'tracespider-recovery-codes.txt' });
    link.click(); URL.revokeObjectURL(link.href);
  };
  container.querySelector('#codes-done').onclick = () => onDone();
}

// ---- API tokens ----

async function showTokens() {
  showView('tokens');
  const data = await json('/tokens');
  $('#tokens-view').innerHTML = `<div class="setup-grid"><section class="card"><h3>创建 API Token</h3><p class="issue-meta">用于 CI 上传 Source Map、MCP 客户端和脚本。Token 的权限不会超过你的角色，创建后只显示一次。</p>
  <form id="token-form" class="stack-form"><label>名称<input name="name" placeholder="例如：github-actions-sourcemaps" required maxlength="100"></label>
  <fieldset><legend>权限</legend>${data.scopes.map((scope) => `<label class="check"><input type="checkbox" name="scope" value="${esc(scope)}"> ${esc(SCOPE_LABELS[scope] || scope)} <code>${esc(scope)}</code></label>`).join('')}</fieldset>
  <fieldset><legend>项目范围（不选表示全部项目）</legend>${state.projects.map((project) => `<label class="check"><input type="checkbox" name="project" value="${esc(project.id)}"> ${esc(project.name)}</label>`).join('') || '<span class="issue-meta">暂无项目</span>'}</fieldset>
  <label>有效期<select name="expires"><option value="30">30 天</option><option value="90" selected>90 天</option><option value="365">1 年</option><option value="">永不过期（不推荐）</option></select></label><button>创建 Token</button></form><div id="token-created"></div></section>
  <section class="card"><h3>我的 Token</h3>${data.tokens.length ? `<div class="list">${data.tokens.map((token) => `<div class="list-row"><div><strong>${esc(token.name)}</strong> <code>${esc(token.prefix)}…</code><span class="issue-meta">${token.scopes.map(esc).join(', ')}${token.projectIds ? ` · ${token.projectIds.length} 个项目` : ' · 全部项目'}</span><span class="issue-meta">${token.expiresAt ? `${time(token.expiresAt)} 过期` : '永不过期'} · ${token.lastUsedAt ? `最近使用 ${time(token.lastUsedAt)}` : '从未使用'}</span></div><button class="secondary danger" data-revoke="${esc(token.id)}">吊销</button></div>`).join('')}</div>` : '<p class="issue-meta">还没有 Token。</p>'}</section></div>`;
  $('#token-form').onsubmit = async (event) => {
    event.preventDefault();
    const form = new FormData(event.target);
    const body = { name: form.get('name'), scopes: form.getAll('scope'), projectIds: form.getAll('project'), expiresInDays: form.get('expires') ? Number(form.get('expires')) : null };
    try {
      const result = await send('/tokens', 'POST', body);
      await showTokens();
      $('#token-created').innerHTML = `<div class="notice"><strong>请立即复制，此 Token 之后无法再次查看：</strong><pre class="code">${esc(result.token)}</pre><button class="secondary" id="copy-token">复制</button></div>`;
      $('#copy-token').onclick = async () => { await navigator.clipboard.writeText(result.token); toast('已复制'); };
    } catch (error) { toast(error.message); }
  };
  $('#tokens-view').querySelectorAll('[data-revoke]').forEach((button) => { button.onclick = async () => {
    if (!await ask({ title: '吊销 Token', text: '使用此 Token 的 CI 或客户端会立即失去访问权限。', submit: '吊销' })) return;
    try { await send(`/tokens/${button.dataset.revoke}`, 'DELETE'); toast('已吊销'); showTokens(); } catch (error) { toast(error.message); }
  }; });
}

// ---- Members ----

async function showMembers() {
  showView('members');
  const me = state.session.user;
  const isOwner = me.role === 'owner';
  const [users, invites, settings] = await Promise.all([json('/users'), json('/invites'), isOwner ? json('/instance/settings') : Promise.resolve(null)]);
  const roleOptions = (selected) => Object.entries(ROLE_LABELS).filter(([role]) => isOwner || role !== 'owner').map(([role, label]) => `<option value="${role}" ${role === selected ? 'selected' : ''}>${label}</option>`).join('');
  const editable = (user) => user.id !== me.id && (isOwner || user.role !== 'owner');
  $('#members-view').innerHTML = `<div class="setup-grid">
  <section class="card"><h3>邀请成员</h3><form id="invite-create" class="stack-form"><label>邮箱<input name="email" type="email" required></label><label>角色<select name="role">${roleOptions('member')}</select></label>${state.session.passwordReset ? '<label class="check"><input type="checkbox" name="sendEmail" checked> 发送邀请邮件</label>' : ''}<button>邀请</button></form><p class="issue-meta">邀请链接 7 天内有效、只能使用一次。${state.session.passwordReset ? '' : '服务端未配置邮件，请通过可信渠道把链接发给对方。'}</p><div id="invite-created"></div></section>
  ${settings ? `<section class="card"><h3>安全策略</h3><label class="check"><input type="checkbox" id="require-2fa" ${settings.require2fa ? 'checked' : ''}> 要求所有成员开启两步验证</label><p class="issue-meta">开启后，用密码登录且未设置两步验证的成员必须先完成设置。你需要先为自己的账号开启。</p><h3 class="subhead">邮件</h3><p class="issue-meta">${settings.email.configured ? (settings.email.links ? 'SMTP 已配置。邮件告警、找回密码和邀请邮件可用。' : 'SMTP 已配置，但没有设置 TRACESPIDER_PUBLIC_URL，找回密码和邀请邮件不可用。') : '未配置 SMTP。设置 TRACESPIDER_SMTP_HOST 和 TRACESPIDER_SMTP_FROM 后可发送邮件告警、找回密码和邀请邮件。'}</p>${settings.email.configured ? '<button class="secondary" id="email-test">给我发一封测试邮件</button>' : ''}</section>` : ''}
  <section class="card wide"><h3>成员</h3><div class="list">${users.users.map((user) => `<div class="list-row"><div><strong>${esc(user.name)}</strong> ${user.id === me.id ? '<span class="tag">你</span>' : ''}${user.disabled ? '<span class="tag">已禁用</span>' : ''}<span class="issue-meta">${esc(user.email)} · ${user.twoFactorEnabled ? '已开启两步验证' : '未开启两步验证'}</span></div>${editable(user) ? `<div class="row-actions"><select data-role="${esc(user.id)}">${roleOptions(user.role)}</select>${user.twoFactorEnabled ? `<button class="secondary" data-reset2fa="${esc(user.id)}">重置两步验证</button>` : ''}<button class="secondary ${user.disabled ? '' : 'danger'}" data-disable="${esc(user.id)}" data-disabled="${user.disabled}">${user.disabled ? '启用' : '禁用'}</button></div>` : `<span class="issue-meta">${esc(ROLE_LABELS[user.role])}</span>`}</div>`).join('')}</div></section>
  <section class="card wide"><h3>待接受的邀请</h3>${invites.invites.length ? `<div class="list">${invites.invites.map((invite) => `<div class="list-row"><div><strong>${esc(invite.email)}</strong><span class="issue-meta">${esc(ROLE_LABELS[invite.role])} · ${time(invite.expiresAt)} 过期</span></div><button class="secondary danger" data-revoke-invite="${esc(invite.id)}">撤销</button></div>`).join('')}</div>` : '<p class="issue-meta">没有待接受的邀请。</p>'}</section></div>`;

  $('#invite-create').onsubmit = async (event) => {
    event.preventDefault();
    try {
      const data = formData(event.target);
      const result = await send('/invites', 'POST', { email: data.email, role: data.role, sendEmail: data.sendEmail === 'on' });
      await showMembers();
      const status = result.emailed ? `邀请邮件已发送到 ${esc(result.invite.email)}。也可以复制链接：` : result.emailError ? `<span class="error-text">邀请邮件发送失败：${esc(result.emailError)}</span>。请复制链接手动发送：` : '邀请链接（只显示一次）：';
      $('#invite-created').innerHTML = `<div class="notice"><strong>${status}</strong><pre class="code">${esc(result.url)}</pre><button class="secondary" id="copy-invite">复制</button></div>`;
      $('#copy-invite').onclick = async () => { await navigator.clipboard.writeText(result.url); toast('已复制'); };
    } catch (error) { toast(error.message); }
  };
  const update = async (id, body, message) => { try { await send(`/users/${id}`, 'PATCH', body); toast(message); } catch (error) { toast(error.message); } showMembers(); };
  $('#members-view').querySelectorAll('[data-role]').forEach((select) => { select.onchange = () => update(select.dataset.role, { role: select.value }, '角色已更新'); });
  $('#members-view').querySelectorAll('[data-disable]').forEach((button) => { button.onclick = async () => {
    const disable = button.dataset.disabled !== 'true';
    if (disable && !await ask({ title: '禁用成员', text: '该成员会被立即登出，其 API Token 也会失效。', submit: '禁用' })) return;
    update(button.dataset.disable, { disabled: disable }, disable ? '已禁用' : '已启用');
  }; });
  $('#members-view').querySelectorAll('[data-reset2fa]').forEach((button) => { button.onclick = async () => {
    if (!await ask({ title: '重置两步验证', text: '用于成员丢失手机和恢复码的情况。请先通过其他渠道确认对方身份。', submit: '重置' })) return;
    update(button.dataset.reset2fa, { resetTwoFactor: true }, '已重置，该成员需要重新登录');
  }; });
  $('#members-view').querySelectorAll('[data-revoke-invite]').forEach((button) => { button.onclick = async () => {
    try { await send(`/invites/${button.dataset.revokeInvite}`, 'DELETE'); toast('已撤销'); } catch (error) { toast(error.message); }
    showMembers();
  }; });
  if ($('#email-test')) $('#email-test').onclick = async () => {
    try { const result = await send('/instance/email/test', 'POST', {}); toast(`测试邮件已发送到 ${result.to}`); } catch (error) { toast(error.message); }
  };
  if ($('#require-2fa')) $('#require-2fa').onchange = async (event) => {
    try { await send('/instance/settings', 'PATCH', { require2fa: event.target.checked }); toast(event.target.checked ? '已要求所有成员开启两步验证' : '已取消强制要求'); }
    catch (error) { event.target.checked = !event.target.checked; toast(error.message); }
  };
}

// ---- Audit log ----

async function showAudit(append = false) {
  showView('audit');
  if (!append) state.auditBefore = null;
  const data = await json(`/audit-logs?limit=100${state.auditBefore ? `&before=${encodeURIComponent(state.auditBefore)}` : ''}`);
  const rows = data.entries.map((entry) => `<div class="audit-row"><time>${time(entry.created_at)}</time><span>${esc(entry.actor)}</span><code>${esc(entry.action)}</code><span class="issue-meta">${esc(entry.target || '')}${entry.metadata ? ` ${esc(JSON.stringify(entry.metadata))}` : ''}</span><span class="issue-meta">${esc(entry.ip || '')}</span></div>`).join('');
  if (!append) $('#audit-view').innerHTML = `<section class="card"><h3>最近的安全事件</h3><div id="audit-rows"></div><button class="secondary" id="audit-more" hidden>加载更多</button></section>`;
  $('#audit-rows').insertAdjacentHTML('beforeend', rows || (append ? '' : '<p class="issue-meta">暂无记录。</p>'));
  state.auditBefore = data.entries.at(-1)?.created_at || state.auditBefore;
  $('#audit-more').hidden = data.entries.length < 100;
  $('#audit-more').onclick = () => showAudit(true);
}

// ---- Shared UI ----

function ask({ title, text = '', fields = [], submit = '确定' }) {
  const dialog = $('#ask-dialog');
  $('#ask-title').textContent = title;
  $('#ask-text').textContent = text;
  $('#ask-submit').textContent = submit;
  $('#ask-fields').innerHTML = fields.map((field) => `<label>${esc(field.label)}<input name="${esc(field.name)}" type="${esc(field.type || 'text')}" autocomplete="${esc(field.autocomplete || 'off')}" required></label>`).join('');
  return new Promise((resolve) => {
    $('#ask-form').onsubmit = (event) => { event.preventDefault(); dialog.close(); resolve(formData(event.target)); };
    $('#ask-cancel').onclick = () => { dialog.close(); resolve(null); };
    dialog.oncancel = () => resolve(null);
    dialog.showModal();
    dialog.querySelector('input')?.focus();
  });
}

function toast(message) { $('#toast').textContent = message; $('#toast').classList.add('show'); setTimeout(() => $('#toast').classList.remove('show'), 3500); }

const VIEW_HANDLERS = { issues: refresh, setup: showSetup, account: showAccount, tokens: showTokens, members: showMembers, audit: () => showAudit() };
document.querySelectorAll('.nav').forEach((button) => { button.onclick = () => { Promise.resolve(VIEW_HANDLERS[button.dataset.view]()).catch((error) => toast(error.message)); }; });
$('#project-select').onchange = (event) => { state.project = state.projects.find((project) => project.id === event.target.value); refresh(); };
$('#issue-list').onclick = (event) => { const row = event.target.closest('[data-issue]'); if (row) openIssue(row.dataset.issue); };
$('#status-filters').onclick = (event) => { if (!event.target.dataset.status) return; state.status = event.target.dataset.status; document.querySelectorAll('#status-filters button').forEach((button) => button.classList.toggle('active', button === event.target)); refresh(); };
let searchTimer; $('#search').oninput = (event) => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { state.query = event.target.value; refresh(); }, 250); };
$('#new-project').onclick = () => $('#project-dialog').showModal();
$('#close-dialog').onclick = $('#cancel-project').onclick = () => $('#project-dialog').close();
$('#project-form').onsubmit = async (event) => { event.preventDefault(); const data = new FormData(event.target); const origins = data.get('origins').split(',').map((item) => item.trim()).filter(Boolean); try { const result = await send('/projects', 'POST', { name: data.get('name'), settings: { allowedOrigins: origins } }); state.projects.unshift(result.project); state.project = result.project; renderProjects(); $('#project-dialog').close(); event.target.reset(); showSetup(); toast('项目已创建'); } catch (error) { toast(error.message); } };

boot();
