// Recurring-bill detection, calendar projection and budget suggestions.
// Pure functions (no DOM) so they can be unit-tested in Node.
(function (root) {
'use strict';

var DAY = 86400000;

// Never treated as bills: income, transfers, cash, and everyday spending.
var NON_BILL = {
  'Paychecks': 1, 'Deposits': 1, 'Interest & Rewards': 1, 'Cash Withdrawals': 1, 'Transfers / Payments': 1,
  'Groceries': 1, 'Dining & Restaurants': 1, 'Gas & Fuel': 1, 'General Merchandise': 1,
  'Revenue & Sales': 1, 'Owner Draws / Distributions': 1, 'Meals': 1
};
// Categories where one charge a month is a strong "bill" signal.
var BILL_CATS = {
  'Utilities': 1, 'Insurance': 1, 'Phone': 1, 'Housing / Mortgage': 1, 'Subscriptions & Streaming': 1,
  'Loans': 1, 'Recreation & Fitness': 1, 'Entertainment': 1,
  'Rent': 1, 'Software & Subscriptions': 1, 'Phone & Internet': 1, 'Loan Payments': 1
};
// Restaurants the bank filed under these categories get counted as eating out.
var OTHER_CATS = { 'Other': 1, 'Other Expenses': 1 };
var RESTAURANT = /restaurant|kitchen|grill|pizza|papa john|sushi|thai\b|kyoto|taco|burger|mcdonald|wendy|chick-?fil|canes|chipotle|panera|subway|starbucks|dunkin|dd\/br|coffee|cafe|bistro|bbq|diner|steakhouse|noodle|ramen|\bpho\b|wing|donut|bakery|doordash|grubhub|uber ?eats|culver|five guys|domino|jimmy john|jersey mike|qdoba|sonic|arby|popeye|kfc|panda|ihop|waffle|brew|\bpub\b|tavern|cantina|mexican|chinese|hibachi|teriyaki|sweetgreen|andy's|tst\*|custard|ice cream|smoothie|deli\b/i;

var NOISE = /^(DEBIT|CRD|CARD|ACH|TRAN|PURCHASE|POS|PAYMENT|RECURRING|WITHDRAWAL|TO|FROM|THE|AND|DE|N)$/;
var STATES = /^(AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)$/;

// "DEBIT CARD PURCHASE xxxx4599 SQ *THAI KITCHEN WENTZ MO"  ->  "THAI KITCHEN WENTZ"
function merchantKey(desc) {
  var s = String(desc || '').toUpperCase();
  s = s.replace(/DEBIT CARD PURCHASE|RECURRING DEBIT CARD|POS PURCHASE|DEBIT CRD ACH TRAN|ACH DEBIT/g, ' ');
  s = s.replace(/\b[A-Z]{1,6}\s?\*\s?/g, ' ');            // "SQ *", "TST*", "MDC*"
  var out = [];
  s.split(/\s+/).forEach(function (t) {
    if (!t || /X{2,}/.test(t) || /\d/.test(t)) return;        // masked numbers, store numbers
    t = t.replace(/[^A-Z&'.\-]/g, '');
    if (!t || NOISE.test(t) || STATES.test(t)) return;
    out.push(t);
  });
  var key = out.slice(0, 3).join(' ');
  return key || String(desc || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 12) || 'UNKNOWN';
}
function titleCase(k) {
  return k.toLowerCase().replace(/(^|[\s\-'])([a-z])/g, function (_, a, b) { return a + b.toUpperCase(); });
}

function prevYm(ym) { var i = monthIndex(ym) - 1; var y = Math.floor(i / 12), m = i % 12 + 1; return y + '-' + (m < 10 ? '0' : '') + m; }
// Median gap in days if charges arrive on a steady weekly/biweekly/~monthly cycle, else 0.
function intervalOf(isos) {
  var uniq = isos.filter(function (x, i) { return i === 0 || x !== isos[i - 1]; });
  if (uniq.length < 3) return 0;
  var gaps = [];
  for (var i = 1; i < uniq.length; i++) gaps.push(Math.round((isoToDate(uniq[i]) - isoToDate(uniq[i - 1])) / DAY));
  var med = Math.round(median(gaps));
  var tol = med >= 26 && med <= 35 ? 3 : (med >= 13 && med <= 15) || (med >= 6 && med <= 8) ? 2 : -1;
  if (tol < 0) return 0;
  var ok = gaps.filter(function (g) { return Math.abs(g - med) <= tol; }).length;
  return ok / gaps.length >= 0.6 ? med : 0;
}
function median(a) {
  var s = a.slice().sort(function (x, y) { return x - y; }), n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}
function monthIndex(ym) { var p = ym.split('-'); return (+p[0]) * 12 + (+p[1]) - 1; }
function localIso(d) {
  var m = d.getMonth() + 1, day = d.getDate();
  return d.getFullYear() + '-' + (m < 10 ? '0' : '') + m + '-' + (day < 10 ? '0' : '') + day;
}
function isoToDate(iso) { return new Date(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)); }

// Finds charges that repeat about once a month on about the same day.
function detectRecurring(tx, hidden) {
  var all = tx.filter(function (t) { return t.iso && t.ym; });
  if (!all.length) return [];
  var lastYm = all.reduce(function (m, t) { return t.ym > m ? t.ym : m; }, '0000-00');
  var groups = {};
  all.forEach(function (t) {
    if (t.amount >= 0 || NON_BILL[t.category] || isDining(t)) return;
    var k = merchantKey(t.description);
    (groups[k] = groups[k] || []).push(t);
  });
  var bills = [];
  Object.keys(groups).forEach(function (k) {
    var g = groups[k], seen = {};
    g.forEach(function (t) { seen[t.ym] = 1; });
    var yms = Object.keys(seen).sort();
    if (yms.length < 2) return;
    if (g.length / yms.length > 1.5) return;                       // many visits a month = shopping, not a bill
    var strong = g.some(function (t) { return /RECURRING/i.test(t.description) || BILL_CATS[t.category]; });
    if (!strong && yms.length < 3) return;                         // need a longer pattern without a "bill" signal
    if (monthIndex(lastYm) - monthIndex(yms[yms.length - 1]) > 1) return;   // seems to have stopped
    var days = g.map(function (t) { return +t.iso.slice(8, 10); });
    var med = median(days);
    var dev = Math.max.apply(null, days.map(function (d) { return Math.abs(d - med); }));
    var amts = g.map(function (t) { return -t.amount; });
    var amt = median(amts), lo = Math.min.apply(null, amts), hi = Math.max.apply(null, amts);
    var cats = {}; g.forEach(function (t) { cats[t.category] = (cats[t.category] || 0) + 1; });
    var cat = Object.keys(cats).sort(function (a, b) { return cats[b] - cats[a]; })[0];
    var isos = g.map(function (t) { return t.iso; }).sort();
    var bill = {
      key: k, label: titleCase(k), category: cat, day: Math.round(med), amount: amt, min: lo, max: hi,
      variable: amt > 0 && (hi - lo) / amt > 0.15, count: g.length, months: yms.length, lastIso: isos[isos.length - 1]
    };
    if (dev > 5) {
      // Not the same day each month; maybe a fixed cycle (e.g. every 28 days).
      var iv = strong ? intervalOf(isos) : 0;
      if (!iv) return;
      bill.every = iv; bill.anchor = isos[isos.length - 1]; bill.day = +bill.anchor.slice(8, 10);
    }
    bills.push(bill);
  });
  // A mortgage/rent payment seen only once is still almost certainly monthly.
  var have = {}; bills.forEach(function (b) { have[b.key] = 1; });
  var singles = {};
  all.forEach(function (t) {
    if (t.amount >= 0 || t.category !== 'Housing / Mortgage') return;
    var k = merchantKey(t.description);
    if (have[k] || t.ym < prevYm(lastYm)) return;
    (singles[k] = singles[k] || []).push(t);
  });
  Object.keys(singles).forEach(function (k) {
    var g = singles[k]; if (g.length !== 1) return;
    var t = g[0];
    bills.push({ key: k, label: titleCase(k), category: t.category, day: +t.iso.slice(8, 10), amount: -t.amount, min: -t.amount, max: -t.amount,
                 variable: false, count: 1, months: 1, lastIso: t.iso, assumed: true });
  });
  if (hidden && hidden.length) {
    var hide = {}; hidden.forEach(function (h) { hide[h] = 1; });
    bills = bills.filter(function (b) { return !hide[b.key]; });
  }
  return bills.sort(function (a, b) { return b.amount - a.amount; });
}

// Every expected charge with from <= date < to.
function projectBills(bills, from, to) {
  var out = [];
  var y = from.getFullYear(), m = from.getMonth();
  while (new Date(y, m, 1) < to) {
    var dim = new Date(y, m + 1, 0).getDate();
    bills.forEach(function (b) {
      if (b.every) return;
      var d = new Date(y, m, Math.min(b.day, dim));
      if (d >= from && d < to) out.push({ date: d, iso: localIso(d), bill: b });
    });
    m++; if (m > 11) { m = 0; y++; }
  }
  bills.forEach(function (b) {
    if (!b.every) return;
    var a = isoToDate(b.anchor);
    var n = Math.max(0, Math.ceil((from - a) / DAY / b.every));
    for (var d = new Date(a.getFullYear(), a.getMonth(), a.getDate() + n * b.every); d < to; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + b.every)) {
      if (d >= from) out.push({ date: d, iso: localIso(d), bill: b });
    }
  });
  return out.sort(function (a, b) { return a.date - b.date || b.bill.amount - a.bill.amount; });
}

function isDining(t) {
  return t.category === 'Dining & Restaurants' || (!!OTHER_CATS[t.category] && RESTAURANT.test(t.description));
}

// Restaurants hiding in "Other" — offered to the user to move.
function diningCandidates(tx) {
  var byKey = {};
  tx.forEach(function (t) {
    if (t.amount >= 0 || !OTHER_CATS[t.category] || !RESTAURANT.test(t.description)) return;
    var k = merchantKey(t.description);
    var g = byKey[k] = byKey[k] || { key: k, label: titleCase(k), count: 0, total: 0, descriptions: {} };
    g.count++; g.total += -t.amount; g.descriptions[t.description] = 1;
  });
  return Object.keys(byKey).map(function (k) {
    var g = byKey[k]; g.descriptions = Object.keys(g.descriptions); return g;
  }).sort(function (a, b) { return b.total - a.total; });
}

// Suggested spending for the next 1..4 weeks.
// o: { today:Date, mealsPerWeek:number, include:fn(category)->bool, incomeMonthly:number, weeks:[..] }
function buildBudget(tx, bills, o) {
  var dated = tx.filter(function (t) { return t.iso; });
  if (!dated.length) return null;
  var first = dated.reduce(function (m, t) { return t.iso < m ? t.iso : m; }, '9999');
  var last = dated.reduce(function (m, t) { return t.iso > m ? t.iso : m; }, '0000');
  var weeks = Math.max(1, Math.round((isoToDate(last) - isoToDate(first)) / DAY + 1) / 7);
  var billKeys = {}; bills.forEach(function (b) { billKeys[b.key] = 1; });

  var tot = { dining: 0, groceries: 0, gas: 0, other: 0 }, visits = 0, visitSum = 0;
  dated.forEach(function (t) {
    var spend = -t.amount;
    if (isDining(t)) {
      tot.dining += spend;
      if (spend >= 8) { visits++; visitSum += spend; }
    } else if (!o.include(t.category)) { return; }
    else if (t.category === 'Groceries') tot.groceries += spend;
    else if (t.category === 'Gas & Fuel') tot.gas += spend;
    else if (billKeys[merchantKey(t.description)]) return;          // bills come from the calendar instead
    else tot.other += spend;
  });
  var weekly = {};
  Object.keys(tot).forEach(function (k) { weekly[k] = Math.max(0, tot[k] / weeks); });
  var avgVisit = visits ? visitSum / visits : 0;
  var visitsPerWeek = visits / weeks;
  var meals = Math.max(0, o.mealsPerWeek);
  var goalWeekly = visits ? Math.min(weekly.dining, meals * avgVisit) : weekly.dining;
  var incomeWeekly = (o.incomeMonthly || 0) * 12 / 52;

  var rows = (o.weeks || [1, 2, 3, 4]).map(function (w) {
    var to = new Date(o.today.getFullYear(), o.today.getMonth(), o.today.getDate() + 7 * w);
    var due = projectBills(bills, o.today, to);
    var billTotal = due.reduce(function (s, x) { return s + x.bill.amount; }, 0);
    var base = billTotal + (weekly.groceries + weekly.gas + weekly.other) * w;
    var r = {
      weeks: w, bills: billTotal, billCount: due.length,
      groceries: weekly.groceries * w, gas: weekly.gas * w, other: weekly.other * w,
      dining: goalWeekly * w, diningNow: weekly.dining * w
    };
    r.total = base + r.dining; r.totalNow = base + r.diningNow; r.savings = r.totalNow - r.total;
    r.income = incomeWeekly * w; r.left = incomeWeekly ? r.income - r.total : null;
    return r;
  });
  return { weeksOfHistory: weeks, first: first, last: last, weekly: weekly, avgVisit: avgVisit,
           visitsPerWeek: visitsPerWeek, goalWeekly: goalWeekly, rows: rows };
}

root.FBForecast = {
  merchantKey: merchantKey, detectRecurring: detectRecurring, projectBills: projectBills,
  buildBudget: buildBudget, diningCandidates: diningCandidates, isDining: isDining, localIso: localIso, isoToDate: isoToDate
};
})(typeof window !== 'undefined' ? window : globalThis);
