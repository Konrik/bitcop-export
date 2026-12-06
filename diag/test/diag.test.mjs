// Проверка диагностического userscript на странице-заглушке, похожей на панель Bitcop.
// Все данные здесь выдуманы. Запуск: node diag/test/diag.test.mjs [папка-для-скриншотов]
import { createRequire } from 'node:module';
import { readFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';

const here = path.dirname(fileURLToPath(import.meta.url));
// Playwright: локальный пакет или установленный глобально
const { chromium } = createRequire(import.meta.url)('playwright');
const SCRIPT = readFileSync(path.join(here, '..', 'bitcop-diag.user.js'), 'utf8');
const shotsDir = process.argv[2] || path.join(here, 'out');
mkdirSync(shotsDir, { recursive: true });

const SECRET = 'SESSIONTOKEN0123456789abcdefXYZ';
const APIKEY = 'testapikey-0f9e8d7c6b5a';
const EMAIL = 'ivan.petrov@studio.example';
const NAME = 'Ферапонт';
const TITLES = Array.from({ length: 30 }, (_, i) => `ПроектНомер${i} — монтаж ${i}`);
const PROG_TIMES = [3600, 1800, 1200, 600, 300];         // секунды по «программам» в ответе панели
const MONTH_PRODUCTIVE = PROG_TIMES.reduce((a, b) => a + b); // 7500

const PANEL_HTML = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8">
<meta name="csrf-token" content="${SECRET}">
<style>body{font-family:Arial;margin:0} .navbar{background:#333;color:#fff;padding:8px} .navbar a{color:#fff;margin-right:12px}
 .content{padding:16px} th,td{border:1px solid #ccc;padding:4px}</style></head>
<body>
<div class="navbar"><div class="navbar-inner"><ul class="nav">
  <li><a href="/reports#?report=productivityprograms">Программы</a></li>
  <li><a href="/reports#?report=chronometry">Хронометраж</a></li>
  <li><a href="/settings">Настройки</a></li></ul>
  <span class="user-name">${NAME}</span> <a class="account" href="/account/profile">${EMAIL}</a></div></div>
<div class="content" id="content">
  <h3>Отчёт «Программы»</h3>
  <form id="filter"><input name="begin" value="01.10.2026"><input name="end" value="31.10.2026">
    <select name="employeeId"><option>${NAME}</option><option>Другой Человек</option></select>
    <input type="hidden" name="__RequestVerificationToken" value="${SECRET}">
    <button type="button" id="build">Построить</button></form>
  <table id="grid"><thead><tr><th>Программа</th><th>Время</th></tr></thead><tbody></tbody></table>
</div>
<script>var basePath = ''; var reportConfig = { url: '/Reports/GetProductivityPrograms' };</script>
<script>
  function load() {
    var x = new XMLHttpRequest();
    x.open('GET', '/Reports/GetProductivityPrograms?begin=20261001&end=20261101&employeeId=7&token=${SECRET}&who=${encodeURIComponent(EMAIL)}');
    x.setRequestHeader('X-Requested-With', 'XMLHttpRequest');
    x.setRequestHeader('Authorization', 'Bearer ${SECRET}');
    x.onreadystatechange = function () {
      if (x.readyState === 4) {
        var d = JSON.parse(x.responseText), tb = document.querySelector('#grid tbody');
        d.items.forEach(function (it) { var tr = document.createElement('tr'); tr.innerHTML = '<td>' + it.name + '</td><td>' + it.time + '</td>'; tb.appendChild(tr); });
      }
    };
    x.send();
    fetch('/Chronometry/Day', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF': '${SECRET}' },
      body: JSON.stringify({ date: '2026-10-23', userId: 7, comment: 'личный текст', __RequestVerificationToken: '${SECRET}' }) });
    location.hash = '?report=productivityprograms&begin=20261001&employee=7';
  }
  document.getElementById('build').onclick = load;
</script></body></html>`;

const programsJson = () => JSON.stringify({
  status: 'success', owner: EMAIL, employee: NAME,
  items: PROG_TIMES.map((t, i) => ({ id: i + 1, name: `prog${i}.exe`, productiveTime: t, time: `${String(Math.floor(t / 3600)).padStart(2, '0')}:${String(t % 3600 / 60).padStart(2, '0')}:00` })),
  windows: TITLES.map((t, i) => ({ title: t, seconds: 60 * (i + 1) })),
});
const chronoHtml = () => `<table><tr><th>Окно</th><th>Длительность</th></tr>` +
  TITLES.slice(0, 5).map((t, i) => `<tr><td>${t}</td><td>00:${String(10 + i).padStart(2, '0')}:00</td></tr>`).join('') + `</table>`;

// «API» на :4443 (без CORS-заголовков, как предполагаем у Bitcop)
function apiAnswer(url) {
  const u = new URL(url);
  const key = u.searchParams.get('apikey');
  if (!key) return { status: 401, body: JSON.stringify({ status: 'error', message: 'apikey required' }) };
  if (key !== APIKEY) return { status: 403, body: JSON.stringify({ status: 'error' }) };
  const p = u.pathname.replace('/api/v1/', '');
  if (p === 'employees') return { status: 200, body: JSON.stringify({ status: 'success', items: [{ id: 7, firstName: NAME, lastName: 'PC-1', email: EMAIL, active: true, timeZone: 'Europe/Volgograd' }] }) };
  if (p === 'productivity') {
    const month = u.searchParams.get('begin').endsWith('01') && u.searchParams.get('end').endsWith('01');
    return { status: 200, body: JSON.stringify({ status: 'success', items: [{ id: 7, totalTime: month ? 9000 : 3100, productiveTime: month ? MONTH_PRODUCTIVE : 3000, neutralTime: 1500, unproductiveTime: 0 }] }) };
  }
  if (p === 'programs') return { status: 200, body: JSON.stringify({ status: 'success', items: PROG_TIMES.map((t, i) => ({ id: i + 1, name: `prog${i}`, totalTime: t, productiveTime: t })) }) };
  if (p === 'chronometry') return { status: 200, body: JSON.stringify({ status: 'success', data: [{ user: { id: 7 }, items: [{ begin: 'x', end: 'y', items: TITLES.slice(0, 5).map((t, i) => ({ program: 'Resolve', title: t, duration: 600 + 60 * i })) }] }] }) };
  return { status: 404, body: '{}' };
}

const GM_SHIM = `
  window.__BITCOP_DIAG_TEST__ = true;
  (function(){
    const store = {};
    window.GM_getValue = (k, d) => (k in store ? JSON.parse(store[k]) : d);
    window.GM_setValue = (k, v) => { store[k] = JSON.stringify(v); };
    window.GM_deleteValue = k => { delete store[k]; };
    window.GM_setClipboard = t => { window.__clip = t; };
    window.GM_info = { scriptHandler: 'Tampermonkey', version: '5.x-test', sandboxMode: 'js' };
    window.GM_xmlhttpRequest = o => { window.__gmFetch(o.url).then(r => o.onload({ status: r.status, responseText: r.body, responseHeaders: 'content-type: application/json\\r\\nserver: Microsoft-IIS/10.0' })); };
  })();
`;

async function run(variant) {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, timezoneId: 'Asia/Yekaterinburg' });
  const page = await ctx.newPage();
  const consoleLines = [];
  page.on('console', m => consoleLines.push(m.text()));
  page.on('pageerror', e => consoleLines.push('PAGEERROR ' + e.message));
  await page.exposeFunction('__gmFetch', async url => apiAnswer(url));
  await page.route('https://studio.bitcop.ru:4443/**', r => { const a = apiAnswer(r.request().url()); r.fulfill({ status: a.status, contentType: 'application/json', body: a.body }); });
  await page.route('https://studio.bitcop.ru/**', r => {
    const u = new URL(r.request().url());
    if (u.pathname === '/reports' || u.pathname === '/') return r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', headers: { 'x-aspnetmvc-version': '4.0', server: 'Microsoft-IIS/10.0' }, body: PANEL_HTML });
    if (u.pathname === '/Reports/GetProductivityPrograms') return r.fulfill({ status: 200, contentType: 'application/json', body: programsJson() });
    if (u.pathname === '/Chronometry/Day') return r.fulfill({ status: 200, contentType: 'text/html', body: chronoHtml() });
    return r.fulfill({ status: 404, body: 'nf' });
  });
  const unsafe = variant === 'script-tag' ? 'window.unsafeWindow = new Proxy(window, {});' : '';
  await page.addInitScript(GM_SHIM + unsafe + '\n' + SCRIPT);
  await page.goto('https://studio.bitcop.ru/reports');

  // Метка, построение отчёта, осмотр страницы
  await page.click('#bitcop-diag-host .badge');
  await page.click('#bitcop-diag-host button[data-tag="Программы"]');
  await page.click('#build');
  await page.waitForFunction(() => window.__bitcopDiag.state.captures.length >= 2);
  await page.waitForTimeout(400);
  await page.click('#bitcop-diag-host #inspect');
  await page.waitForFunction(() => window.__bitcopDiag.state.pageInfo);

  // API: ключ в поле, проверка
  await page.fill('#bitcop-diag-host #key', APIKEY);
  await page.fill('#bitcop-diag-host #month', '2026-10');
  await page.click('#bitcop-diag-host #api');
  await page.waitForFunction(() => window.__bitcopDiag.state.api && window.__bitcopDiag.state.api.refs, null, { timeout: 30000 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(shotsDir, `diag-panel-${variant}.png`) });

  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#bitcop-diag-host #save')]);
  const reportText = readFileSync(await dl.path(), 'utf8');
  const [dl2] = await Promise.all([page.waitForEvent('download'), page.click('#bitcop-diag-host #savehtml')]);
  const htmlText = readFileSync(await dl2.path(), 'utf8');
  const keyField = await page.inputValue('#bitcop-diag-host #key');
  await browser.close();

  const rep = JSON.parse(reportText);
  globalThis.__lastReport = JSON.stringify({ endpoints: rep.endpoints, numberMatches: rep.numberMatches, hook: rep.hook, api: rep.api.steps.map(s => s.name + ' ' + (s.ok ?? s.status)) }, null, 1);
  // ── приватность
  for (const [what, s] of [['отчёт', reportText], ['страница', htmlText]]) {
    assert(!s.includes(SECRET), `${what}: токен сессии утёк`);
    assert(!s.includes(APIKEY), `${what}: API-ключ утёк`);
    assert(!s.includes(EMAIL), `${what}: почта утекла`);
    assert(!s.includes(NAME), `${what}: имя утекло`);
    assert(!s.includes('ПроектНомер'), `${what}: заголовок окна утёк`);
    assert(!s.includes('личный текст'), `${what}: текст из тела запроса утёк`);
  }
  assert.equal(keyField, '', 'поле ключа должно очищаться');
  assert(!consoleLines.join('\n').includes(APIKEY), 'ключ в консоли');

  // ── перехват
  assert(rep.hook.some(h => (variant === 'script-tag' ? /script/ : /прямо/).test(h)), 'способ перехвата: ' + rep.hook);
  const ep = rep.endpoints['GET /Reports/GetProductivityPrograms'];
  assert(ep, 'XHR панели не записан: ' + Object.keys(rep.endpoints));
  assert.deepEqual(ep.tags, ['Программы']);
  const xhr = rep.captures.find(c => c.path === '/Reports/GetProductivityPrograms');
  assert.equal(xhr.params.token, '***');
  assert.equal(xhr.params.begin, '20261001');
  assert.equal(xhr.reqHeaders.Authorization, 'Bearer ***');
  assert.equal(xhr.response.paths['$.items[].productiveTime'].sum, MONTH_PRODUCTIVE);
  assert.equal(xhr.response.paths['$.items[].time'].durSum, MONTH_PRODUCTIVE);
  assert.equal(xhr.response.paths['$.windows[].title'].distinct, TITLES.length);
  assert.deepEqual(xhr.response.paths['$.status'].samples, ['success'], 'служебное значение status видно');
  assert(rep.titleLike.some(t => t.path === '$.windows[].title'), 'не найдены поля, похожие на заголовки окон');
  const post = rep.captures.find(c => c.path === '/Chronometry/Day');
  assert.equal(post.via, 'fetch');
  assert.equal(post.method, 'POST');
  assert.equal(post.reqBody.fields.__RequestVerificationToken, '***');
  assert.equal(post.reqBody.fields.date, '2026-10-23');
  assert.equal(post.response.kind, 'html');
  assert.equal(post.response.html.durationSum, (10 + 11 + 12 + 13 + 14) * 60);
  assert.deepEqual(post.response.html.headers, ['Окно', 'Длительность']);
  assert(rep.pages.some(p => p.how === 'hashchange' && p.url.includes('report=productivityprograms')), 'смена маршрута не записана');

  // ── страница
  const pi = rep.pageInfo;
  assert.equal(pi.csp.headers['x-aspnetmvc-version'], '4.0');
  assert.equal(pi.capabilities.shadowDom, true);
  assert.equal(pi.capabilities.shadowStyle, true);
  assert.equal(pi.capabilities.indexedDB, 'работает');
  assert.equal(pi.capabilities.computerTimeZone, 'Asia/Yekaterinburg');
  assert(pi.links.some(l => l.text === 'Хронометраж' && l.href.includes('report=chronometry')), 'меню не найдено');
  assert(pi.scripts.endpoints['/Reports/GetProductivityPrograms'], 'адрес из скрипта страницы не найден');
  assert(pi.probe.globals.some(g => g.startsWith('reportConfig')), 'глобальные имена страницы');
  assert(htmlText.includes('Хронометраж') && htmlText.includes('Построить'), 'текст интерфейса должен остаться в копии страницы');

  // ── API
  const api = rep.api;
  const corsNoKey = api.steps.find(s => s.name === 'fetch со страницы, без ключа');
  // Playwright отдаёт подменённые ответы в обход CORS, поэтому здесь проверяем только, что шаг записан.
  assert(corsNoKey && (corsNoKey.ok ? corsNoKey.status === 401 : corsNoKey.error), 'шаг CORS не записан');
  assert.equal(api.steps.find(s => s.name === 'GET /employees').count, 1);
  assert.equal(api.refs['месяц: /productivity productiveTime'], MONTH_PRODUCTIVE);
  assert.equal(api.refs['день: /chronometry сумма duration'], 600 + 660 + 720 + 780 + 840);
  assert(rep.numberMatches.some(m => m.ref === 'месяц: /productivity productiveTime' && m.path === '$.items[].productiveTime' && m.what === 'сумма'),
    'сверка чисел панели и API не нашла совпадение');
  assert(!consoleLines.some(l => l.startsWith('PAGEERROR')), 'ошибки на странице: ' + consoleLines.join('\n'));
  return { variant, captures: rep.captures.length, endpoints: Object.keys(rep.endpoints).length, matches: rep.numberMatches.length, reportBytes: reportText.length, htmlBytes: htmlText.length };
}

for (const v of ['direct', 'script-tag']) console.log('OK', JSON.stringify(await run(v)));
if (process.env.SHOW) console.log(globalThis.__lastReport);
