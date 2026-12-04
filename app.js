(function () {
'use strict';

// ───────── helpers ─────────
var LS = { url: 'fb_url', pass: 'fb_pass', cache: 'fb_cache' };
function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
function lsDel(k) { try { localStorage.removeItem(k); } catch (e) {} }
function $(s, r) { return (r || document).querySelector(s); }
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
function money(n, d) {
  d = d || 0;
  var v = Math.abs(n);
  return (n < 0 ? '-' : '') + '$' + v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}
var MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
function ymLabel(ym) { var p = ym.split('-'); return MON[+p[1] - 1] + ' ' + p[0]; }
function toast(msg) {
  var t = $('#toast'); if (!t) return;
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(function () { t.classList.remove('show'); }, 3500);
}
function applyDyn(root) {
  (root || document).querySelectorAll('[data-w]').forEach(function (e) { e.style.width = e.getAttribute('data-w') + '%'; });
  (root || document).querySelectorAll('[data-c]').forEach(function (e) { e.style.background = e.getAttribute('data-c'); });
}
function validUrl(u) {
  try {
    var x = new URL(u);
    return x.protocol === 'https:' && x.hostname === 'script.google.com' && /\/macros\/.*\/exec$/.test(x.pathname);
  } catch (e) { return false; }
}

// ───────── state ─────────
var S = {
  tx: [], cats: [], settings: {},
  tab: 'overview', period: 'monthly',
  q: '', month: 'all', cat: 'all', rev: 'all', shown: 50,
  cmp: null, cal: null, pnlYear: null, busy: false, offline: false, syncedAt: null, error: ''
};
var ERR = {
  not_configured: "The passcode isn't set on the server yet. In Apps Script, add a Script property APP_PASSCODE (10+ characters).",
  unauthorized: 'Wrong passcode.',
  locked: 'Too many wrong attempts. Try again in 15 minutes.',
  busy: 'The sheet is busy. Try again in a moment.',
  stale_row: 'The sheet changed since the last sync. Refreshing…',
  too_large: 'That file is too large.',
  bad_request: 'The server did not understand that request.',
  bad_response: "The URL didn't return data. Check the deployment is set to Who has access: Anyone.",
  server_error: 'Server error. Check the Apps Script execution log.',
  exists: 'That category already exists.',
  network: "Can't reach the server."
};

// ───────── API ─────────
// Each business/budget is a "profile": its own Web app URL + passcode (so its own
// Google Sheet), its own cached data and its own forecast settings.
function loadProfiles() {
  var p = null; try { p = JSON.parse(lsGet('fb_profiles') || 'null'); } catch (e) {}
  return Array.isArray(p) ? p : [];
}
function saveProfiles(p) { lsSet('fb_profiles', JSON.stringify(p)); }
function migrateLegacy() {            // phones set up before profiles existed
  if (loadProfiles().length) return;
  var u = lsGet('fb_url'); if (!u) return;
  var id = 'p' + Date.now().toString(36);
  saveProfiles([{ id: id, name: 'Family Budget', url: u, pass: lsGet('fb_pass') || '' }]);
  lsSet('fb_active', id);
  var c = lsGet('fb_cache'); if (c) lsSet('fb_cache_' + id, c);
  ['fb_meals', 'fb_hidden'].forEach(function (k) { var v = lsGet(k); if (v !== null) lsSet(k + '_' + id, v); });
  ['fb_url', 'fb_pass', 'fb_cache', 'fb_meals', 'fb_hidden'].forEach(lsDel);
}
function activeProfile() {
  var ps = loadProfiles(), id = lsGet('fb_active');
  return ps.filter(function (p) { return p.id === id; })[0] || ps[0] || null;
}
function activeId() { var p = activeProfile(); return p ? p.id : 'none'; }
function pkey(k) { return k + '_' + activeId(); }
function updateProfile(id, patch) {
  var ps = loadProfiles();
  ps.forEach(function (p) { if (p.id === id) Object.keys(patch).forEach(function (k) { p[k] = patch[k]; }); });
  saveProfiles(ps);
}
function cfg() {
  var p = activeProfile();
  return p && p.url && p.pass ? { url: p.url, pass: p.pass } : null;
}
function resetState() {
  S.tx = []; S.cats = []; S.settings = {}; S.q = ''; S.month = 'all'; S.cat = 'all'; S.rev = 'all'; S.shown = 50;
  S.cmp = null; S.cal = null; S.tab = 'overview'; S.error = ''; S.offline = false; S.apiOld = false; S.stale = false; S.syncedAt = null;
}
function loadCache(id) {
  var c = null; try { c = JSON.parse(lsGet('fb_cache_' + id) || 'null'); } catch (x) {}
  if (!c) return false;
  S.tx = c.tx; S.cats = c.cats; S.settings = c.settings; S.syncedAt = c.at; return true;
}
// Saves are sent one at a time, in the order you made them. While any save is
// unfinished we don't replace the screen with a fresh copy of the sheet (that
// copy could be older than your latest edit and would undo it).
var W = { pending: 0, seq: 0, chain: Promise.resolve() };
function api(action, payload, override) {
  if (override || action === 'getDashboardData' || action === 'ping') return rawApi(action, payload, override);
  W.pending++; W.seq++;
  var run = function () { return rawApi(action, payload); };
  var p = W.chain.then(run, run);
  W.chain = p.catch(function () {});
  return p.then(function (r) { W.pending--; return r; }, function (e) { W.pending--; throw e; });
}
function rawApi(action, payload, override) {
  var c = override || cfg();
  if (!c) return Promise.reject({ code: 'unauthorized', message: ERR.unauthorized });
  var ctl = new AbortController();
  var timer = setTimeout(function () { ctl.abort(); }, 45000);
  return fetch(c.url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },   // no CORS preflight
    body: JSON.stringify({ passcode: c.pass, action: action, payload: payload || {} }),
    redirect: 'follow',
    signal: ctl.signal
  }).then(function (r) { return r.text(); }, function () {
    throw { code: 'network', message: ERR.network };
  }).then(function (txt) {
    clearTimeout(timer);
    var j;
    try { j = JSON.parse(txt); } catch (e) { throw { code: 'bad_response', message: ERR.bad_response }; }
    if (!j || j.ok !== true) {
      var code = (j && j.error) || 'server_error';
      throw { code: code, message: (j && j.message) || ERR[code] || ERR.server_error };
    }
    return j.data;
  }, function (e) { clearTimeout(timer); throw e; });
}

function loadData(silent) {
  if (W.pending > 0) return Promise.resolve();      // the last save to finish triggers a reload
  var seq = W.seq, pid = activeId();
  S.busy = true; S.error = '';
  if (!silent) renderBanner();
  return api('getDashboardData').then(function (d) {
    if (pid !== activeId()) return;                  // you switched profiles while this loaded
    if (W.pending > 0 || W.seq !== seq) { S.busy = false; S.stale = true; return; }   // you edited while this was loading
    S.stale = false; S.apiOld = !(d.version >= 3);
    S.tx = d.transactions || []; S.cats = d.categories || []; S.settings = d.settings || {};
    S.offline = false; S.syncedAt = Date.now();
    lsSet('fb_cache_' + pid, JSON.stringify({ at: S.syncedAt, tx: S.tx, cats: S.cats, settings: S.settings }));
  }).catch(function (e) {
    if (pid !== activeId()) return;
    if (e.code === 'network') {
      if (loadCache(pid)) { S.offline = true; return; }
    }
    S.error = e.message || ERR.server_error;
    if (e.code === 'unauthorized' || e.code === 'not_configured') { updateProfile(pid, { pass: '' }); }
  }).then(function () { S.busy = false; if (S.stale) renderBanner(); else render(); });
}

// ───────── derived data ─────────
function catMap() {
  var m = {}; S.cats.forEach(function (c) { m[c.name] = c; }); return m;
}
function isIncluded(name, m) { return m[name] ? m[name].include : true; }  // unknown categories count, so nothing is hidden
function colorOf(name, m) { return m[name] ? m[name].color : '#888780'; }
function months() {
  var s = {}; S.tx.forEach(function (t) { if (t.ym) s[t.ym] = 1; });
  return Object.keys(s).sort();
}
// spend[ym][cat] = net spending (positive number) for included categories
function spendTable() {
  var m = catMap(), out = {};
  S.tx.forEach(function (t) {
    if (!t.ym || !isIncluded(t.category, m)) return;
    var c = t.category || 'Uncategorized';
    out[t.ym] = out[t.ym] || {};
    out[t.ym][c] = (out[t.ym][c] || 0) - t.amount;
  });
  return out;
}
function monthlyAvgByCat(excludeYm) {
  var tbl = spendTable(), ms = months().filter(function (x) { return x !== excludeYm; });
  var tot = {};
  ms.forEach(function (ym) { var r = tbl[ym] || {}; Object.keys(r).forEach(function (c) { tot[c] = (tot[c] || 0) + r[c]; }); });
  Object.keys(tot).forEach(function (c) { tot[c] = tot[c] / (ms.length || 1); });
  return { avg: tot, n: ms.length };
}
function incomeMonthly() {
  return (parseFloat(S.settings.Income1Amount) || 0) + (parseFloat(S.settings.Income2Amount) || 0);
}

// ───────── rendering ─────────
var TABS = [['overview', 'Overview'], ['forecast', 'Forecast'], ['transactions', 'Transactions'], ['compare', 'Compare'], ['categories', 'Categories'], ['plan', 'Plan'], ['pnl', 'P&L']];

function render() {
  var app = $('#app');
  if (S.adding || !cfg()) { app.innerHTML = loginHTML(); return; }
  app.innerHTML =
    '<header class="top"><button class="title" data-act="settings" aria-label="Switch or manage budgets">' + esc((activeProfile() || {}).name || 'Budget') + ' <span class="muted">▾</span></button><div>' +
    '<button class="icon-btn" data-act="sync" aria-label="Sync">↻</button>' +
    '<button class="icon-btn" data-act="settings" aria-label="Settings">⚙</button></div></header>' +
    '<div id="banner"></div><main id="view"></main>' +
    '<nav class="tabs">' + TABS.map(function (t) {
      return '<button data-act="tab" data-v="' + t[0] + '"' + (S.tab === t[0] ? ' class="on"' : '') + '>' + t[1] + '</button>';
    }).join('') + '</nav>';
  renderBanner();
  renderView();
}

function renderBanner() {
  var b = $('#banner'); if (!b) return;
  var h = '';
  if (S.error) h = '<div class="banner err">' + esc(S.error) + '</div>';
  else if (S.apiOld && !S.offline) h = '<div class="banner err">Your Google Apps Script is out of date, so reviewed marks, your meals goal and hidden bills won’t be saved. Paste the newest Code.gs and deploy a <b>New version</b> (Deploy → Manage deployments).</div>';
  else if (S.busy) h = '<div class="banner">Syncing…</div>';
  else if (S.offline) h = '<div class="banner">Offline — showing data saved ' + esc(new Date(S.syncedAt).toLocaleString()) + '. Editing is disabled.</div>';
  b.innerHTML = h;
}

function loginHTML() {
  var ap = activeProfile(), adding = S.adding || !ap;
  var d = S.draft || (adding ? { name: '', url: '' } : { name: ap.name, url: ap.url });
  var canCancel = S.adding && loadProfiles().length;
  return '<div class="login"><h1>' + (adding ? (loadProfiles().length ? 'Add a budget' : 'Family Budget') : 'Sign in to ' + esc(ap.name)) + '</h1>' +
    '<p class="muted">' + (adding ? 'Each budget or business has its own Google Sheet and passcode.' : 'Enter your passcode to continue.') + '</p>' +
    (S.error ? '<div class="err-text">' + esc(S.error) + '</div>' : '') +
    '<label for="f-name">Name</label>' +
    '<input id="f-name" type="text" maxlength="40" autocomplete="off" placeholder="e.g. My business" value="' + esc(d.name) + '">' +
    '<label for="f-url">Web app URL (ends in /exec)</label>' +
    '<input id="f-url" type="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://script.google.com/macros/s/…/exec" value="' + esc(d.url) + '">' +
    '<label for="f-pass">Passcode</label>' +
    '<input id="f-pass" type="password" autocomplete="current-password">' +
    '<button class="btn" data-act="connect">Connect</button>' +
    (canCancel ? '<button class="btn alt" data-act="canceladd">Cancel</button>' : '') + '</div>';
}

function renderView() {
  var v = $('#view'); if (!v) return;
  var fn = { overview: viewOverview, forecast: viewForecast, transactions: viewTransactions, compare: viewCompare, categories: viewCategories, plan: viewPlan, pnl: viewPnl }[S.tab];
  v.innerHTML = S.busy && !S.tx.length ? '' : fn();
  applyDyn(v);
  if (S.tab === 'transactions') renderTxList();
}

function noData() {
  return '<div class="empty">No transactions yet.<br>Go to <b>Transactions</b> and tap <b>Import CSV</b>.</div>';
}

function viewOverview() {
  if (!S.tx.length) return noData();
  var ms = months(), m = catMap();
  var a = monthlyAvgByCat(null).avg;
  var k = { weekly: 12 / 52, monthly: 1, yearly: 12 }[S.period];
  var label = { weekly: 'per week', monthly: 'per month', yearly: 'per year' }[S.period];
  var names = Object.keys(a).sort(function (x, y) { return a[y] - a[x]; });
  var total = names.reduce(function (s, n) { return s + a[n]; }, 0) * k;
  var inc = incomeMonthly() * k;
  var max = names.length ? a[names[0]] : 1;
  var h = '<div class="seg">' + ['weekly', 'monthly', 'yearly'].map(function (p) {
    return '<button data-act="period" data-v="' + p + '"' + (S.period === p ? ' class="on"' : '') + '>' + p[0].toUpperCase() + p.slice(1) + '</button>';
  }).join('') + '</div>';
  h += '<div class="metrics">' +
    '<div class="metric"><div class="l">Spending</div><div class="v">' + money(total) + '</div></div>' +
    '<div class="metric"><div class="l">Income</div><div class="v">' + (inc ? money(inc) : '—') + '</div></div>' +
    '<div class="metric"><div class="l">Left over</div><div class="v ' + (inc - total >= 0 ? 'pos' : 'neg') + '">' + (inc ? money(inc - total) : '—') + '</div></div></div>';
  h += '<div class="card"><h2>Average spending ' + label + '</h2>';
  names.forEach(function (n) {
    var v = a[n] * k;
    h += '<div class="row"><span class="dot" data-c="' + esc(colorOf(n, m)) + '"></span><div class="main"><div>' + esc(n) +
      '</div><div class="bar"><i data-w="' + Math.max(1, Math.round(a[n] / max * 100)) + '" data-c="' + esc(colorOf(n, m)) + '"></i></div></div><div class="amt">' + money(v) + '</div></div>';
  });
  h += '</div><p class="muted small">Based on ' + ms.length + ' month' + (ms.length === 1 ? '' : 's') + ' (' + ymLabel(ms[0]) + (ms.length > 1 ? ' – ' + ymLabel(ms[ms.length - 1]) : '') + '), ' + S.tx.length + ' transactions. Categories marked “not in budget” (paychecks, transfers, loans…) are left out. A partial month lowers the average.</p>';
  return h;
}


// ───────── forecast: goal, budget, calendar ─────────
var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
var MONTH_FULL = ['January','February','March','April','May','June','July','August','September','October','November','December'];
function startOfToday() { var n = new Date(); return new Date(n.getFullYear(), n.getMonth(), n.getDate()); }
function addDays(d, n) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n); }
function mealsGoal() {
  var v = S.settings.MealsOutPerWeek;
  if (v === undefined || v === '') v = lsGet(pkey('fb_meals'));
  v = parseInt(v, 10);
  return isNaN(v) ? 2 : Math.max(0, Math.min(21, v));
}
function hiddenBills() {
  var v = S.settings.HiddenBills;
  if (v === undefined) v = lsGet(pkey('fb_hidden')) || '';
  return String(v).split('|').filter(Boolean);
}
function saveSetting(k, v, lsKey) {
  S.settings[k] = v; lsSet(pkey(lsKey), String(v));
  if (!S.offline) api('saveSettings', { settings: (function () { var o = {}; o[k] = v; return o; })() }).catch(function () {}).then(function () { return loadData(true); });
}
function nice(d) { return DOW[d.getDay()] + ' ' + MON[d.getMonth()] + ' ' + d.getDate(); }
function compact(n) { return n >= 1000 ? '$' + (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : '$' + Math.round(n); }
function billWhen(b) { return b.every ? 'every ' + b.every + ' days' : 'around the ' + ord(b.day); }
function ord(n) { var s = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); }
function allBills() { return FBForecast.detectRecurring(S.tx, hiddenBills()); }

function viewForecast() {
  if (!S.tx.length) return noData();
  var F = window.FBForecast, m = catMap(), today = startOfToday();
  var bills = allBills(), goal = mealsGoal();
  var B = F.buildBudget(S.tx, bills, { today: today, mealsPerWeek: goal, incomeMonthly: incomeMonthly(), include: function (c) { return isIncluded(c, m); } });
  var h = '';

  // stale data warning
  var last = F.isoToDate(B.last), age = Math.round((today - last) / 86400000);
  if (age > 14) {
    h += '<div class="card warn"><b>Your newest transaction is ' + esc(nice(last) + ', ' + last.getFullYear()) + ' (' + age + ' days ago).</b><br>' +
      '<span class="small">Bills are projected from the pattern in your history, but spending levels come from old months. Import recent bank statements on the Transactions tab for a budget that reflects now.</span></div>';
  }

  // eating-out goal
  var w = B.weekly, saveWk = Math.max(0, w.dining - B.goalWeekly);
  h += '<div class="card"><h2>Eating-out goal</h2><div class="stepper"><button class="step" data-act="meals" data-d="-1" aria-label="Fewer">−</button>' +
    '<div class="stepv"><b>' + goal + '</b><span class="small muted"> meals out per week</span></div>' +
    '<button class="step" data-act="meals" data-d="1" aria-label="More">+</button></div>';
  if (B.visitsPerWeek > 0) {
    h += '<p class="small">Lately: about <b>' + B.visitsPerWeek.toFixed(1) + '</b> meals out a week, around ' + money(B.avgVisit) + ' each = <b>' + money(w.dining) + '/week</b>.<br>' +
      'At ' + goal + ' a week: about <b>' + money(B.goalWeekly) + '/week</b>' +
      (saveWk > 0 ? ' — saving roughly <b class="pos">' + money(saveWk) + '/week</b> (' + money(saveWk * 52 / 12) + '/month).' : '. You’re already at or under this goal.') + '</p>';
  } else {
    h += '<p class="small muted">No restaurant spending found yet.</p>';
  }
  h += '</div>';

  // budget table
  h += '<div class="card"><h2>Suggested budget</h2><div class="tscroll"><table class="bt"><thead><tr><th></th>';
  B.rows.forEach(function (r) { h += '<th>' + r.weeks + ' wk<div class="small muted">to ' + MON[addDays(today, 7 * r.weeks - 1).getMonth()] + ' ' + addDays(today, 7 * r.weeks - 1).getDate() + '</div></th>'; });
  h += '</tr></thead><tbody>';
  function line(label, key, cls) {
    h += '<tr' + (cls ? ' class="' + cls + '"' : '') + '><td>' + label + '</td>' + B.rows.map(function (r) { return '<td>' + money(r[key]) + '</td>'; }).join('') + '</tr>';
  }
  line('Bills due', 'bills'); line('Groceries', 'groceries'); line('Gas', 'gas'); line('Everything else', 'other'); line('Eating out', 'dining', 'goalrow');
  line('Total', 'total', 'tot');
  h += '<tr class="sav"><td>Saved vs. now</td>' + B.rows.map(function (r) { return '<td>' + (r.savings > 0.5 ? money(r.savings) : '—') + '</td>'; }).join('') + '</tr>';
  if (B.rows[0].left !== null) {
    h += '<tr><td>Income</td>' + B.rows.map(function (r) { return '<td>' + money(r.income) + '</td>'; }).join('') + '</tr>';
    h += '<tr class="tot"><td>Left over</td>' + B.rows.map(function (r) { return '<td class="' + (r.left >= 0 ? 'pos' : 'neg') + '">' + money(r.left) + '</td>'; }).join('') + '</tr>';
  }
  h += '</tbody></table></div><p class="muted small">Bills come from the calendar below. Groceries, gas and everything else use your ' + B.weeksOfHistory.toFixed(0) + '-week average. Groceries are kept at your usual level — if you cook more, give them a little room.</p></div>';

  // restaurants filed as "Other"
  var cands = F.diningCandidates(S.tx);
  if (cands.length) {
    var n = cands.reduce(function (a, c) { return a + c.count; }, 0), amt = cands.reduce(function (a, c) { return a + c.total; }, 0);
    h += '<div class="card"><h2>Restaurants filed as “Other”</h2><p class="small">These look like eating out, so they’re counted in the numbers above. Move them to <b>Dining &amp; Restaurants</b> so everything else in the app agrees.</p>';
    cands.slice(0, 6).forEach(function (c) { h += '<div class="row"><div class="main">' + esc(c.label) + '</div><div class="sub">' + c.count + '×</div><div class="amt">' + money(c.total) + '</div></div>'; });
    if (cands.length > 6) h += '<p class="muted small">…and ' + (cands.length - 6) + ' more places.</p>';
    h += '<button class="btn" data-act="movedining">Move all ' + n + ' (' + money(amt) + ') to Dining</button></div>';
  }

  // calendar
  h += calendarHTML(bills, today);

  // upcoming list
  var up = F.projectBills(bills, today, addDays(today, 28)), upTotal = up.reduce(function (a, x) { return a + x.bill.amount; }, 0);
  h += '<div class="card"><h2>Next 4 weeks: ' + money(upTotal) + ' in bills</h2>';
  if (!up.length) h += '<p class="muted small">No recurring bills found.</p>';
  up.forEach(function (x) {
    h += '<div class="row"><div class="main"><div class="name">' + esc(x.bill.label) + '</div><div class="sub">' + esc(nice(x.date)) + ' · ' + esc(x.bill.category) + '</div></div><div class="amt">' + (x.bill.variable ? '~' : '') + money(x.bill.amount) + '</div></div>';
  });
  h += '</div>';

  // detected bills
  h += '<div class="card"><h2>Recurring bills I found (' + bills.length + ')</h2><p class="muted small">Charges that repeat about monthly. Remove anything that isn’t really a bill.</p>';
  bills.forEach(function (b) {
    h += '<div class="row"><div class="main"><div class="name">' + esc(b.label) + '</div><div class="sub">' + esc(billWhen(b)) + ' · ' + esc(b.category) +
      (b.assumed ? ' · seen once, assumed monthly' : b.variable ? ' · varies ' + money(b.min) + '–' + money(b.max) : '') + '</div></div>' +
      '<div class="amt">' + (b.variable ? '~' : '') + money(b.amount) + '</div><button class="btn alt btn-sm" data-act="hidebill" data-key="' + esc(b.key) + '">Not a bill</button></div>';
  });
  var hid = hiddenBills();
  if (hid.length) h += '<button class="btn alt btn-sm" data-act="unhide">Restore ' + hid.length + ' removed</button>';
  h += '</div>';
  return h;
}

function calIndex(bills, from, to) {
  var idx = {};
  FBForecast.projectBills(bills, from, to).forEach(function (x) { (idx[x.iso] = idx[x.iso] || []).push(x); });
  return idx;
}
function calendarHTML(bills, today) {
  if (!S.cal) S.cal = { y: today.getFullYear(), m: today.getMonth() };
  var y = S.cal.y, mo = S.cal.m, first = new Date(y, mo, 1), end = new Date(y, mo + 1, 1);
  var idx = calIndex(bills, first > today ? first : today, end), monthTotal = 0;
  Object.keys(idx).forEach(function (k) { idx[k].forEach(function (x) { monthTotal += x.bill.amount; }); });
  var h = '<div class="card"><div class="calhead"><button class="step" data-act="calnav" data-d="-1" aria-label="Previous month">‹</button>' +
    '<div class="caltitle"><b>' + MONTH_FULL[mo] + ' ' + y + '</b><div class="small muted">' + (monthTotal ? money(monthTotal) + ' in bills expected' : 'no bills expected') + '</div></div>' +
    '<button class="step" data-act="calnav" data-d="1" aria-label="Next month">›</button></div><div class="calgrid">';
  DOW.forEach(function (d) { h += '<div class="dow">' + d[0] + '</div>'; });
  for (var i = 0; i < first.getDay(); i++) h += '<div class="cd off"></div>';
  for (var d = 1, dim = new Date(y, mo + 1, 0).getDate(); d <= dim; d++) {
    var dt = new Date(y, mo, d), iso = FBForecast.localIso(dt), list = idx[iso], isToday = dt.getTime() === today.getTime();
    var cls = 'cd' + (dt < today ? ' past' : '') + (isToday ? ' today' : '') + (list ? ' has' : '');
    if (list) {
      var tot = list.reduce(function (a, x) { return a + x.bill.amount; }, 0);
      h += '<button class="' + cls + '" data-act="calday" data-iso="' + iso + '"><span class="dn">' + d + '</span><span class="da">' + compact(tot) + '</span></button>';
    } else h += '<div class="' + cls + '"><span class="dn">' + d + '</span></div>';
  }
  return h + '</div></div>';
}

function viewTransactions() {
  var ms = months().reverse();
  var h = '<div class="card"><button class="btn" data-act="import">Import CSV from your bank</button>' +
    '<input id="f-file" type="file" accept=".csv,text/csv" multiple hidden>' +
    '<p class="muted small tight">Any month, full or partial. Anything already imported is skipped; the month is detected from each date.</p></div>';
  h += '<div class="toolbar"><input id="f-q" type="text" placeholder="Search" value="' + esc(S.q) + '" autocomplete="off"></div>';
  h += '<div class="toolbar"><select id="f-month"><option value="all">All months</option>' +
    ms.map(function (x) { return '<option value="' + x + '"' + (S.month === x ? ' selected' : '') + '>' + ymLabel(x) + '</option>'; }).join('') +
    '</select><select id="f-cat"><option value="all">All categories</option>' +
    allCatNames().map(function (n) { return '<option value="' + esc(n) + '"' + (S.cat === n ? ' selected' : '') + '>' + esc(n) + '</option>'; }).join('') +
    '</select></div><div class="toolbar"><select id="f-rev"><option value="all"' + (S.rev === 'all' ? ' selected' : '') + '>All transactions</option><option value="no"' + (S.rev === 'no' ? ' selected' : '') + '>Not reviewed</option><option value="yes"' + (S.rev === 'yes' ? ' selected' : '') + '>Reviewed</option></select></div><div id="txlist"></div>';
  return h;
}
function allCatNames() {
  var s = {}; S.cats.forEach(function (c) { s[c.name] = 1; });
  S.tx.forEach(function (t) { if (t.category) s[t.category] = 1; });
  return Object.keys(s).sort();
}
function filteredTx() {
  var q = S.q.trim().toLowerCase();
  return S.tx.filter(function (t) {
    return (S.month === 'all' || t.ym === S.month) && (S.cat === 'all' || t.category === S.cat) && (S.rev === 'all' || (S.rev === 'yes') === !!t.reviewed) &&
      (!q || t.description.toLowerCase().indexOf(q) >= 0 || t.category.toLowerCase().indexOf(q) >= 0);
  }).sort(function (a, b) { return a.iso < b.iso ? 1 : a.iso > b.iso ? -1 : b.row - a.row; });
}
function renderTxList() {
  var box = $('#txlist'); if (!box) return;
  var list = filteredTx(), m = catMap();
  if (!list.length) { box.innerHTML = '<div class="empty">No transactions match your filters.</div>'; return; }
  var sum = list.reduce(function (s, t) { return s + t.amount; }, 0);
  var done = list.filter(function (t) { return t.reviewed; }).length;
  var h = '<p class="muted small">' + list.length + ' transactions · net ' + money(sum, 2) + ' · ' + done + ' reviewed</p>';
  if (done < list.length) h += '<button class="btn alt btn-sm" data-act="markall">Mark all ' + (list.length - done) + ' shown as reviewed</button>';
  h += '<div class="card">';
  list.slice(0, S.shown).forEach(function (t) {
    h += '<div class="row tap' + (t.reviewed ? ' rev' : '') + '" data-act="edit" data-row="' + t.row + '"><span class="dot" data-c="' + esc(colorOf(t.category, m)) + '"></span>' +
      '<div class="main"><div class="name">' + esc(t.description) + '</div><div class="sub">' + esc(t.date) + ' · ' + esc(t.category || 'Uncategorized') + (m[t.category] || !t.category ? '' : ' ⚠') + '</div></div>' +
      '<div class="amt ' + (t.amount > 0 ? 'pos' : '') + '">' + money(t.amount, 2) + '</div>' +
      '<button class="tick' + (t.reviewed ? ' on' : '') + '" data-act="toggle" data-row="' + t.row + '" aria-label="' + (t.reviewed ? 'Reviewed — tap to undo' : 'Mark reviewed') + '">✓</button></div>';
  });
  h += '</div>';
  if (list.length > S.shown) h += '<button class="btn alt" data-act="more">Show more (' + (list.length - S.shown) + ' left)</button>';
  box.innerHTML = h; applyDyn(box);
}

function viewCompare() {
  var ms = months();
  if (ms.length < 2) return '<div class="empty">Compare needs at least two months of data.<br>Import another month to see this month against your average.</div>';
  if (!S.cmp || ms.indexOf(S.cmp) < 0) S.cmp = ms[ms.length - 1];
  var tbl = spendTable(), cur = tbl[S.cmp] || {}, base = monthlyAvgByCat(S.cmp), m = catMap();
  var names = {}; Object.keys(cur).forEach(function (n) { names[n] = 1; }); Object.keys(base.avg).forEach(function (n) { names[n] = 1; });
  var list = Object.keys(names).sort(function (x, y) { return (cur[y] || 0) - (cur[x] || 0); });
  var tc = list.reduce(function (s, n) { return s + (cur[n] || 0); }, 0);
  var tb = list.reduce(function (s, n) { return s + (base.avg[n] || 0); }, 0);
  var h = '<div class="chips">' + ms.slice().reverse().map(function (x) {
    return '<button class="chip' + (x === S.cmp ? ' on' : '') + '" data-act="cmp" data-v="' + x + '">' + ymLabel(x) + '</button>';
  }).join('') + '</div>';
  h += '<div class="metrics"><div class="metric"><div class="l">' + ymLabel(S.cmp) + '</div><div class="v">' + money(tc) + '</div></div>' +
    '<div class="metric"><div class="l">Avg of ' + base.n + ' other</div><div class="v">' + money(tb) + '</div></div>' +
    '<div class="metric"><div class="l">Difference</div><div class="v ' + (tc - tb > 0 ? 'neg' : 'pos') + '">' + (tc - tb > 0 ? '+' : '') + money(tc - tb) + '</div></div></div>';
  h += '<div class="card"><h2>By category</h2>';
  list.forEach(function (n) {
    var c = cur[n] || 0, b = base.avg[n] || 0, d = c - b;
    h += '<div class="row"><span class="dot" data-c="' + esc(colorOf(n, m)) + '"></span><div class="main"><div>' + esc(n) +
      '</div><div class="sub">avg ' + money(b) + '</div></div><div class="amt">' + money(c) + '</div><div class="diff ' + (d > 0.5 ? 'neg' : d < -0.5 ? 'pos' : 'muted') + '">' + (d > 0 ? '+' : '') + money(d) + '</div></div>';
  });
  return h + '</div>';
}

function viewCategories() {
  var counts = {}; S.tx.forEach(function (t) { counts[t.category] = (counts[t.category] || 0) + 1; });
  var known = catMap(), unknown = Object.keys(counts).filter(function (n) { return n && !known[n]; });
  var h = '';
  if (unknown.length) {
    h += '<div class="card"><h2>⚠ Categories not in your list</h2><p class="muted small">These came from an import. Add each as a new category, or move its transactions into one you already have.</p>';
    unknown.sort().forEach(function (n) {
      h += '<div class="row tap" data-act="unknown" data-name="' + esc(n) + '"><div class="main"><div>' + esc(n) + '</div><div class="sub">' + counts[n] + ' transactions</div></div><span class="muted">Review ›</span></div>';
    });
    h += '</div>';
  }
  h += '<div class="card"><h2>Your categories</h2>';
  S.cats.forEach(function (c) {
    h += '<div class="row tap" data-act="catedit" data-name="' + esc(c.name) + '"><span class="dot" data-c="' + esc(c.color) + '"></span><div class="main"><div>' + esc(c.name) +
      '</div><div class="sub">' + (counts[c.name] || 0) + ' transactions' + (c.include ? '' : ' · not in budget') + '</div></div><span class="muted">Edit ›</span></div>';
  });
  h += '</div><div class="card"><h2>Add a category</h2><label for="f-newcat">Name</label><input id="f-newcat" type="text" maxlength="80">' +
    '<label for="f-newcol">Color</label><input id="f-newcol" type="text" value="#1a6ef5" maxlength="7">' +
    '<button class="btn" data-act="addcat">Add</button></div>' +
    '<p class="muted small">To change which categories count toward the budget, edit “Include in Budget” on the Categories tab of your Google Sheet.</p>';
  return h;
}

function viewPlan() {
  var s = S.settings, m = catMap(), a = monthlyAvgByCat(null).avg;
  var names = Object.keys(a).sort(function (x, y) { return a[y] - a[x]; });
  var tot = names.reduce(function (t, n) { return t + a[n]; }, 0), inc = incomeMonthly();
  var h = '<div class="card"><h2>Monthly income</h2>' +
    '<label for="f-i1l">Name</label><input id="f-i1l" type="text" maxlength="60" value="' + esc(s.Income1Label || 'Your income') + '">' +
    '<label for="f-i1">Monthly amount</label><input id="f-i1" type="number" inputmode="decimal" min="0" step="any" value="' + esc(s.Income1Amount || 0) + '">' +
    '<label for="f-i2l">Name</label><input id="f-i2l" type="text" maxlength="60" value="' + esc(s.Income2Label || "Spouse's income") + '">' +
    '<label for="f-i2">Monthly amount</label><input id="f-i2" type="number" inputmode="decimal" min="0" step="any" value="' + esc(s.Income2Amount || 0) + '">' +
    '<button class="btn" data-act="saveplan">Save</button></div>';
  h += '<div class="metrics"><div class="metric"><div class="l">Income</div><div class="v">' + money(inc) + '</div></div>' +
    '<div class="metric"><div class="l">Avg spending</div><div class="v">' + money(tot) + '</div></div>' +
    '<div class="metric"><div class="l">Left over</div><div class="v ' + (inc - tot >= 0 ? 'pos' : 'neg') + '">' + money(inc - tot) + '</div></div></div>';
  h += '<div class="card"><h2>Baseline by category (per month)</h2>';
  names.forEach(function (n) {
    h += '<div class="row"><span class="dot" data-c="' + esc(colorOf(n, m)) + '"></span><div class="main">' + esc(n) + '</div><div class="amt">' + money(a[n]) + '</div></div>';
  });
  return h + '</div>';
}

// ───────── bottom sheet ─────────
function openSheet(html) {
  $('#sheet-root').innerHTML = '<div class="back" data-act="closesheet"></div><div class="sheet" role="dialog">' + html + '</div>';
  applyDyn($('#sheet-root'));
}
function closeSheet() { $('#sheet-root').innerHTML = ''; }
function catOptions(sel, exclude) {
  return allCatNames().filter(function (n) { return n !== exclude; }).map(function (n) {
    return '<option value="' + esc(n) + '"' + (n === sel ? ' selected' : '') + '>' + esc(n) + '</option>';
  }).join('');
}
function findRow(row) { for (var i = 0; i < S.tx.length; i++) if (S.tx[i].row === row) return S.tx[i]; return null; }
function needOnline() { if (S.offline) { toast("You're offline — editing is disabled."); return false; } return true; }


// Reads the category picker in the edit sheet. "+ New category…" uses the typed name
// (reusing an existing category if the name matches one, ignoring case).
function chosenCategory() {
  var v = $('#f-ecat').value;
  if (v !== '__new__') return { name: v, isNew: false };
  var name = $('#f-ecatnew').value.trim();
  if (!name) { toast('Type a name for the new category.'); return null; }
  var hit = allCatNames().filter(function (n) { return n.toLowerCase() === name.toLowerCase(); })[0];
  return hit ? { name: hit, isNew: false } : { name: name, isNew: true };
}
// New categories that mostly hold money coming in stay out of the spending budget.
function withNewCategory(c, spending) {
  if (!c.isNew) return Promise.resolve();
  return api('addCategory', { name: c.name, color: '#888780', include: spending }).catch(function (e) { if (e.code !== 'exists') throw e; });
}

function openEdit(row) {
  var t = findRow(row); if (!t) return;
  var n = S.tx.filter(function (x) { return x.description === t.description; }).length;
  openSheet('<h3>' + esc(t.description) + '</h3><p class="muted small">' + esc(t.date) + ' · ' + money(t.amount, 2) + '</p>' +
    '<label for="f-ecat">Category</label><select id="f-ecat">' + catOptions(t.category) + '<option value="__new__">+ New category…</option></select>' +
    '<div id="f-newwrap" hidden><label for="f-ecatnew">New category name</label><input id="f-ecatnew" type="text" maxlength="80" autocomplete="off"></div>' +
    '<button class="btn" data-act="saveone" data-row="' + row + '">Save &amp; mark reviewed</button>' +
    '<button class="btn alt" data-act="togglesheet" data-row="' + row + '">' + (t.reviewed ? 'Mark as not reviewed' : 'Mark reviewed (keep category)') + '</button>' +
    (n > 1 ? '<button class="btn alt" data-act="saveall" data-row="' + row + '">Apply to all ' + n + ' with this description</button>' : '') +
    '<button class="btn alt" data-act="closesheet">Cancel</button>');
}

function guarded(promise, okMsg) {
  W.pending++; W.seq++;                       // counts as "saving" from the moment you tap
  var released = false;
  function release() { if (!released) { released = true; W.pending--; } }
  return promise.then(function (r) { release(); if (okMsg) toast(okMsg(r)); return loadData(true); }, function (e) {
    release(); toast(e.message || ERR.server_error);
    return loadData(true);                    // roll the screen back to what the sheet really has
  });
}


// ───────── Profit & Loss ─────────
var REVENUE_RE = /revenue|sales|deposit|income|interest|reward/i;
// Cash-basis P&L for one calendar year. Revenue = money-in categories that are not part of the spending budget;
// expenses = budget categories (refunds net against them); everything else (owner draws, transfers,
// card payments) is listed separately and left out of profit.
function pnlFor(year) {
  var m = catMap(), cell = {}, mset = {};
  S.tx.forEach(function (t) {
    if (!t.ym || t.ym.slice(0, 4) !== year) return;
    var c = t.category || 'Uncategorized', kind;
    if (isIncluded(t.category, m)) kind = 'expense';
    else kind = REVENUE_RE.test(c) ? 'revenue' : 'other';
    var amt = kind === 'expense' ? -t.amount : t.amount;   // expenses shown as positive cost
    var k = kind + '|' + c;
    cell[k] = cell[k] || { kind: kind, name: c, total: 0, by: {} };
    cell[k].total += amt;
    cell[k].by[t.ym] = (cell[k].by[t.ym] || 0) + amt;
    mset[t.ym] = 1;
  });
  var rows = Object.keys(cell).map(function (k) { return cell[k]; });
  function pick(kind) { return rows.filter(function (r) { return r.kind === kind; }).sort(function (a, b) { return Math.abs(b.total) - Math.abs(a.total); }); }
  var rev = pick('revenue'), exp = pick('expense'), oth = pick('other');
  function sum(l) { return l.reduce(function (a, r) { return a + r.total; }, 0); }
  var months = []; for (var i = 1; i <= 12; i++) months.push(year + '-' + (i < 10 ? '0' : '') + i);
  function mt(l, ym) { return l.reduce(function (a, r) { return a + (r.by[ym] || 0); }, 0); }
  return { year: year, revenue: rev, expenses: exp, other: oth, totalRevenue: sum(rev), totalExpenses: sum(exp), net: sum(rev) - sum(exp),
    months: months, monthNet: function (ym) { return mt(rev, ym) - mt(exp, ym); }, monthSum: mt,
    flagged: exp.filter(function (r) { return r.name === 'Other' || r.name === 'Other Expenses' || r.name === 'Uncategorized'; }) };
}
function pnlYears() {
  var s = {}; months().forEach(function (ym) { s[ym.slice(0, 4)] = 1; });
  return Object.keys(s).sort();
}
function viewPnl() {
  var ys = pnlYears();
  if (!ys.length) return noData();
  if (!S.pnlYear || ys.indexOf(S.pnlYear) < 0) S.pnlYear = ys[ys.length - 1];
  var P = pnlFor(S.pnlYear);
  var h = '<div class="chips noprint">' + ys.slice().reverse().map(function (y) {
    return '<button class="chip' + (y === S.pnlYear ? ' on' : '') + '" data-act="pnlyear" data-v="' + y + '">' + y + '</button>';
  }).join('') + '</div>';
  h += '<div class="card"><h2>Profit &amp; Loss — ' + esc((activeProfile() || {}).name || 'Business') + '</h2><p class="muted small">January 1 – December 31, ' + esc(P.year) + ' · cash basis (based on bank and card activity)</p>';
  function section(title, list, total, totalLabel) {
    var o = '<div class="pl-h">' + title + '</div>';
    list.forEach(function (r) { o += '<div class="pl-r"><span>' + esc(r.name) + '</span><span>' + money(r.total, 2) + '</span></div>'; });
    return o + '<div class="pl-t"><span>' + totalLabel + '</span><span>' + money(total, 2) + '</span></div>';
  }
  h += section('Revenue', P.revenue, P.totalRevenue, 'Total revenue');
  h += section('Expenses', P.expenses, P.totalExpenses, 'Total expenses');
  h += '<div class="pl-t pl-net"><span>Net profit (loss)</span><span class="' + (P.net < 0 ? 'neg' : 'pos') + '">' + money(P.net, 2) + '</span></div></div>';
  if (P.flagged.length) {
    h += '<div class="card noprint"><h2>⚠ Needs a look before you send it</h2><p class="muted small">' + P.flagged.map(function (r) { return esc(r.name) + ' ' + money(r.total, 2); }).join(' · ') +
      ' is not sorted into a specific category yet. Your accountant will want these broken out.</p></div>';
  }
  if (P.other.length) {
    h += '<div class="card"><h2>Not part of profit</h2><p class="muted small">Owner draws, transfers and card payments. Listed for reference, not counted as revenue or expense.</p>' +
      P.other.map(function (r) { return '<div class="pl-r"><span>' + esc(r.name) + '</span><span>' + money(r.total, 2) + '</span></div>'; }).join('') + '</div>';
  }
  h += '<div class="noprint"><button class="btn" data-act="pnlcsv">Download for accountant (CSV, monthly)</button> <button class="btn alt" data-act="pnlprint">Print / Save as PDF</button></div>';
  return h;
}
function csvCell(v) {
  if (typeof v === 'number') return v.toFixed(2);
  var s = String(v == null ? '' : v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}
function pnlCsv(P) {
  var head = ['Category'].concat(P.months.map(ymLabel), ['Total']), L = [head.map(csvCell).join(',')];
  function line(label, list, sign) {
    var r = [label]; P.months.forEach(function (ym) { r.push(P.monthSum(list, ym)); }); r.push(list.reduce(function (a, x) { return a + x.total; }, 0));
    return r;
  }
  function cats(list) { list.forEach(function (c) { L.push([c.name].concat(P.months.map(function (ym) { return c.by[ym] || 0; }), [c.total]).map(csvCell).join(',')); }); }
  L.push(['REVENUE'].map(csvCell).join(',')); cats(P.revenue); L.push(line('Total revenue', P.revenue, 1).map(csvCell).join(','));
  L.push(['EXPENSES'].map(csvCell).join(',')); cats(P.expenses); L.push(line('Total expenses', P.expenses, 1).map(csvCell).join(','));
  L.push((['Net profit (loss)'].concat(P.months.map(function (ym) { return P.monthNet(ym); }), [P.net])).map(csvCell).join(','));
  if (P.other.length) { L.push(''); L.push(['NOT PART OF PROFIT (owner draws, transfers, card payments)'].map(csvCell).join(',')); cats(P.other); }
  return L.join('\r\n') + '\r\n';
}
function downloadPnl() {
  var P = pnlFor(S.pnlYear), name = ((activeProfile() || {}).name || 'Business').replace(/[^\w\-]+/g, '_');
  var blob = new Blob([pnlCsv(P)], { type: 'text/csv' }), url = URL.createObjectURL(blob), a = document.createElement('a');
  a.href = url; a.download = name + '_PnL_' + P.year + '.csv'; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
}

// ───────── actions ─────────
var A = {
  tab: function (el) { S.tab = el.dataset.v; window.scrollTo(0, 0); render(); },
  period: function (el) { S.period = el.dataset.v; renderView(); },
  cmp: function (el) { S.cmp = el.dataset.v; renderView(); },
  pnlyear: function (el) { S.pnlYear = el.dataset.v; renderView(); },
  pnlcsv: function () { downloadPnl(); },
  pnlprint: function () { window.print(); },
  sync: function () { loadData(); },
  more: function () { S.shown += 50; renderTxList(); },
  closesheet: closeSheet,
  edit: function (el) { openEdit(+el.dataset.row); },

  connect: function () {
    var name = $('#f-name').value.trim(), url = $('#f-url').value.trim(), pass = $('#f-pass').value;
    S.draft = { name: name, url: url };
    if (!name) { S.error = 'Give this budget a name.'; render(); return; }
    if (!validUrl(url)) { S.error = 'That doesn’t look like a Web app URL (https://script.google.com/macros/s/…/exec).'; render(); return; }
    if (!pass) { S.error = 'Enter your passcode.'; render(); return; }
    var ap = activeProfile(), isNew = S.adding || !ap;
    S.error = ''; $('#app').innerHTML = '<div class="login"><h1>Connecting…</h1></div>';
    api('ping', {}, { url: url, pass: pass }).then(function () {
      var id;
      if (isNew) {
        id = 'p' + Date.now().toString(36) + Math.floor(Math.random() * 1000).toString(36);
        var ps = loadProfiles(); ps.push({ id: id, name: name, url: url, pass: pass }); saveProfiles(ps);
      } else { id = ap.id; updateProfile(id, { name: name, url: url, pass: pass }); }
      lsSet('fb_active', id); S.adding = false; S.draft = null; resetState(); loadCache(id);
      return loadData();
    }).catch(function (e) { S.error = e.message || ERR.server_error; render(); });
  },
  canceladd: function () { S.adding = false; S.draft = null; S.error = ''; render(); },

  settings: function () {
    var ps = loadProfiles(), id = activeId();
    openSheet('<h3>Your budgets</h3><p class="muted small">Each one has its own Google Sheet, passcode and data. Tap to switch.</p>' +
      ps.map(function (p) {
        return '<div class="row tap" data-act="useprofile" data-id="' + esc(p.id) + '"><div class="main"><div class="name">' + esc(p.name) + '</div><div class="sub">' + (p.pass ? 'Signed in' : 'Signed out') + '</div></div>' +
          (p.id === id ? '<span class="pos">✓ Open</span>' : '<span class="muted">Open ›</span>') + '</div>';
      }).join('') +
      '<button class="btn" data-act="addprofile">+ Add another budget or business</button>' +
      '<label for="f-pname" class="gap">Rename this budget</label><input id="f-pname" type="text" maxlength="40" value="' + esc((activeProfile() || {}).name || '') + '">' +
      '<button class="btn alt" data-act="renameprofile">Save name</button>' +
      '<button class="btn alt" data-act="signout">Sign out of this budget</button>' +
      '<button class="btn alt" data-act="removeprofile">Remove this budget from this phone…</button>' +
      '<button class="btn alt" data-act="closesheet">Close</button>');
  },
  addprofile: function () { if (W.pending > 0) { toast('Wait for saving to finish.'); return; } closeSheet(); S.adding = true; S.draft = null; S.error = ''; render(); },
  useprofile: function (el) {
    if (el.dataset.id === activeId()) { closeSheet(); return; }
    if (W.pending > 0) { toast('Wait for saving to finish.'); return; }
    closeSheet(); lsSet('fb_active', el.dataset.id); resetState();
    var id = el.dataset.id; loadCache(id); render();
    if (cfg()) loadData();
  },
  renameprofile: function () {
    var n = $('#f-pname').value.trim(); if (!n) return;
    updateProfile(activeId(), { name: n }); closeSheet(); render(); toast('Renamed');
  },
  signout: function () {
    if (W.pending > 0) { toast('Wait for saving to finish.'); return; }
    var id = activeId(); updateProfile(id, { pass: '' }); lsDel('fb_cache_' + id); resetState(); closeSheet(); render();
  },
  removeprofile: function () {
    var p = activeProfile(); if (!p) return;
    openSheet('<h3>Remove “' + esc(p.name) + '”?</h3><p class="muted small">This only removes it from this phone, along with its saved passcode and offline copy. Your Google Sheet and its data are not touched. You can add it back with the URL and passcode.</p>' +
      '<button class="btn danger" data-act="removego">Remove from this phone</button><button class="btn alt" data-act="closesheet">Cancel</button>');
  },
  removego: function () {
    if (W.pending > 0) { toast('Wait for saving to finish.'); return; }
    var id = activeId(), ps = loadProfiles().filter(function (p) { return p.id !== id; });
    saveProfiles(ps); ['fb_cache_', 'fb_meals_', 'fb_hidden_'].forEach(function (k) { lsDel(k + id); });
    lsSet('fb_active', ps.length ? ps[0].id : ''); resetState(); closeSheet();
    if (ps.length) loadCache(ps[0].id);
    render(); if (cfg()) loadData();
  },

  import: function () { if (needOnline()) $('#f-file').click(); },

  meals: function (el) {
    var v = Math.max(0, Math.min(21, mealsGoal() + parseInt(el.dataset.d, 10)));
    saveSetting('MealsOutPerWeek', v, 'fb_meals'); renderView();
  },
  calnav: function (el) {
    var d = new Date(S.cal.y, S.cal.m + parseInt(el.dataset.d, 10), 1);
    S.cal = { y: d.getFullYear(), m: d.getMonth() }; renderView();
  },
  calday: function (el) {
    var iso = el.dataset.iso, day = FBForecast.isoToDate(iso), list = calIndex(allBills(), day, addDays(day, 1))[iso] || [];
    var tot = list.reduce(function (a, x) { return a + x.bill.amount; }, 0);
    openSheet('<h3>' + esc(nice(day)) + '</h3><p class="muted small">' + money(tot) + ' expected</p>' + list.map(function (x) {
      return '<div class="row"><div class="main"><div class="name">' + esc(x.bill.label) + '</div><div class="sub">' + esc(x.bill.category) + ' · ' + esc(billWhen(x.bill)) + '</div></div><div class="amt">' + (x.bill.variable ? '~' : '') + money(x.bill.amount) + '</div></div>';
    }).join('') + '<button class="btn alt" data-act="closesheet">Close</button>');
  },
  hidebill: function (el) {
    var h = hiddenBills(); if (h.indexOf(el.dataset.key) < 0) h.push(el.dataset.key);
    saveSetting('HiddenBills', h.join('|'), 'fb_hidden'); renderView();
  },
  unhide: function () { saveSetting('HiddenBills', '', 'fb_hidden'); renderView(); },
  movedining: function () {
    if (!needOnline()) return;
    var cands = FBForecast.diningCandidates(S.tx), descs = [];
    cands.forEach(function (c) { descs = descs.concat(c.descriptions); });
    if (!descs.length) return;
    var has = S.cats.some(function (c) { return c.name === 'Dining & Restaurants'; });
    var pre = has ? Promise.resolve() : api('addCategory', { name: 'Dining & Restaurants', color: '#993c1d', include: true }).catch(function (e) { if (e.code !== 'exists') throw e; });
    guarded(pre.then(function () { return api('bulkRecategorize', { descriptions: descs, fromCategories: ['Other', 'Other Expenses'], category: 'Dining & Restaurants' }); }),
      function (r) { return r.updated + ' moved to Dining'; });
  },
  toggle: function (el) { setReviewed([findRow(+el.dataset.row)], null); },
  togglesheet: function (el) { var t = findRow(+el.dataset.row); closeSheet(); setReviewed([t], null); },
  markall: function () {
    var list = filteredTx().filter(function (t) { return !t.reviewed; });
    openSheet('<h3>Mark ' + list.length + ' as reviewed?</h3><p class="muted small">This marks every transaction in the current list (' + list.length + ' not yet reviewed) as reviewed. Narrow the filters first if you only meant some of them.</p>' +
      '<button class="btn" data-act="markallgo">Yes, mark ' + list.length + ' reviewed</button><button class="btn alt" data-act="closesheet">Cancel</button>');
  },
  markallgo: function () { closeSheet(); setReviewed(filteredTx().filter(function (t) { return !t.reviewed; }), true); },
  saveone: function (el) {
    if (!needOnline()) return;
    var t = findRow(+el.dataset.row); if (!t) return;
    var c = chosenCategory(); if (!c) return;
    var upd = { row: t.row, category: c.name, reviewed: true, expect: { description: t.description, amount: t.amount } };
    closeSheet(); t.category = c.name; t.reviewed = true; renderView();
    guarded(withNewCategory(c, t.amount < 0).then(function () { return api('updateCategory', upd); }), function () { return c.isNew ? 'Saved in new category' : 'Saved'; });
  },
  saveall: function (el) {
    if (!needOnline()) return;
    var t = findRow(+el.dataset.row); if (!t) return;
    var c = chosenCategory(); if (!c) return;
    var d = t.description, net = 0; closeSheet();
    S.tx.forEach(function (x) { if (x.description === d) { x.category = c.name; x.reviewed = true; net += x.amount; } }); renderView();
    guarded(withNewCategory(c, net < 0).then(function () { return api('bulkUpdateCategory', { description: d, category: c.name, reviewed: true }); }), function (r) { return r.updated + ' updated'; });
  },

  addcat: function () {
    if (!needOnline()) return;
    var name = $('#f-newcat').value.trim(), col = $('#f-newcol').value.trim();
    if (!name) { toast('Enter a name.'); return; }
    guarded(api('addCategory', { name: name, color: col }), function () { return 'Added'; });
  },

  catedit: function (el) {
    var n = el.dataset.name;
    openSheet('<h3>' + esc(n) + '</h3><label for="f-ren">Rename</label><input id="f-ren" type="text" maxlength="80" value="' + esc(n) + '">' +
      '<button class="btn" data-act="dorename" data-name="' + esc(n) + '">Rename</button>' +
      '<label for="f-merge" class="gap">Or merge into another category</label><select id="f-merge">' + catOptions('', n) + '</select>' +
      '<button class="btn alt" data-act="domerge" data-name="' + esc(n) + '">Move all transactions there &amp; remove “' + esc(n) + '”</button>' +
      '<button class="btn alt" data-act="closesheet">Cancel</button>');
  },
  dorename: function (el) {
    if (!needOnline()) return;
    var from = el.dataset.name, to = $('#f-ren').value.trim(); if (!to || to === from) { closeSheet(); return; }
    closeSheet(); guarded(api('renameCategory', { from: from, to: to }), function (r) { return (r.merged ? 'Merged' : 'Renamed') + ' · ' + r.updated + ' transactions'; });
  },
  domerge: function (el) {
    if (!needOnline()) return;
    var from = el.dataset.name, to = $('#f-merge').value; if (!to) return;
    closeSheet(); guarded(api('renameCategory', { from: from, to: to }), function (r) { return 'Merged · ' + r.updated + ' transactions'; });
  },

  unknown: function (el) {
    var n = el.dataset.name;
    openSheet('<h3>' + esc(n) + '</h3><p class="muted small">This category isn’t in your list. What should happen?</p>' +
      '<button class="btn" data-act="adduk" data-name="' + esc(n) + '">Add “' + esc(n) + '” as a new category</button>' +
      '<label for="f-map" class="gap">Or move its transactions to</label><select id="f-map">' + catOptions('', n) + '</select>' +
      '<button class="btn alt" data-act="mapuk" data-name="' + esc(n) + '">Move transactions</button>' +
      '<button class="btn alt" data-act="closesheet">Not now</button>');
  },
  adduk: function (el) {
    if (!needOnline()) return; closeSheet();
    var net = S.tx.filter(function (t) { return t.category === el.dataset.name; }).reduce(function (a, t) { return a + t.amount; }, 0);
    // money mostly coming in (deposits, interest…) stays out of the spending budget
    guarded(api('addCategory', { name: el.dataset.name, color: '#888780', include: net < 0 }), function () { return 'Added'; });
  },
  mapuk: function (el) {
    if (!needOnline()) return;
    var to = $('#f-map').value; if (!to) return; closeSheet();
    guarded(api('renameCategory', { from: el.dataset.name, to: to }), function (r) { return r.updated + ' moved'; });
  },

  saveplan: function () {
    if (!needOnline()) return;
    var s = { Income1Label: $('#f-i1l').value, Income1Amount: $('#f-i1').value, Income2Label: $('#f-i2l').value, Income2Amount: $('#f-i2').value };
    guarded(api('saveSettings', { settings: s }), function () { return 'Saved'; });
  }
};

// list: transactions to change. value: true/false, or null to flip a single one.
function setReviewed(list, value) {
  list = list.filter(Boolean);
  if (!list.length || !needOnline()) return;
  var v = value === null ? !list[0].reviewed : value;
  list.forEach(function (t) { t.reviewed = v; });
  renderView();
  var items = list.map(function (t) { return { row: t.row, description: t.description, amount: t.amount }; });
  api('setReviewed', { items: items, reviewed: v }).then(function (r) {
    if (r.stale) { toast('Some rows changed in the sheet — refreshing.'); return loadData(true); }
    return loadData(true);
  }).catch(function (e) {
    toast(e.code === 'unknown_action' ? 'Update your Apps Script Code.gs (new version) to save reviewed marks.' : (e.message || ERR.server_error));
    return loadData(true);
  });
}

function handleFiles(files) {
  var list = Array.prototype.slice.call(files || []).filter(function (f) { return f.size < 2000000; });
  if (!list.length) { toast('Choose a .csv file under 2 MB.'); return; }
  var sum = { imported: 0, duplicates: 0, skipped: 0, months: {} };
  S.busy = true; renderBanner();
  list.reduce(function (p, f) {
    return p.then(function () { return f.text(); }).then(function (txt) { return api('importCSV', { csvText: txt }); }).then(function (r) {
      sum.imported += r.imported; sum.duplicates += r.duplicates; sum.skipped += r.skipped;
      r.months.forEach(function (x) { sum.months[x] = 1; });
    });
  }, Promise.resolve()).then(function () {
    return loadData(true);
  }).then(function () {
    var ms = Object.keys(sum.months).sort().map(ymLabel).join(', ');
    var msg = sum.imported + ' imported' + (ms ? ' (' + ms + ')' : '') + ', ' + sum.duplicates + ' duplicates skipped' + (sum.skipped ? ', ' + sum.skipped + ' unreadable lines' : '') + '.';
    toast(msg);
    var known = catMap();
    var unk = S.tx.filter(function (t) { return t.category && !known[t.category]; });
    if (unk.length) {
      openSheet('<h3>New categories found</h3><p class="muted small">' + esc(msg) + '</p><p>Some transactions use categories that aren’t in your list. Review them so nothing lands in a category you don’t track.</p>' +
        '<button class="btn" data-act="gocats">Review now</button><button class="btn alt" data-act="closesheet">Later</button>');
    }
  }).catch(function (e) {
    S.busy = false; renderBanner(); toast(e.message || ERR.server_error); loadData(true);
  });
}
A.gocats = function () { closeSheet(); S.tab = 'categories'; render(); };

// ───────── events ─────────
document.addEventListener('click', function (e) {
  var el = e.target.closest('[data-act]');
  if (el && A[el.dataset.act]) A[el.dataset.act](el);
});
document.addEventListener('input', function (e) {
  if (e.target.id === 'f-q') { S.q = e.target.value; S.shown = 50; renderTxList(); }
});
document.addEventListener('change', function (e) {
  var id = e.target.id;
  if (id === 'f-month') { S.month = e.target.value; S.shown = 50; renderTxList(); }
  else if (id === 'f-rev') { S.rev = e.target.value; S.shown = 50; renderTxList(); }
  else if (id === 'f-cat') { S.cat = e.target.value; S.shown = 50; renderTxList(); }
  else if (id === 'f-ecat') { var w = $('#f-newwrap'); w.hidden = e.target.value !== '__new__'; if (!w.hidden) $('#f-ecatnew').focus(); }
  else if (id === 'f-file') { var f = e.target.files; handleFiles(f); e.target.value = ''; }
});

// ───────── start ─────────
migrateLegacy();
if ('serviceWorker' in navigator) {
  window.addEventListener('load', function () { navigator.serviceWorker.register('sw.js').catch(function () {}); });
}
window.__fb = { loadProfiles: loadProfiles, activeProfile: activeProfile, W: W, S: S, allBills: allBills, api: api, esc: esc, validUrl: validUrl, render: render, loadData: loadData, spendTable: spendTable, monthlyAvgByCat: monthlyAvgByCat, handleFiles: handleFiles, A: A, pnlFor: pnlFor, pnlCsv: pnlCsv, csvCell: csvCell };
render();
if (cfg()) loadData();
})();
