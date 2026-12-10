const state = { token: sessionStorage.getItem('tracespider.token') || '', projects: [], project: null, status: 'unresolved', query: '', issue: null, events: [], view: 'issues' };
const $ = (selector) => document.querySelector(selector);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const time = (value) => new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(value));

async function api(path, options = {}) {
  const response = await fetch(`/api/v1${path}`, { ...options, headers: { authorization: `Bearer ${state.token}`, 'content-type': 'application/json', ...options.headers } });
  if (!response.ok) { const body = await response.json().catch(() => ({})); throw new Error(body.error || `${response.status} ${response.statusText}`); }
  return response;
}
const json = (path, options) => api(path, options).then((response) => response.json());
const projectPath = () => `/projects/${state.project.id}`;
const dsn = () => `${location.protocol}//${state.project.public_key}@${location.host}/api/v1/${state.project.id}`;

async function connect(token) {
  state.token = token;
  try {
    const data = await json('/projects');
    state.projects = data.projects;
    sessionStorage.setItem('tracespider.token', token);
    $('#auth').hidden = true; $('#app').hidden = false;
    state.project = state.projects[0] || null;
    renderProjects();
    if (state.project) await refresh(); else showSetup();
  } catch (error) { $('#auth-error').textContent = error.message; }
}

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
  $('#issue-list').innerHTML = issues.length ? issues.map((issue) => `<button class="issue-row" data-issue="${issue.id}"><span><span class="issue-title"><i class="level"></i>${esc(issue.title)}</span><span class="issue-meta">${esc(issue.culprit)} · ${esc(issue.last_release || '无 Release')} · ${esc(issue.environment)}</span></span><span class="number">${issue.event_count}</span><span class="number users">${issue.affected_users}</span><span class="number last-seen">${time(issue.last_seen)}</span></button>`).join('') : '<div class="empty">这里很安静。没有匹配的错误。</div>';
}

async function openIssue(id) {
  const data = await json(`${projectPath()}/issues/${id}`);
  state.issue = data.issue; state.events = data.events; state.view = 'detail';
  $('#issues-view').hidden = true; $('#setup-view').hidden = true; $('#detail-view').hidden = false;
  $('#page-title').textContent = 'Issue 详情';
  renderDetail();
}

function renderDetail() {
  const issue = state.issue; const event = state.events[0]; const exception = event?.exception?.values.at(-1); const frames = exception?.stacktrace?.frames || [];
  $('#detail-view').innerHTML = `<button class="back" id="back">← 返回 Issues</button><div class="detail-top"><div><p class="eyebrow">${esc(issue.level.toUpperCase())} · ${esc(issue.status.toUpperCase())}</p><h2>${esc(issue.title)}</h2><span class="issue-meta">${esc(issue.culprit)}</span></div><div class="detail-actions"><button class="secondary" id="copy-ai">复制 AI 复现日志</button><button class="secondary" id="agent-run">Agent 修复 PR</button><button id="toggle-status">${issue.status === 'resolved' ? '重新打开' : '标记已解决'}</button></div></div><div class="tags"><span class="tag">${issue.event_count} 次事件</span><span class="tag">${issue.affected_users} 位用户</span><span class="tag">Release ${esc(issue.last_release || '—')}</span><span class="tag">${esc(issue.environment)}</span><span class="tag">首次 ${time(issue.first_seen)}</span></div><div class="detail-grid"><section class="card"><h3>调用栈 · 最早调用到抛错位置</h3><div class="stack">${frames.length ? frames.map((frame) => `<div class="frame ${frame.in_app !== false ? 'app' : ''}">${esc(frame.function || '<anonymous>')}<br><span>${esc(frame.filename || frame.abs_path)}:${frame.lineno || '?'}:${frame.colno || '?'}</span>${frame.context_line ? `<pre>${esc(frame.context_line)}</pre>` : ''}</div>`).join('') : `<pre>${esc(exception?.rawStack || event?.message || '无调用栈')}</pre>`}</div></section><section class="card"><h3>最近一次事件</h3><dl class="kv"><dt>Event ID</dt><dd>${esc(event?.event_id)}</dd><dt>时间</dt><dd>${esc(event?.timestamp)}</dd><dt>路由</dt><dd>${esc(event?.transaction || event?.contexts?.page?.path || '—')}</dd><dt>Session</dt><dd>${esc(event?.session_id || '—')}</dd><dt>Trace</dt><dd>${esc(event?.trace_id || '—')}</dd><dt>平台</dt><dd>${esc(event?.platform)}</dd></dl></section></div><section class="card ai-panel"><h3>出错前的用户与系统轨迹</h3>${event?.breadcrumbs?.length ? event.breadcrumbs.map((crumb) => `<div class="crumb"><time>${new Date(crumb.timestamp).toLocaleTimeString('zh-CN', { hour12: false })}</time><div>${esc(crumb.message)}<small>${esc(crumb.category)} ${crumb.data ? esc(JSON.stringify(crumb.data)) : ''}</small></div></div>`).join('') : '<div class="empty">此事件没有面包屑</div>'}</section><section class="card ai-panel"><h3>设备、请求与自定义上下文</h3><pre>${esc(JSON.stringify({ request: event?.request, user: event?.user, contexts: event?.contexts, tags: event?.tags, extra: event?.extra }, null, 2))}</pre></section><section class="card ai-panel" id="agent-runs"></section>`;
  $('#back').onclick = refresh;
  $('#toggle-status').onclick = toggleStatus;
  $('#copy-ai').onclick = copyAi;
  $('#agent-run').onclick = startAgent;
  loadAgentRuns();
}

async function toggleStatus() {
  const status = state.issue.status === 'resolved' ? 'unresolved' : 'resolved';
  await json(`${projectPath()}/issues/${state.issue.id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
  state.issue.status = status; renderDetail(); toast(status === 'resolved' ? '已解决；再次出现时自动回归打开' : '已重新打开');
}
async function copyAi() {
  const response = await api(`${projectPath()}/issues/${state.issue.id}/events/${state.events[0].event_id}/ai`);
  await navigator.clipboard.writeText(await response.text()); toast('AI 复现日志已复制');
}
async function startAgent() {
  try { await json(`${projectPath()}/issues/${state.issue.id}/agent-runs`, { method: 'POST', body: '{}' }); toast('Agent 作业已排队'); setTimeout(loadAgentRuns, 1200); }
  catch (error) { toast(error.message); }
}
async function loadAgentRuns() {
  if (state.view !== 'detail') return;
  const data = await json(`${projectPath()}/agent-runs?issueId=${state.issue.id}`);
  $('#agent-runs').innerHTML = `<h3>Agent 运行记录</h3>${data.runs.length ? data.runs.map((run) => `<div class="crumb"><time>${esc(run.status)}</time><div>${run.pr_url ? `<a href="${esc(run.pr_url)}" target="_blank" rel="noreferrer">${esc(run.pr_url)}</a>` : esc(run.branch || run.id)}<small>${esc(run.created_at)} ${esc(run.error || '')}</small>${run.output ? `<pre>${esc(run.output)}</pre>` : ''}</div></div>`).join('') : '<span class="issue-meta">暂无运行。Agent 默认关闭，配置后可从这里创建隔离修复作业。</span>'}`;
}

function showSetup() {
  state.view = 'setup'; $('#issues-view').hidden = true; $('#detail-view').hidden = true; $('#setup-view').hidden = false; $('#page-title').textContent = '接入与设置';
  if (!state.project) { $('#setup-view').innerHTML = '<div class="empty">先创建一个项目，获取 DSN。</div>'; return; }
  $('#setup-view').innerHTML = `<div class="setup-grid"><section class="card"><h3>1. 浏览器接入</h3><pre class="code">npm install @tracespider/sdk\n\nimport { init } from '@tracespider/sdk';\ninit({\n  dsn: '${esc(dsn())}',\n  release: 'web@1.0.0',\n  environment: 'production'\n});</pre></section><section class="card"><h3>2. Node / Express 接入</h3><pre class="code">import { init, requestHandler, errorHandler }\n  from '@tracespider/sdk/node';\ninit({ dsn: process.env.TRACESPIDER_DSN });\napp.use(requestHandler());\n// routes\napp.use(errorHandler());</pre></section><section class="card"><h3>当前 DSN</h3><p class="dsn">${esc(dsn())}</p><p class="issue-meta">DSN 只含公开写入密钥，不能读取事件。生产环境请限制允许来源。</p></section><section class="card"><h3>AI Agent</h3><p class="issue-meta">设置 TRACESPIDER_AGENT_COMMAND、TRACESPIDER_TARGET_REPO 和 TRACESPIDER_VERIFY_COMMAND。每个 Issue 详情可复制 AI 日志或创建修复作业，默认生成草稿 PR。</p></section></div>`;
}
function showView(view) { state.view = view; $('#issues-view').hidden = view !== 'issues'; $('#detail-view').hidden = true; $('#setup-view').hidden = view !== 'setup'; $('#page-title').textContent = view === 'setup' ? '接入与设置' : 'Issues'; }
function toast(message) { $('#toast').textContent = message; $('#toast').classList.add('show'); setTimeout(() => $('#toast').classList.remove('show'), 3500); }

$('#auth-form').onsubmit = (event) => { event.preventDefault(); connect($('#token').value); };
$('#project-select').onchange = (event) => { state.project = state.projects.find((project) => project.id === event.target.value); refresh(); };
$('#issue-list').onclick = (event) => { const row = event.target.closest('[data-issue]'); if (row) openIssue(row.dataset.issue); };
$('#status-filters').onclick = (event) => { if (!event.target.dataset.status) return; state.status = event.target.dataset.status; document.querySelectorAll('#status-filters button').forEach((button) => button.classList.toggle('active', button === event.target)); refresh(); };
let searchTimer; $('#search').oninput = (event) => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { state.query = event.target.value; refresh(); }, 250); };
document.querySelectorAll('.nav').forEach((button) => { button.onclick = () => { document.querySelectorAll('.nav').forEach((item) => item.classList.toggle('active', item === button)); button.dataset.view === 'setup' ? showSetup() : refresh(); }; });
$('#new-project').onclick = () => $('#project-dialog').showModal();
$('#close-dialog').onclick = $('#cancel-project').onclick = () => $('#project-dialog').close();
$('#project-form').onsubmit = async (event) => { event.preventDefault(); const data = new FormData(event.target); const origins = data.get('origins').split(',').map((item) => item.trim()).filter(Boolean); try { const result = await json('/projects', { method: 'POST', body: JSON.stringify({ name: data.get('name'), settings: { allowedOrigins: origins } }) }); state.projects.unshift(result.project); state.project = result.project; renderProjects(); $('#project-dialog').close(); event.target.reset(); showSetup(); toast('项目已创建'); } catch (error) { toast(error.message); } };
$('#logout').onclick = () => { sessionStorage.removeItem('tracespider.token'); location.reload(); };
if (state.token) connect(state.token);
