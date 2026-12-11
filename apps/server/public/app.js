const state = { session: null, permissions: new Set(), projects: [], project: null, status: 'unresolved', query: '', sort: 'last_seen', issue: null, events: [], eventIndex: 0, moreEvents: false, tags: [], assignees: null, view: 'issues', auditBefore: null };
const $ = (selector) => document.querySelector(selector);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const time = (value) => new Intl.DateTimeFormat('en-US', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
const can = (permission) => state.permissions.has(permission);
const ROLE_LABELS = { owner: 'Owner', admin: 'Admin', member: 'Member', viewer: 'Viewer' };
const SCOPE_LABELS = { 'project:read': 'View projects', 'project:write': 'Create and edit projects', 'issue:read': 'Read issues and events', 'issue:write': 'Change issue status', 'artifact:write': 'Upload source maps', 'agent:run': 'Trigger agent runs', 'agent:configure': 'Configure agent commands' };
const SSO_ERRORS = {
  setup_required: 'This instance has not been set up yet. Create the owner account with the setup code first.',
  provider_unavailable: 'Could not reach the identity provider. Try again later or contact an administrator.',
  denied: 'The identity provider denied the sign-in.',
  expired: 'The sign-in request expired. Please sign in again.',
  failed: 'Single sign-on failed. Please try again.',
  email_unverified: 'The identity provider did not return a verified email, so no account could be matched.',
  no_account: 'There is no TraceSpider account for this email. Ask an administrator to invite you.',
  domain_not_allowed: 'This email domain is not allowed to sign up through single sign-on.',
  disabled: 'Your account has been disabled.',
};
const VIEWS = ['issues', 'detail', 'setup', 'account', 'tokens', 'members', 'audit'];
const METHOD_LABELS = { password: 'Email and password', oidc: 'Single sign-on (SSO)', passkey: 'Passkey' };
const TITLES = { issues: 'Issues', detail: 'Issue details', setup: 'Setup', account: 'Account security', tokens: 'API Token', members: 'Members and teams', audit: 'Audit log' };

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
// Sentry SDKs require a DSN that ends in a number, so they use the project's numeric ID.
const sentryDsn = () => state.project.ingest_id ? `${location.protocol}//${state.project.public_key}@${location.host}/${state.project.ingest_id}` : '';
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
  state.assignees = null;
  const ssoName = session.oidc?.enabled ? `Sign in with ${session.oidc.name}` : '';
  $('#sso-login').hidden = !ssoName; $('#sso-login').textContent = ssoName;
  $('#invite-sso').hidden = !ssoName; $('#invite-sso a').textContent = ssoName && `Accept invitation with ${session.oidc.name}`;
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
    $('#invite-info').textContent = `You have been invited to join as ${ROLE_LABELS[invite.role] || invite.role}. Account email: ${invite.email}`;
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
  if (result.method === 'recovery_code') toast(`Recovery code used. ${result.recoveryCodesRemaining} remaining.`);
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
  toast('Password reset. Sign in with your new password.');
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
  } catch (error) { $('#auth-error').textContent = error.name === 'NotAllowedError' ? 'Cancelled, or no passkey is available on this device.' : error.message; }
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
  const issues = json(`${projectPath()}/issues?status=${state.status}&sort=${state.sort}&query=${encodeURIComponent(state.query)}`)
    .catch((error) => error.code === 'invalid_search' ? { issues: [], searchError: error.message } : Promise.reject(error));
  const [stats, data] = await Promise.all([json(`${projectPath()}/stats`), issues, loadAssignees()]);
  const metrics = [['Unresolved issues', stats.unresolved], ['Total events', stats.events], ['All issues', stats.issues], ['Affected users', stats.affectedUsers]];
  if (stats.crashFreeSessions !== null) metrics.push(['Crash-free sessions', `${stats.crashFreeSessions}%`]);
  $('#metrics').innerHTML = metrics.map(([label, value]) => `<div class="metric"><span>${label}</span><strong>${typeof value === 'number' ? Number(value).toLocaleString() : esc(value)}</strong></div>`).join('');
  $('#nav-count').textContent = stats.unresolved;
  renderTrend(stats.series, $('#trend'), 'Events per hour · last 7 days');
  renderIssues(data.issues, data.searchError);
}

/** Accounts and teams that can be assigned issues of the current project; loaded once per project and sign-in. */
async function loadAssignees() {
  const projectId = state.project?.id;
  if (state.assignees?.projectId !== projectId) {
    const data = await json(`/assignees?projectId=${encodeURIComponent(projectId)}`).catch(() => ({ assignees: [], teams: [] }));
    state.assignees = { projectId, users: data.assignees, teams: data.teams || [] };
  }
  return state.assignees;
}
function assigneeLabel(issue) {
  if (issue.assignee_team_id) { const team = state.assignees?.teams.find((item) => item.id === issue.assignee_team_id); return team ? `#${team.slug}` : 'a team without access'; }
  if (issue.assignee_id) return state.assignees?.users.find((user) => user.id === issue.assignee_id)?.name || 'an inactive account';
  return '';
}

/** Events per hour for the last 7 days, from the hourly buckets the server keeps after raw events expire. */
function renderTrend(series, card, title) {
  const HOURS = 168;
  const counts = new Map(series.map((row) => [row.bucket, row.count]));
  const currentHour = Math.floor(Date.now() / 3600_000) * 3600_000;
  const points = Array.from({ length: HOURS }, (_, index) => {
    const date = new Date(currentHour - (HOURS - 1 - index) * 3600_000);
    return { date, count: counts.get(date.toISOString().slice(0, 13)) || 0 };
  });
  const total = points.reduce((sum, point) => sum + point.count, 0);
  card.innerHTML = `<h3>${esc(title)}</h3>`;
  if (!total) { card.insertAdjacentHTML('beforeend', '<div class="trend-empty">No events in the last 7 days</div>'); return; }

  const max = Math.max(...points.map((point) => point.count));
  const peak = points.find((point) => point.count === max);
  const hourLabel = (date) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
  const dayLabel = (date) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(date);
  const WIDTH = 1000, HEIGHT = 120, TOP = 6;
  const x = (index) => (index / (HOURS - 1)) * WIDTH;
  const y = (count) => TOP + (1 - count / max) * (HEIGHT - TOP);
  const line = points.map((point, index) => `${index ? 'L' : 'M'}${x(index).toFixed(1)},${y(point.count).toFixed(1)}`).join('');
  const days = points.map((point, index) => ({ point, index })).filter(({ point }) => point.date.getHours() === 0);
  const daily = new Map();
  for (const point of points) daily.set(dayLabel(point.date), (daily.get(dayLabel(point.date)) || 0) + point.count);

  card.insertAdjacentHTML('beforeend', `
    <div class="trend-body">
      <div class="trend-axis"><span>${Number(max).toLocaleString()}</span><span>0</span></div>
      <div class="trend-plot" tabindex="0" role="img" aria-label="Events per hour over the last 7 days: ${total.toLocaleString()} in total, peak of ${max.toLocaleString()} at ${esc(hourLabel(peak.date))}. Use the left and right arrow keys to read each hour.">
        <svg viewBox="0 0 ${WIDTH} ${HEIGHT}" preserveAspectRatio="none" aria-hidden="true">
          <line class="trend-grid" x1="0" x2="${WIDTH}" y1="${TOP}" y2="${TOP}" vector-effect="non-scaling-stroke"/>
          <line class="trend-grid" x1="0" x2="${WIDTH}" y1="${HEIGHT}" y2="${HEIGHT}" vector-effect="non-scaling-stroke"/>
          <path class="trend-area" d="${line}L${WIDTH},${HEIGHT}L0,${HEIGHT}Z"/>
          <path class="trend-line" d="${line}" vector-effect="non-scaling-stroke"/>
        </svg>
        <div class="trend-crosshair" hidden></div><div class="trend-dot" hidden></div><div class="trend-tooltip" hidden></div>
      </div>
      <div class="trend-ticks">${days.map(() => '<span></span>').join('')}</div>
    </div>
    <details class="trend-table"><summary>Show daily totals</summary><table><thead><tr><th>Day</th><th>Events</th></tr></thead><tbody></tbody></table></details>`);

  // Positions are set through the CSSOM because the CSP forbids inline style attributes.
  card.querySelectorAll('.trend-ticks span').forEach((tick, position) => {
    const left = (x(days[position].index) / WIDTH) * 100;
    tick.textContent = dayLabel(days[position].point.date);
    tick.style.left = `${left}%`;
    tick.classList.toggle('start', left < 4);
    tick.classList.toggle('end', left > 96);
  });
  const tbody = card.querySelector('tbody');
  for (const [day, count] of daily) {
    const row = tbody.insertRow();
    row.insertCell().textContent = day;
    row.insertCell().textContent = count.toLocaleString();
  }

  const plot = card.querySelector('.trend-plot');
  const [crosshair, dot, tooltip] = ['.trend-crosshair', '.trend-dot', '.trend-tooltip'].map((selector) => plot.querySelector(selector));
  let active = HOURS - 1;
  const show = (index) => {
    active = Math.max(0, Math.min(HOURS - 1, index));
    const point = points[active];
    const left = (x(active) / WIDTH) * 100;
    crosshair.style.left = dot.style.left = `${left}%`;
    dot.style.top = `${(y(point.count) / HEIGHT) * 100}%`;
    tooltip.textContent = `${hourLabel(point.date)} · ${point.count.toLocaleString()} ${point.count === 1 ? 'event' : 'events'}`;
    tooltip.style.left = `${left}%`;
    tooltip.classList.toggle('flip', left > 70);
    crosshair.hidden = dot.hidden = tooltip.hidden = false;
  };
  const hide = () => { crosshair.hidden = dot.hidden = tooltip.hidden = true; };
  plot.addEventListener('pointermove', (event) => {
    const box = plot.getBoundingClientRect();
    show(Math.round(((event.clientX - box.left) / box.width) * (HOURS - 1)));
  });
  plot.addEventListener('pointerleave', hide);
  plot.addEventListener('focus', () => show(active));
  plot.addEventListener('blur', hide);
  plot.addEventListener('keydown', (event) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, Home: -HOURS, End: HOURS }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    show(active + step);
  });
}

function renderIssues(issues, searchError) {
  if (searchError) { $('#issue-list').innerHTML = `<div class="empty"><span class="error-text">${esc(searchError)}</span></div>`; return; }
  $('#issue-list').innerHTML = issues.length ? issues.map((issue) => `<button class="issue-row" data-issue="${esc(issue.id)}"><span><span class="issue-title"><i class="level"></i>${esc(issue.title)}</span><span class="issue-meta">${esc(issue.culprit)} · ${esc(issue.last_release || 'No release')} · ${esc(issue.environment)}${issue.status !== 'unresolved' && state.status === 'all' ? ` · ${esc(statusText(issue))}` : ''}${assigneeLabel(issue) ? ` · Assigned to ${esc(assigneeLabel(issue))}` : ''}</span></span><span class="number">${issue.event_count.toLocaleString()}</span><span class="number users">${issue.affected_users.toLocaleString()}</span><span class="number last-seen">${time(issue.last_seen)}</span></button>`).join('') : '<div class="empty">All quiet. No matching errors.</div>';
}

function statusText(issue) {
  if (issue.status === 'resolved' && issue.resolved_in) return issue.resolved_in.mode === 'next_release' ? `Resolved in the release after ${issue.resolved_in.release}` : `Resolved in ${issue.resolved_in.release}`;
  if (issue.status === 'ignored' && issue.ignore_until) {
    const until = issue.ignore_until;
    const parts = [until.time && time(until.time), until.event_count && `${until.event_count.toLocaleString()} events`, until.affected_users && `${until.affected_users.toLocaleString()} users`].filter(Boolean);
    return `Ignored until ${parts.join(' or ')}`;
  }
  return { unresolved: 'Unresolved', resolved: 'Resolved', ignored: 'Ignored' }[issue.status] || issue.status;
}

async function openIssue(id) {
  const [data, tags, stats] = await Promise.all([json(`${issuePath(id)}`), json(`${issuePath(id)}/tags`), json(`${issuePath(id)}/stats?hours=168`), loadAssignees()]);
  Object.assign(state, { issue: data.issue, events: data.events, eventIndex: 0, moreEvents: data.events.length === 20, tags: tags.tags, issueSeries: stats.series });
  showView('detail');
  renderDetail();
}
const issuePath = (id = state.issue.id) => `${projectPath()}/issues/${encodeURIComponent(id)}`;

/** Search term for one tag value, quoted when it contains spaces or quotes. */
const tagSearch = (key, value) => `${key}:${/[\s"]/.test(value) ? `"${value.replace(/["\\]/g, '\\$&')}"` : value}`;
const share = (count, total) => { const value = (count / total) * 100; return value < 1 ? '<1%' : `${Math.round(value)}%`; };

function statusControls(issue) {
  if (!can('issue:write')) return '';
  if (issue.status !== 'unresolved') return '<button id="reopen">Reopen</button>';
  return `<select id="status-action" aria-label="Resolve or ignore this issue"><option value="">Resolve or ignore…</option>
    <optgroup label="Resolve"><option value="resolve">Resolve now</option>${issue.last_release ? `<option value="resolve-next">In the next release (after ${esc(issue.last_release)})</option>` : ''}<option value="resolve-release">In a specific release…</option></optgroup>
    <optgroup label="Ignore"><option value="ignore">Ignore</option><option value="ignore-60">For 1 hour</option><option value="ignore-1440">For 24 hours</option><option value="ignore-10080">For 7 days</option><option value="ignore-events">Until 100 more events</option><option value="ignore-users">Until 10 more users</option></optgroup></select>`;
}

function assigneeControl(issue) {
  const label = assigneeLabel(issue);
  if (!can('issue:write')) return label ? `<span class="tag">Assigned to ${esc(label)}</span>` : '';
  const { users, teams } = state.assignees;
  const current = issue.assignee_team_id ? `team:${issue.assignee_team_id}` : issue.assignee_id || '';
  const known = !current || users.some((user) => user.id === current) || teams.some((team) => `team:${team.id}` === current);
  const option = (value, text) => `<option value="${esc(value)}" ${value === current ? 'selected' : ''}>${esc(text)}</option>`;
  return `<select id="assignee" aria-label="Assignee"><option value="">Unassigned</option>${known ? '' : option(current, label)}${teams.length ? `<optgroup label="Teams">${teams.map((team) => option(`team:${team.id}`, `#${team.slug}`)).join('')}</optgroup>` : ''}<optgroup label="People">${users.map((user) => option(user.id, user.name)).join('')}</optgroup></select>`;
}

function tagsCard() {
  const tags = state.tags.filter((tag) => tag.values.length);
  if (!tags.length) return '<section class="card facets"><h3>Tags</h3><p class="issue-meta">No tags yet. Tags are recorded for events received from this version on.</p></section>';
  return `<section class="card facets"><h3>Tags · share of events</h3>${tags.map((tag) => `<div class="facet"><div class="facet-key">${esc(tag.key)}${tag.distinct > 5 ? ` <span>· ${tag.distinct.toLocaleString()} values</span>` : ''}</div>${tag.values.slice(0, 5).map((item) => `<button class="facet-value" data-search="${esc(tagSearch(tag.key, item.value))}" data-share="${(item.count / tag.total) * 100}" title="${esc(`${item.count.toLocaleString()} of ${tag.total.toLocaleString()} events. Click to find issues with ${tagSearch(tag.key, item.value)}`)}"><span class="facet-bar"></span><span class="facet-label">${esc(item.value)}</span><span class="number">${share(item.count, tag.total)}</span></button>`).join('')}</div>`).join('')}</section>`;
}

const replayId = (event) => { const id = event?.contexts?.replay?.replay_id; return typeof id === 'string' && /^[\da-f]{32}$/.test(id) ? id : null; };

function replayCard(event) {
  if (!replayId(event)) return '';
  return `<section class="card ai-panel" id="replay-card"><div class="event-nav"><h3>Session replay</h3><button class="secondary" id="replay-load">Watch replay</button></div><p class="issue-meta">Recorded in the user's browser around this error. Text and form values are masked unless the app unmasked them.</p><div id="replay-view"></div></section>`;
}

async function loadReplay(event) {
  const button = $('#replay-load');
  button.disabled = true;
  try {
    const data = await json(`${projectPath()}/replays/${replayId(event)}`);
    const { mountReplay } = await import('/replay.js');
    state.replayCleanup?.();
    state.replayCleanup = await mountReplay($('#replay-view'), data, event.event_id);
    button.hidden = true;
  } catch (error) {
    button.disabled = false;
    if (error.status === 404) { $('#replay-view').innerHTML = `<div class="empty">${esc(error.message)}</div>`; return; }
    throw error;
  }
}

function renderDetail() {
  state.replayCleanup?.();
  state.replayCleanup = undefined;
  const issue = state.issue; const event = state.events[state.eventIndex]; const exception = event?.exception?.values.at(-1); const frames = exception?.stacktrace?.frames || [];
  const actions = `${assigneeControl(issue)}<button class="secondary" id="copy-ai" ${event ? '' : 'disabled'}>Copy AI reproduction log</button>${can('agent:run') ? '<button class="secondary" id="agent-run">Run agent</button>' : ''}${statusControls(issue)}`;
  const position = state.events.length ? `Event ${state.eventIndex + 1} of ${state.events.length}${state.moreEvents ? '+' : ''}` : 'No stored events';
  $('#detail-view').innerHTML = `<button class="back" id="back">← Back to issues</button><div class="detail-top"><div><p class="eyebrow">${esc(issue.level.toUpperCase())} · ${esc(statusText(issue).toUpperCase())}</p><h2>${esc(issue.title)}</h2><span class="issue-meta">${esc(issue.culprit)}</span></div><div class="detail-actions">${actions}</div></div><div class="tags"><span class="tag">${issue.event_count.toLocaleString()} events</span><span class="tag">${issue.affected_users.toLocaleString()} users</span><span class="tag">Release ${esc(issue.last_release || '—')}</span><span class="tag">${esc(issue.environment)}</span><span class="tag">First seen ${time(issue.first_seen)}</span>${issue.first_release ? `<span class="tag">First release ${esc(issue.first_release)}</span>` : ''}</div>
  <section class="card trend" id="issue-trend"></section>
  <div class="detail-grid"><section class="card"><h3>Stack trace · oldest call to throw site</h3><div class="stack">${frames.length ? frames.map((frame) => `<div class="frame ${frame.in_app !== false ? 'app' : ''}">${esc(frame.function || '<anonymous>')}<br><span>${esc(frame.filename || frame.abs_path)}:${frame.lineno || '?'}:${frame.colno || '?'}</span>${frame.context_line ? `<pre>${esc(frame.context_line)}</pre>` : ''}</div>`).join('') : `<pre>${esc(exception?.rawStack || event?.message || 'No stack trace')}</pre>`}</div></section>
  <div class="side-stack"><section class="card"><div class="event-nav"><h3>${position}</h3><div class="row-actions"><button class="secondary" id="newer-event" aria-label="Newer event" ${state.eventIndex > 0 ? '' : 'disabled'}>Newer</button><button class="secondary" id="older-event" aria-label="Older event" ${state.eventIndex < state.events.length - 1 || state.moreEvents ? '' : 'disabled'}>Older</button></div></div><dl class="kv"><dt>Event ID</dt><dd>${esc(event?.event_id || '—')}</dd><dt>Time</dt><dd>${esc(event?.timestamp || '—')}</dd><dt>Release</dt><dd>${esc(event?.release || '—')}</dd><dt>Route</dt><dd>${esc(event?.transaction || event?.contexts?.page?.path || '—')}</dd><dt>Browser</dt><dd>${esc([event?.contexts?.browser?.name, event?.contexts?.browser?.version].filter(Boolean).join(' ') || '—')}</dd><dt>Session</dt><dd>${esc(event?.session_id || '—')}</dd><dt>Trace</dt><dd>${esc(event?.trace_id || '—')}</dd><dt>Platform</dt><dd>${esc(event?.platform || '—')}</dd></dl></section>${tagsCard()}</div></div>
  ${replayCard(event)}<section class="card ai-panel"><h3>User and system activity before the error</h3>${event?.breadcrumbs?.length ? event.breadcrumbs.map((crumb) => `<div class="crumb"><time>${new Date(crumb.timestamp).toLocaleTimeString('en-US', { hour12: false })}</time><div>${esc(crumb.message)}<small>${esc(crumb.category)} ${crumb.data ? esc(JSON.stringify(crumb.data)) : ''}</small></div></div>`).join('') : '<div class="empty">This event has no breadcrumbs</div>'}</section><section class="card ai-panel"><h3>Device, request, and custom context</h3><pre>${esc(JSON.stringify({ request: event?.request, user: event?.user, contexts: event?.contexts, tags: event?.tags, extra: event?.extra }, null, 2))}</pre></section><section class="card ai-panel" id="agent-runs"></section>`;
  renderTrend(state.issueSeries, $('#issue-trend'), 'This issue · events per hour, last 7 days');
  // Bar widths go through the CSSOM because the CSP forbids inline style attributes.
  $('#detail-view').querySelectorAll('.facet-value').forEach((button) => { button.querySelector('.facet-bar').style.width = `${Math.min(100, Number(button.dataset.share))}%`; });
  $('#back').onclick = refresh;
  $('#copy-ai').onclick = copyAi;
  if ($('#agent-run')) $('#agent-run').onclick = startAgent;
  if ($('#status-action')) $('#status-action').onchange = (change) => chooseStatus(change.target.value);
  if ($('#reopen')) $('#reopen').onclick = () => updateIssue({ status: 'unresolved' }, 'Reopened');
  if ($('#assignee')) $('#assignee').onchange = (change) => updateIssue({ assignee: change.target.value || null }, change.target.value ? `Assigned to ${change.target.selectedOptions[0].textContent}` : 'Unassigned');
  $('#newer-event').onclick = () => { state.eventIndex--; renderDetail(); };
  $('#older-event').onclick = olderEvent;
  if ($('#replay-load')) $('#replay-load').onclick = () => loadReplay(event).catch((error) => toast(error.message));
  $('#detail-view').querySelectorAll('[data-search]').forEach((button) => { button.onclick = () => searchFor(button.dataset.search); });
  loadAgentRuns();
}

async function olderEvent() {
  if (state.eventIndex === state.events.length - 1) {
    try {
      const data = await json(`${issuePath()}/events?limit=20&before=${encodeURIComponent(state.events.at(-1).timestamp)}`);
      state.events.push(...data.events);
      state.moreEvents = data.events.length === 20;
      if (!data.events.length) { toast('No older stored events'); renderDetail(); return; }
    } catch (error) { toast(error.message); return; }
  }
  state.eventIndex++;
  renderDetail();
}

function searchFor(term) {
  state.query = term;
  $('#search').value = term;
  refresh().catch((error) => toast(error.message));
}

const STATUS_CHOICES = {
  resolve: [{ status: 'resolved' }, 'Resolved. Any new event reopens it.'],
  'resolve-next': [{ status: 'resolved', resolveIn: 'next_release' }, 'Resolved in the next release. Events from the current release are counted without reopening it.'],
  ignore: [{ status: 'ignored' }, 'Ignored. New events are counted without reopening it.'],
  'ignore-60': [{ status: 'ignored', ignoreUntil: { minutes: 60 } }, 'Ignored for 1 hour'],
  'ignore-1440': [{ status: 'ignored', ignoreUntil: { minutes: 1440 } }, 'Ignored for 24 hours'],
  'ignore-10080': [{ status: 'ignored', ignoreUntil: { minutes: 10080 } }, 'Ignored for 7 days'],
  'ignore-events': [{ status: 'ignored', ignoreUntil: { events: 100 } }, 'Ignored until 100 more events'],
  'ignore-users': [{ status: 'ignored', ignoreUntil: { users: 10 } }, 'Ignored until 10 more users are affected'],
};
async function chooseStatus(choice) {
  if (choice === 'resolve-release') {
    const values = await ask({ title: 'Resolve in a release', text: 'Events from this release or a newer one reopen the issue. Events from older releases are counted without reopening it.', fields: [{ name: 'release', label: 'Release, for example web@1.5.0' }], submit: 'Resolve' });
    if (!values) return renderDetail();
    return updateIssue({ status: 'resolved', resolveIn: { release: values.release } }, `Resolved in ${values.release}`);
  }
  if (STATUS_CHOICES[choice]) return updateIssue(...STATUS_CHOICES[choice]);
}
async function updateIssue(body, message) {
  try { state.issue = (await send(issuePath(), 'PATCH', body)).issue; toast(message); }
  catch (error) { toast(error.message); }
  renderDetail();
}
async function copyAi() {
  const response = await api(`${issuePath()}/events/${state.events[state.eventIndex].event_id}/ai`);
  await navigator.clipboard.writeText(await response.text()); toast('AI reproduction log copied');
}
async function startAgent() {
  try { await send(`${projectPath()}/issues/${state.issue.id}/agent-runs`, 'POST', {}); toast('Agent job queued'); setTimeout(loadAgentRuns, 1200); }
  catch (error) { toast(error.message); }
}
const PR_STATES = { open: 'PR open', merged: 'PR merged', closed: 'PR closed without merging' };
const externalLink = (url, label) => (/^https:\/\//.test(url ?? '') ? `<a href="${esc(url)}" target="_blank" rel="noreferrer">${esc(label)}</a>` : esc(label));
function agentRunRow(run) {
  const title = run.pr_url ? externalLink(run.pr_url, run.pr_url) : esc(run.branch || (run.analysis ? 'Root-cause analysis' : run.id));
  const details = [time(run.created_at), run.runner === 'github' ? 'GitHub Actions' : 'local', PR_STATES[run.pr_state], run.external_url && externalLink(run.external_url, 'workflow run')].filter(Boolean).join(' · ');
  return `<div class="crumb"><time>${esc(run.status)}</time><div>${title}<small>${details}${run.error ? ` ${esc(run.error)}` : ''}</small>${run.analysis ? `<details open><summary>Root-cause analysis</summary><pre>${esc(run.analysis)}</pre></details>` : ''}${run.output ? `<details><summary>Agent output</summary><pre>${esc(run.output)}</pre></details>` : ''}</div></div>`;
}
async function loadAgentRuns() {
  if (state.view !== 'detail') return;
  const data = await json(`${projectPath()}/agent-runs?issueId=${state.issue.id}`);
  $('#agent-runs').innerHTML = `<h3>Agent runs</h3>${data.runs.length ? data.runs.map(agentRunRow).join('') : '<span class="issue-meta">No runs yet. The agent is off by default. Once it is configured, you can start isolated fix jobs from here.</span>'}`;
}

function showSetup() {
  showView('setup');
  if (!state.project) { $('#setup-view').innerHTML = `<div class="empty">${can('project:write') ? 'Create a project to get a DSN.' : 'No projects yet. Ask an administrator to create one.'}</div>`; return; }
  $('#setup-view').innerHTML = `<div class="setup-grid"><section class="card"><h3>1. Browser setup</h3><pre class="code">npm install @tracespider/sdk\n\nimport { init } from '@tracespider/sdk';\ninit({\n  dsn: '${esc(dsn())}',\n  release: 'web@1.0.0',\n  environment: 'production'\n});</pre></section><section class="card"><h3>2. Node / Express setup</h3><pre class="code">import { init, requestHandler, errorHandler }\n  from '@tracespider/sdk/node';\ninit({ dsn: process.env.TRACESPIDER_DSN });\napp.use(requestHandler());\n// routes\napp.use(errorHandler());</pre></section><section class="card"><h3>Current DSN</h3><p class="dsn">${esc(dsn())}</p><p class="issue-meta">The DSN contains only the public ingest key and cannot read events. Restrict allowed origins in production.</p></section>${sentryDsn() ? `<section class="card"><h3>Sentry SDKs</h3><p class="issue-meta">Apps that already use a Sentry SDK can send errors and sessions here by changing only the DSN.</p><pre class="code">Sentry.init({\n  dsn: '${esc(sentryDsn())}',\n  release: 'web@1.0.0'\n});</pre></section>` : ''}<section class="card"><h3>AI Agent</h3><p class="issue-meta">Run fix jobs on this server with TRACESPIDER_AGENT_COMMAND, TRACESPIDER_TARGET_REPO, and TRACESPIDER_VERIFY_COMMAND, or in your repository's GitHub Actions with the github runner and examples/github-autofix.yml. On any issue you can copy the AI log or start a job, which writes a root-cause analysis and opens a draft PR by default. A merged fix resolves the issue in the next release. Only owners can configure the agent.</p></section>${can('project:write') ? emailAlertsCard() : ''}<section class="card wide" id="alert-rules"></section></div>`;
  if ($('#email-alerts-form')) $('#email-alerts-form').onsubmit = saveEmailAlerts;
  renderAlertRules().catch((error) => toast(error.message));
}

const CHANNEL_LABELS = { slack: 'Slack', teams: 'Microsoft Teams', discord: 'Discord', feishu: 'Feishu / Lark', dingtalk: 'DingTalk', wecom: 'WeCom', webhook: 'Webhook', email: 'Email' };
const SIGNED_CHANNELS = ['webhook', 'feishu', 'dingtalk'];
const URL_EXAMPLES = {
  slack: 'https://hooks.slack.com/services/…', teams: 'Workflows webhook URL from Teams', discord: 'https://discord.com/api/webhooks/…',
  feishu: 'https://open.feishu.cn/open-apis/bot/v2/hook/…', dingtalk: 'https://oapi.dingtalk.com/robot/send?access_token=…',
  wecom: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…', webhook: 'https://example.com/hooks/tracespider',
};
const RULE_TRIGGERS = { new: 'New issue', regression: 'Regression or reopened', spike: 'Sudden spike' };

function emailTargets(channel, teams) {
  const addresses = channel.recipients?.length ? [`${channel.recipients.length} address${channel.recipients.length === 1 ? '' : 'es'}`] : [];
  return [...addresses, ...(channel.teams || []).map((id) => `#${teams.find((team) => team.id === id)?.slug || 'deleted team'}`)].join(', ');
}
function ruleSummary(rule, teams) {
  const when = [...rule.triggers.map((trigger) => RULE_TRIGGERS[trigger]), rule.frequency && `${rule.frequency.events.toLocaleString()} events in ${rule.frequency.minutes} min`].filter(Boolean).join(' or ');
  const scope = [rule.levels?.length && rule.levels.join('/'), rule.environments?.length && rule.environments.join(', ')].filter(Boolean).join(' · ');
  const to = rule.channels.map((channel) => channel.type === 'email' ? `Email to ${emailTargets(channel, teams)}` : `${CHANNEL_LABELS[channel.type]} ${channel.target || ''}`).join(', ');
  return `${when}${scope ? ` · ${scope}` : ''} → ${to} · at most once per ${rule.cooldownMinutes} min per issue`;
}

async function renderAlertRules() {
  const card = $('#alert-rules');
  if (!card || !state.project) return;
  const [{ rules }, { teams }] = await Promise.all([json(`${projectPath()}/alert-rules`), json('/teams').catch(() => ({ teams: [] }))]);
  const editable = can('project:write');
  card.innerHTML = `<h3>Alert rules</h3><p class="issue-meta">Send alerts to chat tools, webhooks, or email when issues appear, come back, spike, or pass an event count. Every instance shares the cooldown, so each alert is sent once.</p>
  ${rules.length ? `<div class="list">${rules.map((rule) => `<div class="list-row"><div><strong>${esc(rule.name)}</strong>${rule.enabled ? '' : '<span class="tag">Paused</span>'}<span class="issue-meta">${esc(ruleSummary(rule, teams))}</span></div>${editable ? `<div class="row-actions"><label class="check"><input type="checkbox" data-rule-toggle="${esc(rule.id)}" ${rule.enabled ? 'checked' : ''}> On</label><button class="secondary" data-rule-test="${esc(rule.id)}">Send test</button><button class="secondary danger" data-rule-delete="${esc(rule.id)}">Delete</button></div>` : ''}</div>`).join('')}</div>` : '<p class="issue-meta">No rules yet.</p>'}
  ${editable ? `<details class="rule-create"${rules.length ? '' : ' open'}><summary>New alert rule</summary><form id="rule-form" class="stack-form rule-form">
    <label>Name<input name="name" required maxlength="100" placeholder="e.g. Production errors to #oncall"></label>
    <fieldset><legend>When</legend>${Object.entries(RULE_TRIGGERS).map(([key, label]) => `<label class="check"><input type="checkbox" name="trigger" value="${key}" ${key === 'new' ? 'checked' : ''}> ${label}</label>`).join('')}
      <div class="inline-fields"><span>or when an issue gets</span><input name="frequencyEvents" type="number" min="1" placeholder="100" aria-label="Number of events"><span>events within</span><input name="frequencyMinutes" type="number" min="1" max="1440" placeholder="10" aria-label="Minutes"><span>minutes</span></div></fieldset>
    <fieldset><legend>Only for (optional)</legend>${['fatal', 'error', 'warning'].map((level) => `<label class="check"><input type="checkbox" name="level" value="${level}"> ${level}</label>`).join('')}<label>Environments, comma-separated<input name="environments" placeholder="production"></label></fieldset>
    <fieldset><legend>Send to</legend><label>Channel<select name="type">${Object.entries(CHANNEL_LABELS).map(([key, label]) => `<option value="${key}">${label}</option>`).join('')}</select></label>
      <label data-field="url">Webhook URL<input name="url" type="url" placeholder="https://hooks.slack.com/services/…"></label>
      <label data-field="secret" hidden>Signing secret (optional)<input name="secret" autocomplete="off"></label>
      <label data-field="recipients" hidden>Recipients, one per line<textarea name="recipients" rows="2" placeholder="oncall@example.com"></textarea></label>
      ${teams.length ? `<div data-field="teams" hidden class="check-group"><span class="issue-meta">And the members of these teams</span>${teams.map((team) => `<label class="check"><input type="checkbox" name="team" value="${esc(team.id)}"> #${esc(team.slug)}</label>`).join('')}</div>` : ''}</fieldset>
    <label>Cooldown in minutes<input name="cooldownMinutes" type="number" min="0" max="10080" value="30"></label>
    <button>Create rule</button><p class="issue-meta">Webhook URLs and secrets are encrypted at rest and never shown again. Alerts include the error title and URL, so send them only to trusted channels.</p></form></details>` : ''}`;
  if (!editable) return;
  const form = $('#rule-form');
  const syncFields = () => {
    const type = form.elements.type.value;
    form.querySelector('[data-field=url]').hidden = type === 'email';
    form.querySelector('[data-field=recipients]').hidden = type !== 'email';
    if (form.querySelector('[data-field=teams]')) form.querySelector('[data-field=teams]').hidden = type !== 'email';
    form.querySelector('[data-field=secret]').hidden = !SIGNED_CHANNELS.includes(type);
    form.elements.url.placeholder = URL_EXAMPLES[type] || '';
  };
  form.elements.type.onchange = syncFields;
  syncFields();
  form.onsubmit = async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const type = data.get('type');
    const events = Number(data.get('frequencyEvents')); const minutes = Number(data.get('frequencyMinutes'));
    const channel = type === 'email'
      ? { type, recipients: String(data.get('recipients')).split(/[\s,;]+/).filter(Boolean), teams: data.getAll('team') }
      : { type, url: String(data.get('url')).trim(), ...(SIGNED_CHANNELS.includes(type) && data.get('secret') ? { secret: String(data.get('secret')) } : {}) };
    const body = {
      name: data.get('name'), triggers: data.getAll('trigger'), levels: data.getAll('level'),
      environments: String(data.get('environments')).split(',').map((item) => item.trim()).filter(Boolean),
      cooldownMinutes: Number(data.get('cooldownMinutes') || 0), channels: [channel],
      ...(events || minutes ? { frequency: { events, minutes } } : {}),
    };
    try { await send(`${projectPath()}/alert-rules`, 'POST', body); toast('Alert rule created'); renderAlertRules(); } catch (error) { toast(error.message); }
  };
  card.querySelectorAll('[data-rule-toggle]').forEach((input) => { input.onchange = async () => {
    try { await send(`${projectPath()}/alert-rules/${input.dataset.ruleToggle}`, 'PATCH', { enabled: input.checked }); toast(input.checked ? 'Rule turned on' : 'Rule paused'); } catch (error) { toast(error.message); }
    renderAlertRules();
  }; });
  card.querySelectorAll('[data-rule-test]').forEach((button) => { button.onclick = async () => {
    button.disabled = true;
    try {
      const { results } = await send(`${projectPath()}/alert-rules/${button.dataset.ruleTest}/test`, 'POST', {});
      const failed = results.filter((result) => !result.ok);
      toast(failed.length ? `Test failed: ${failed.map((result) => `${CHANNEL_LABELS[result.type]}: ${result.error}`).join('; ')}` : `Test alert sent to ${results.length} channel${results.length === 1 ? '' : 's'}`);
    } catch (error) { toast(error.message); }
    button.disabled = false;
  }; });
  card.querySelectorAll('[data-rule-delete]').forEach((button) => { button.onclick = async () => {
    if (!await ask({ title: 'Delete alert rule', text: 'Alerts from this rule stop immediately.', submit: 'Delete' })) return;
    try { await send(`${projectPath()}/alert-rules/${button.dataset.ruleDelete}`, 'DELETE'); toast('Deleted'); } catch (error) { toast(error.message); }
    renderAlertRules();
  }; });
}

const TRIGGER_LABELS = { new: 'New issue', regression: 'Recurs after being resolved', spike: 'Sudden spike' };
function emailAlertsCard() {
  const config = state.project.settings.emailAlerts || { recipients: [] };
  const triggers = config.triggers || Object.keys(TRIGGER_LABELS);
  return `<section class="card"><h3>Email alerts</h3><form id="email-alerts-form" class="stack-form"><label>Recipients (one per line, up to 20; leave empty to turn off)<textarea name="recipients" rows="3" placeholder="oncall@example.com">${esc(config.recipients.join('\n'))}</textarea></label><fieldset><legend>Triggers</legend>${Object.entries(TRIGGER_LABELS).map(([key, label]) => `<label class="check"><input type="checkbox" name="trigger" value="${key}" ${triggers.includes(key) ? 'checked' : ''}> ${label}</label>`).join('')}</fieldset><button>Save</button><p class="issue-meta">Requires SMTP on the server. Each kind of alert is sent at most once per issue during the cooldown period. Emails include the error title and request URL, so send them only to trusted recipients.</p></form></section>`;
}
async function saveEmailAlerts(event) {
  event.preventDefault();
  const form = new FormData(event.target);
  const recipients = String(form.get('recipients')).split(/[\s,;]+/).map((item) => item.trim()).filter(Boolean);
  try {
    const result = await send(projectPath(), 'PATCH', { settings: { emailAlerts: { recipients, triggers: form.getAll('trigger') } } });
    state.project = result.project;
    state.projects = state.projects.map((project) => project.id === result.project.id ? result.project : project);
    toast(recipients.length ? 'Email alerts saved' : 'Email alerts turned off');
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
  $('#account-view').innerHTML = `<div class="setup-grid"><section class="card"><h3>Profile</h3><dl class="kv"><dt>Name</dt><dd>${esc(user.name)}</dd><dt>Email</dt><dd>${esc(user.email)}</dd><dt>Role</dt><dd>${esc(ROLE_LABELS[user.role] || user.role)}</dd><dt>Current sign-in method</dt><dd>${esc(METHOD_LABELS[state.session.sessionMethod] || '—')}</dd></dl></section>
  ${user.hasPassword ? `<section class="card"><h3>Change password</h3><form id="password-form" class="stack-form"><label>Current password<input name="currentPassword" type="password" autocomplete="current-password" required></label><label>New password (at least 8 characters)<input name="newPassword" type="password" autocomplete="new-password" minlength="8" maxlength="128" required></label><button>Change password</button><p class="issue-meta">This signs you out on all other devices.</p></form></section>` : `<section class="card"><h3>Password</h3><p class="issue-meta">This account was created through single sign-on and has no password. To set one, ask an administrator to run <code>tracespider user reset-password</code>.</p></section>`}
  <section class="card" id="twofactor-card"><h3>Two-factor authentication</h3>${twoFactor.enabled
    ? `<p>Enabled · ${time(twoFactor.enabledAt)}</p><p class="issue-meta">Recovery codes remaining: ${twoFactor.recoveryCodesRemaining}</p><div class="row-actions"><button class="secondary" id="regen-codes">Regenerate recovery codes</button>${twoFactor.required ? '<span class="issue-meta">Required on this instance and cannot be turned off</span>' : '<button class="secondary danger" id="disable-2fa">Turn off two-factor authentication</button>'}</div>`
    : '<p class="issue-meta">When enabled, signing in with a password also requires a code from an authenticator app such as Google Authenticator or 1Password.</p><div id="twofactor-setup"><button id="start-2fa">Turn on two-factor authentication</button></div>'}</section>${state.session.passkeys ? '<section class="card" id="passkeys-card"></section>' : ''}</div>`;
  renderPasskeys().catch((error) => toast(error.message));
  if ($('#password-form')) $('#password-form').onsubmit = async (event) => {
    event.preventDefault();
    try { await send('/auth/password', 'POST', formData(event.target)); event.target.reset(); toast('Password changed'); } catch (error) { toast(error.message); }
  };
  if ($('#start-2fa')) $('#start-2fa').onclick = () => renderTwoFactorSetup($('#twofactor-setup'), showAccount);
  if ($('#regen-codes')) $('#regen-codes').onclick = async () => {
    const values = await ask({ title: 'Regenerate recovery codes', text: 'Your old recovery codes stop working immediately.', fields: [{ name: 'code', label: '6-digit code from your authenticator app', autocomplete: 'one-time-code' }] });
    if (!values) return;
    try { const result = await send('/auth/2fa/recovery-codes', 'POST', values); showRecoveryCodes($('#twofactor-card'), result.recoveryCodes, showAccount); } catch (error) { toast(error.message); }
  };
  if ($('#disable-2fa')) $('#disable-2fa').onclick = async () => {
    const fields = [...(user.hasPassword ? [{ name: 'password', label: 'Current password', type: 'password', autocomplete: 'current-password' }] : []), { name: 'code', label: 'Code or recovery code', autocomplete: 'one-time-code' }];
    const values = await ask({ title: 'Turn off two-factor authentication', text: 'Signing in with a password will no longer require a code.', fields });
    if (!values) return;
    try { await send('/auth/2fa/disable', 'POST', values); toast('Two-factor authentication turned off'); showAccount(); } catch (error) { toast(error.message); }
  };
}

const fromB64u = (value) => { const base64 = value.replace(/-/g, '+').replace(/_/g, '/'); return Uint8Array.from(atob(base64 + '='.repeat((4 - base64.length % 4) % 4)), (char) => char.charCodeAt(0)).buffer; };
const toB64u = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function renderPasskeys() {
  const card = $('#passkeys-card');
  if (!card) return;
  const data = await json('/auth/passkeys');
  card.innerHTML = `<h3>Passkeys</h3><p class="issue-meta">Sign in with your fingerprint, face, or device PIN, without a password or code. Passkeys are bound to the TraceSpider domain, so phishing sites cannot use them.</p>${data.passkeys.length ? `<div class="list">${data.passkeys.map((item) => `<div class="list-row"><div><strong>${esc(item.name)}</strong>${item.synced ? '<span class="tag">Synced</span>' : ''}<span class="issue-meta">Added ${time(item.createdAt)} · ${item.lastUsedAt ? `Last used ${time(item.lastUsedAt)}` : 'Never used'}</span></div><button class="secondary danger" data-remove-passkey="${esc(item.id)}">Remove</button></div>`).join('')}</div>` : ''}${window.PublicKeyCredential ? '<div class="row-actions"><button class="secondary" id="add-passkey">Add passkey</button></div>' : '<p class="issue-meta">This browser does not support passkeys.</p>'}`;
  if ($('#add-passkey')) $('#add-passkey').onclick = addPasskey;
  card.querySelectorAll('[data-remove-passkey]').forEach((button) => { button.onclick = async () => {
    if (!await ask({ title: 'Remove passkey', text: 'The passkey on that device will no longer be able to sign in to TraceSpider.', submit: 'Remove' })) return;
    try { await send(`/auth/passkeys/${encodeURIComponent(button.dataset.removePasskey)}`, 'DELETE'); toast('Removed'); renderPasskeys(); } catch (error) { toast(error.message); }
  }; });
}

async function addPasskey() {
  try {
    const options = await send('/auth/passkeys/options', 'POST', {});
    const credential = await navigator.credentials.create({ publicKey: { ...options, challenge: fromB64u(options.challenge), user: { ...options.user, id: fromB64u(options.user.id) }, excludeCredentials: (options.excludeCredentials || []).map((item) => ({ ...item, id: fromB64u(item.id) })) } });
    const values = await ask({ title: 'Name this passkey', text: 'A name helps you recognize it later, for example "Work MacBook" or "iPhone".', fields: [{ name: 'name', label: 'Name' }] });
    await send('/auth/passkeys', 'POST', { name: values?.name || '', response: {
      id: credential.id, rawId: toB64u(credential.rawId), type: credential.type, clientExtensionResults: credential.getClientExtensionResults(), authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
      response: { clientDataJSON: toB64u(credential.response.clientDataJSON), attestationObject: toB64u(credential.response.attestationObject), transports: credential.response.getTransports?.() || [] },
    } });
    toast('Passkey added'); renderPasskeys();
  } catch (error) {
    if (error.code === 'reauth_required') toast('For security, sign out and sign in again before adding a passkey.');
    else toast(error.name === 'NotAllowedError' ? 'Cancelled' : error.message);
  }
}

async function renderTwoFactorSetup(container, onDone) {
  let setup;
  try { setup = await send('/auth/2fa/setup', 'POST', {}); } catch (error) { container.innerHTML = `<p class="error-text">${esc(error.message)}</p>`; return; }
  container.innerHTML = `<ol class="steps"><li>Scan the QR code with your authenticator app.</li><li>If you cannot scan it, enter this key manually: <code class="secret">${esc(setup.secret.match(/.{1,4}/g).join(' '))}</code></li><li>Enter the 6-digit code shown in the app to finish.</li></ol><div class="qr">${setup.qrSvg}</div><form class="stack-form" id="enable-2fa-form"><label>6-digit code<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="\\d{6}" maxlength="6" required></label><button>Turn on</button></form>`;
  container.querySelector('#enable-2fa-form').onsubmit = async (event) => {
    event.preventDefault();
    try { const result = await send('/auth/2fa/enable', 'POST', formData(event.target)); showRecoveryCodes(container, result.recoveryCodes, onDone); }
    catch (error) { toast(error.message); }
  };
}

function showRecoveryCodes(container, codes, onDone) {
  container.innerHTML = `<h3>Save your recovery codes</h3><p class="issue-meta">Each recovery code works once. If you lose your phone, sign in with one instead of a code. These codes are shown only once, so save them in a password manager or print them.</p><pre class="code recovery">${codes.map(esc).join('\n')}</pre><div class="row-actions"><button class="secondary" id="copy-codes">Copy</button><button class="secondary" id="download-codes">Download</button><button id="codes-done">I have saved them</button></div>`;
  const text = `TraceSpider recovery codes (${state.session?.user?.email || ''})\n\n${codes.join('\n')}\n`;
  container.querySelector('#copy-codes').onclick = async () => { await navigator.clipboard.writeText(text); toast('Copied'); };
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
  $('#tokens-view').innerHTML = `<div class="setup-grid"><section class="card"><h3>Create API token</h3><p class="issue-meta">For source map uploads from CI, MCP clients, and scripts. A token cannot have more permissions than your role, and it is shown only once after creation.</p>
  <form id="token-form" class="stack-form"><label>Name<input name="name" placeholder="e.g. github-actions-sourcemaps" required maxlength="100"></label>
  <fieldset><legend>Permissions</legend>${data.scopes.map((scope) => `<label class="check"><input type="checkbox" name="scope" value="${esc(scope)}"> ${esc(SCOPE_LABELS[scope] || scope)} <code>${esc(scope)}</code></label>`).join('')}</fieldset>
  <fieldset><legend>Projects (leave all unchecked for every project)</legend>${state.projects.map((project) => `<label class="check"><input type="checkbox" name="project" value="${esc(project.id)}"> ${esc(project.name)}</label>`).join('') || '<span class="issue-meta">No projects yet</span>'}</fieldset>
  <label>Expires<select name="expires"><option value="30">30 days</option><option value="90" selected>90 days</option><option value="365">1 year</option><option value="">Never (not recommended)</option></select></label><button>Create token</button></form><div id="token-created"></div></section>
  <section class="card"><h3>My tokens</h3>${data.tokens.length ? `<div class="list">${data.tokens.map((token) => `<div class="list-row"><div><strong>${esc(token.name)}</strong> <code>${esc(token.prefix)}…</code><span class="issue-meta">${token.scopes.map(esc).join(', ')}${token.projectIds ? ` · ${token.projectIds.length} projects` : ' · All projects'}</span><span class="issue-meta">${token.expiresAt ? `Expires ${time(token.expiresAt)}` : 'Never expires'} · ${token.lastUsedAt ? `Last used ${time(token.lastUsedAt)}` : 'Never used'}</span></div><button class="secondary danger" data-revoke="${esc(token.id)}">Revoke</button></div>`).join('')}</div>` : '<p class="issue-meta">No tokens yet.</p>'}</section></div>`;
  $('#token-form').onsubmit = async (event) => {
    event.preventDefault();
    const form = new FormData(event.target);
    const body = { name: form.get('name'), scopes: form.getAll('scope'), projectIds: form.getAll('project'), expiresInDays: form.get('expires') ? Number(form.get('expires')) : null };
    try {
      const result = await send('/tokens', 'POST', body);
      await showTokens();
      $('#token-created').innerHTML = `<div class="notice"><strong>Copy this token now. You will not be able to see it again:</strong><pre class="code">${esc(result.token)}</pre><button class="secondary" id="copy-token">Copy</button></div>`;
      $('#copy-token').onclick = async () => { await navigator.clipboard.writeText(result.token); toast('Copied'); };
    } catch (error) { toast(error.message); }
  };
  $('#tokens-view').querySelectorAll('[data-revoke]').forEach((button) => { button.onclick = async () => {
    if (!await ask({ title: 'Revoke token', text: 'CI jobs and clients that use this token lose access immediately.', submit: 'Revoke' })) return;
    try { await send(`/tokens/${button.dataset.revoke}`, 'DELETE'); toast('Revoked'); showTokens(); } catch (error) { toast(error.message); }
  }; });
}

// ---- Members ----

async function showMembers() {
  showView('members');
  const me = state.session.user;
  const isOwner = me.role === 'owner';
  const [users, invites, settings, teamData, scim] = await Promise.all([json('/users'), json('/invites'), isOwner ? json('/instance/settings') : Promise.resolve(null), json('/teams'), isOwner ? json('/instance/scim') : Promise.resolve(null)]);
  const { teams, projectAccess } = teamData;
  const teamSlugs = (ids) => ids.map((id) => `#${teams.find((team) => team.id === id)?.slug || 'deleted team'}`).join(', ');
  const userTeams = (user) => teams.filter((team) => team.members.some((member) => member.id === user.id));
  const roleOptions = (selected) => Object.entries(ROLE_LABELS).filter(([role]) => isOwner || role !== 'owner').map(([role, label]) => `<option value="${role}" ${role === selected ? 'selected' : ''}>${label}</option>`).join('');
  const editable = (user) => user.id !== me.id && (isOwner || user.role !== 'owner');
  $('#members-view').innerHTML = `<div class="setup-grid">
  <section class="card"><h3>Invite member</h3><form id="invite-create" class="stack-form"><label>Email<input name="email" type="email" required></label><label>Role<select name="role">${roleOptions('member')}</select></label>${teams.length ? `<fieldset><legend>Teams (optional)</legend>${teams.map((team) => `<label class="check"><input type="checkbox" name="team" value="${esc(team.id)}"> ${esc(team.name)} <code>#${esc(team.slug)}</code></label>`).join('')}</fieldset>` : ''}${state.session.passwordReset ? '<label class="check"><input type="checkbox" name="sendEmail" checked> Send invitation email</label>' : ''}<button>Invite</button></form><p class="issue-meta">Invitation links are valid for 7 days and can be used once.${state.session.passwordReset ? '' : ' Email is not configured on the server, so send the link through a trusted channel.'}</p><div id="invite-created"></div></section>
  ${settings ? `<section class="card"><h3>Security policy</h3><label class="check"><input type="checkbox" id="require-2fa" ${settings.require2fa ? 'checked' : ''}> Require two-factor authentication for all members</label><p class="issue-meta">When enabled, members who sign in with a password must set up two-factor authentication before continuing. Turn it on for your own account first.</p><label class="field">Project access<select id="project-access"><option value="open" ${settings.projectAccess === 'open' ? 'selected' : ''}>Everyone sees every project</option><option value="teams" ${settings.projectAccess === 'teams' ? 'selected' : ''}>Members and viewers see only their teams' projects</option></select></label><p class="issue-meta">Owners and admins always see every project. With access limited to teams, projects without a team are visible only to them, and API tokens shrink to what their owner can see.</p><h3 class="subhead">Email</h3><p class="issue-meta">${settings.email.configured ? (settings.email.links ? 'SMTP is configured. Email alerts, password reset, and invitation emails are available.' : 'SMTP is configured, but TRACESPIDER_PUBLIC_URL is not set, so password reset and invitation emails are unavailable.') : 'SMTP is not configured. Set TRACESPIDER_SMTP_HOST and TRACESPIDER_SMTP_FROM to send email alerts, password reset emails, and invitations.'}</p>${settings.email.configured ? '<button class="secondary" id="email-test">Send me a test email</button>' : ''}${scim ? scimSection(scim) : ''}</section>` : ''}
  <section class="card wide" id="teams-card"><h3>Teams</h3><p class="issue-meta">${projectAccess === 'teams' ? 'Members and viewers see only the projects of their teams.' : `Everyone sees every project. Teams can still be assigned issues and receive email alerts.${isOwner ? ' Limit project access to teams under Security policy.' : ''}`}</p>
  <form id="team-create" class="inline-form"><input name="name" required maxlength="100" placeholder="New team, e.g. Checkout" aria-label="Team name"><button>Create team</button></form>
  ${teams.length ? `<div class="list">${teams.map((team) => teamRow(team, users.users)).join('')}</div>` : '<p class="issue-meta">No teams yet.</p>'}</section>
  <section class="card wide"><h3>Members</h3><div class="list">${users.users.map((user) => `<div class="list-row"><div><strong>${esc(user.name)}</strong> ${user.id === me.id ? '<span class="tag">You</span>' : ''}${user.disabled ? '<span class="tag">Disabled</span>' : ''}${user.provisioned ? '<span class="tag" title="Managed by your identity provider through SCIM">SCIM</span>' : ''}<span class="issue-meta">${esc(user.email)} · ${user.twoFactorEnabled ? 'Two-factor on' : 'Two-factor off'}${userTeams(user).length ? ` · ${esc(userTeams(user).map((team) => `#${team.slug}`).join(', '))}` : ''}</span></div>${editable(user) ? `<div class="row-actions"><select data-role="${esc(user.id)}">${roleOptions(user.role)}</select>${user.twoFactorEnabled ? `<button class="secondary" data-reset2fa="${esc(user.id)}">Reset two-factor</button>` : ''}<button class="secondary ${user.disabled ? '' : 'danger'}" data-disable="${esc(user.id)}" data-disabled="${user.disabled}">${user.disabled ? 'Enable' : 'Disable'}</button></div>` : `<span class="issue-meta">${esc(ROLE_LABELS[user.role])}</span>`}</div>`).join('')}</div></section>
  <section class="card wide"><h3>Pending invitations</h3>${invites.invites.length ? `<div class="list">${invites.invites.map((invite) => `<div class="list-row"><div><strong>${esc(invite.email)}</strong><span class="issue-meta">${esc(ROLE_LABELS[invite.role])}${invite.teamIds?.length ? ` · ${esc(teamSlugs(invite.teamIds))}` : ''} · Expires ${time(invite.expiresAt)}</span></div><button class="secondary danger" data-revoke-invite="${esc(invite.id)}">Revoke</button></div>`).join('')}</div>` : '<p class="issue-meta">No pending invitations.</p>'}</section></div>`;

  $('#invite-create').onsubmit = async (event) => {
    event.preventDefault();
    try {
      const data = formData(event.target);
      const result = await send('/invites', 'POST', { email: data.email, role: data.role, teamIds: new FormData(event.target).getAll('team'), sendEmail: data.sendEmail === 'on' });
      await showMembers();
      const status = result.emailed ? `Invitation email sent to ${esc(result.invite.email)}. You can also copy the link:` : result.emailError ? `<span class="error-text">Could not send the invitation email: ${esc(result.emailError)}</span>. Copy the link and send it yourself:` : 'Invitation link (shown only once):';
      $('#invite-created').innerHTML = `<div class="notice"><strong>${status}</strong><pre class="code">${esc(result.url)}</pre><button class="secondary" id="copy-invite">Copy</button></div>`;
      $('#copy-invite').onclick = async () => { await navigator.clipboard.writeText(result.url); toast('Copied'); };
    } catch (error) { toast(error.message); }
  };
  const update = async (id, body, message) => { try { await send(`/users/${id}`, 'PATCH', body); toast(message); } catch (error) { toast(error.message); } showMembers(); };
  $('#members-view').querySelectorAll('[data-role]').forEach((select) => { select.onchange = () => update(select.dataset.role, { role: select.value }, 'Role updated'); });
  $('#members-view').querySelectorAll('[data-disable]').forEach((button) => { button.onclick = async () => {
    const disable = button.dataset.disabled !== 'true';
    if (disable && !await ask({ title: 'Disable member', text: 'The member is signed out immediately and their API tokens stop working.', submit: 'Disable' })) return;
    update(button.dataset.disable, { disabled: disable }, disable ? 'Disabled' : 'Enabled');
  }; });
  $('#members-view').querySelectorAll('[data-reset2fa]').forEach((button) => { button.onclick = async () => {
    if (!await ask({ title: 'Reset two-factor authentication', text: 'Use this when a member has lost both their phone and their recovery codes. Confirm their identity through another channel first.', submit: 'Reset' })) return;
    update(button.dataset.reset2fa, { resetTwoFactor: true }, 'Reset. The member must sign in again.');
  }; });
  $('#members-view').querySelectorAll('[data-revoke-invite]').forEach((button) => { button.onclick = async () => {
    try { await send(`/invites/${button.dataset.revokeInvite}`, 'DELETE'); toast('Revoked'); } catch (error) { toast(error.message); }
    showMembers();
  }; });
  if ($('#email-test')) $('#email-test').onclick = async () => {
    try { const result = await send('/instance/email/test', 'POST', {}); toast(`Test email sent to ${result.to}`); } catch (error) { toast(error.message); }
  };
  if ($('#project-access')) $('#project-access').onchange = async (event) => {
    try { await send('/instance/settings', 'PATCH', { projectAccess: event.target.value }); toast(event.target.value === 'teams' ? 'Members and viewers now see only their teams\' projects' : 'Everyone now sees every project'); }
    catch (error) { toast(error.message); }
    showMembers();
  };
  bindTeams();
  if ($('#scim-token')) $('#scim-token').onclick = async () => {
    if (scim.enabled && !await ask({ title: 'Replace SCIM token', text: 'The current token stops working now. Provisioning pauses until you paste the new token into your identity provider.', submit: 'Replace' })) return;
    try {
      const result = await send('/instance/scim/token', 'POST', {});
      await showMembers();
      $('#scim-created').innerHTML = `<div class="notice"><strong>Paste this token into your identity provider now. You will not be able to see it again:</strong><pre class="code">${esc(result.token)}</pre><button class="secondary" id="copy-scim">Copy</button></div>`;
      $('#copy-scim').onclick = async () => { await navigator.clipboard.writeText(result.token); toast('Copied'); };
    } catch (error) { toast(error.message); }
  };
  if ($('#scim-revoke')) $('#scim-revoke').onclick = async () => {
    if (!await ask({ title: 'Turn off SCIM provisioning', text: 'Your identity provider can no longer create or change accounts and teams. Existing accounts and teams stay as they are.', submit: 'Turn off' })) return;
    try { await send('/instance/scim/token', 'DELETE'); toast('SCIM provisioning is off'); } catch (error) { toast(error.message); }
    showMembers();
  };
  if ($('#require-2fa')) $('#require-2fa').onchange = async (event) => {
    try { await send('/instance/settings', 'PATCH', { require2fa: event.target.checked }); toast(event.target.checked ? 'Two-factor authentication is now required for all members' : 'Two-factor authentication is no longer required'); }
    catch (error) { event.target.checked = !event.target.checked; toast(error.message); }
  };
}

function scimSection(scim) {
  const status = scim.enabled
    ? `On since ${esc(time(scim.createdAt))}. Your identity provider creates, updates, and deactivates accounts, and manages teams as groups.`
    : 'Let an identity provider such as Okta or Microsoft Entra ID create, update, and deactivate accounts, and manage teams as groups.';
  return `<h3 class="subhead">SCIM provisioning</h3><p class="issue-meta">${status}</p><p class="issue-meta">Base URL</p><pre class="code">${esc(scim.baseUrl)}</pre>
    <div class="row-actions"><button class="secondary" id="scim-token">${scim.enabled ? 'Replace token' : 'Create token'}</button>${scim.enabled ? '<button class="secondary danger" id="scim-revoke">Turn off</button>' : ''}</div><div id="scim-created"></div>`;
}

function teamRow(team, users) {
  const outside = users.filter((user) => !user.disabled && !team.members.some((member) => member.id === user.id));
  const projects = state.projects.filter((project) => team.projectIds.includes(project.id));
  const others = state.projects.filter((project) => !team.projectIds.includes(project.id));
  const chip = (label, attribute, id) => `<span class="chip">${esc(label)}<button type="button" class="chip-remove" ${attribute}="${esc(id)}" data-team="${esc(team.id)}" aria-label="Remove ${esc(label)}">×</button></span>`;
  return `<div class="team-row"><div class="team-head"><div><strong>${esc(team.name)}</strong> <code>#${esc(team.slug)}</code></div><button class="secondary danger" data-team-delete="${esc(team.id)}">Delete</button></div>
    <div class="chips"><span class="chip-label">Members</span>${team.members.map((member) => chip(member.disabled ? `${member.name} (disabled)` : member.name, 'data-member-remove', member.id)).join('') || '<span class="issue-meta">None</span>'}${outside.length ? `<select data-member-add="${esc(team.id)}" aria-label="Add a member to ${esc(team.name)}"><option value="">Add member…</option>${outside.map((user) => `<option value="${esc(user.id)}">${esc(user.name)}</option>`).join('')}</select>` : ''}</div>
    <div class="chips"><span class="chip-label">Projects</span>${projects.map((project) => chip(project.name, 'data-project-remove', project.id)).join('') || '<span class="issue-meta">None</span>'}${others.length ? `<select data-project-add="${esc(team.id)}" aria-label="Give ${esc(team.name)} access to a project"><option value="">Add project…</option>${others.map((project) => `<option value="${esc(project.id)}">${esc(project.name)}</option>`).join('')}</select>` : ''}</div></div>`;
}

function bindTeams() {
  const view = $('#members-view');
  const call = async (path, method, message) => { try { await send(path, method); toast(message); } catch (error) { toast(error.message); } state.assignees = null; showMembers(); };
  $('#team-create').onsubmit = async (event) => {
    event.preventDefault();
    try { await send('/teams', 'POST', { name: formData(event.target).name }); toast('Team created'); } catch (error) { toast(error.message); }
    showMembers();
  };
  view.querySelectorAll('[data-member-add]').forEach((select) => { select.onchange = () => select.value && call(`/teams/${select.dataset.memberAdd}/members/${select.value}`, 'PUT', 'Member added'); });
  view.querySelectorAll('[data-project-add]').forEach((select) => { select.onchange = () => select.value && call(`/teams/${select.dataset.projectAdd}/projects/${select.value}`, 'PUT', 'Project added'); });
  view.querySelectorAll('[data-member-remove]').forEach((button) => { button.onclick = () => call(`/teams/${button.dataset.team}/members/${button.dataset.memberRemove}`, 'DELETE', 'Member removed'); });
  view.querySelectorAll('[data-project-remove]').forEach((button) => { button.onclick = () => call(`/teams/${button.dataset.team}/projects/${button.dataset.projectRemove}`, 'DELETE', 'Project removed'); });
  view.querySelectorAll('[data-team-delete]').forEach((button) => { button.onclick = async () => {
    if (!await ask({ title: 'Delete team', text: 'Members lose the project access this team gave them, and issues assigned to it become unassigned.', submit: 'Delete' })) return;
    call(`/teams/${button.dataset.teamDelete}`, 'DELETE', 'Team deleted');
  }; });
}

// ---- Audit log ----

async function showAudit(append = false) {
  showView('audit');
  if (!append) state.auditBefore = null;
  const data = await json(`/audit-logs?limit=100${state.auditBefore ? `&before=${encodeURIComponent(state.auditBefore)}` : ''}`);
  const rows = data.entries.map((entry) => `<div class="audit-row"><time>${time(entry.created_at)}</time><span>${esc(entry.actor)}</span><code>${esc(entry.action)}</code><span class="issue-meta">${esc(entry.target || '')}${entry.metadata ? ` ${esc(JSON.stringify(entry.metadata))}` : ''}</span><span class="issue-meta">${esc(entry.ip || '')}</span></div>`).join('');
  if (!append) $('#audit-view').innerHTML = `<section class="card"><h3>Recent security events</h3><div id="audit-rows"></div><button class="secondary" id="audit-more" hidden>Load more</button></section>`;
  $('#audit-rows').insertAdjacentHTML('beforeend', rows || (append ? '' : '<p class="issue-meta">No entries yet.</p>'));
  state.auditBefore = data.entries.at(-1)?.created_at || state.auditBefore;
  $('#audit-more').hidden = data.entries.length < 100;
  $('#audit-more').onclick = () => showAudit(true);
}

// ---- Shared UI ----

function ask({ title, text = '', fields = [], submit = 'OK' }) {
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
$('#sort').onchange = (event) => { state.sort = event.target.value; refresh(); };
let searchTimer; $('#search').oninput = (event) => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { state.query = event.target.value; refresh(); }, 250); };
$('#new-project').onclick = () => $('#project-dialog').showModal();
$('#close-dialog').onclick = $('#cancel-project').onclick = () => $('#project-dialog').close();
$('#project-form').onsubmit = async (event) => { event.preventDefault(); const data = new FormData(event.target); const origins = data.get('origins').split(',').map((item) => item.trim()).filter(Boolean); try { const result = await send('/projects', 'POST', { name: data.get('name'), settings: { allowedOrigins: origins } }); state.projects.unshift(result.project); state.project = result.project; renderProjects(); $('#project-dialog').close(); event.target.reset(); showSetup(); toast('Project created'); } catch (error) { toast(error.message); } };

boot();
