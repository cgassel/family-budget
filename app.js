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
  cmp: null, busy: false, offline: false, syncedAt: null, error: ''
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
function cfg() {
  var u = lsGet(LS.url), p = lsGet(LS.pass);
  return u && p ? { url: u, pass: p } : null;
}
function api(action, payload, override) {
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
  S.busy = true; S.error = '';
  if (!silent) renderBanner();
  return api('getDashboardData').then(function (d) {
    S.tx = d.transactions || []; S.cats = d.categories || []; S.settings = d.settings || {};
    S.offline = false; S.syncedAt = Date.now();
    lsSet(LS.cache, JSON.stringify({ at: S.syncedAt, tx: S.tx, cats: S.cats, settings: S.settings }));
  }).catch(function (e) {
    if (e.code === 'network') {
      var c = null; try { c = JSON.parse(lsGet(LS.cache) || 'null'); } catch (x) {}
      if (c) { S.tx = c.tx; S.cats = c.cats; S.settings = c.settings; S.syncedAt = c.at; S.offline = true; return; }
    }
    S.error = e.message || ERR.server_error;
    if (e.code === 'unauthorized' || e.code === 'not_configured') { lsDel(LS.pass); }
  }).then(function () { S.busy = false; render(); });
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
var TABS = [['overview', 'Overview'], ['transactions', 'Transactions'], ['compare', 'Compare'], ['categories', 'Categories'], ['plan', 'Plan']];

function render() {
  var app = $('#app');
  if (!cfg()) { app.innerHTML = loginHTML(); return; }
  app.innerHTML =
    '<header class="top"><h1>Family Budget</h1><div>' +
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
  else if (S.busy) h = '<div class="banner">Syncing…</div>';
  else if (S.offline) h = '<div class="banner">Offline — showing data saved ' + esc(new Date(S.syncedAt).toLocaleString()) + '. Editing is disabled.</div>';
  b.innerHTML = h;
}

function loginHTML() {
  return '<div class="login"><h1>Family Budget</h1><p class="muted">Connect to your Google Sheet. You only do this once per phone.</p>' +
    (S.error ? '<div class="err-text">' + esc(S.error) + '</div>' : '') +
    '<label for="f-url">Web app URL (ends in /exec)</label>' +
    '<input id="f-url" type="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://script.google.com/macros/s/…/exec" value="' + esc(lsGet(LS.url) || '') + '">' +
    '<label for="f-pass">Passcode</label>' +
    '<input id="f-pass" type="password" autocomplete="current-password">' +
    '<button class="btn" data-act="connect">Connect</button></div>';
}

function renderView() {
  var v = $('#view'); if (!v) return;
  var fn = { overview: viewOverview, transactions: viewTransactions, compare: viewCompare, categories: viewCategories, plan: viewPlan }[S.tab];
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
  return promise.then(function (r) { if (okMsg) toast(okMsg(r)); return loadData(true); }).catch(function (e) {
    toast(e.message || ERR.server_error);
    if (e.code === 'stale_row') return loadData(true);
  });
}

// ───────── actions ─────────
var A = {
  tab: function (el) { S.tab = el.dataset.v; window.scrollTo(0, 0); render(); },
  period: function (el) { S.period = el.dataset.v; renderView(); },
  cmp: function (el) { S.cmp = el.dataset.v; renderView(); },
  sync: function () { loadData(); },
  more: function () { S.shown += 50; renderTxList(); },
  closesheet: closeSheet,
  edit: function (el) { openEdit(+el.dataset.row); },

  connect: function () {
    var url = $('#f-url').value.trim(), pass = $('#f-pass').value;
    if (!validUrl(url)) { S.error = 'That doesn’t look like a Web app URL (https://script.google.com/macros/s/…/exec).'; render(); return; }
    if (!pass) { S.error = 'Enter your passcode.'; render(); return; }
    S.error = ''; $('#app').innerHTML = '<div class="login"><h1>Connecting…</h1></div>';
    api('ping', {}, { url: url, pass: pass }).then(function () {
      lsSet(LS.url, url); lsSet(LS.pass, pass); return loadData();
    }).catch(function (e) { S.error = e.message || ERR.server_error; lsSet(LS.url, url); render(); });
  },

  settings: function () {
    openSheet('<h3>Settings</h3><p class="muted small">Connected to your Google Sheet.</p>' +
      '<button class="btn alt" data-act="signout">Sign out of this phone</button>' +
      '<p class="muted small">Signing out removes the passcode and saved data from this phone.</p>' +
      '<button class="btn alt" data-act="closesheet">Close</button>');
  },
  signout: function () { lsDel(LS.pass); lsDel(LS.cache); S.tx = []; S.cats = []; S.settings = {}; S.error = ''; closeSheet(); render(); },

  import: function () { if (needOnline()) $('#f-file').click(); },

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
if ('serviceWorker' in navigator) {
  window.addEventListener('load', function () { navigator.serviceWorker.register('sw.js').catch(function () {}); });
}
window.__fb = { S: S, api: api, esc: esc, validUrl: validUrl, render: render, loadData: loadData, spendTable: spendTable, monthlyAvgByCat: monthlyAvgByCat, handleFiles: handleFiles, A: A };
render();
if (cfg()) loadData();
})();
