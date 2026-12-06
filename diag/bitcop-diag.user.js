// ==UserScript==
// @name         Bitcop: диагностика для «Отчёта по проектам» (этап 0)
// @namespace    https://github.com/konrik/bitcop-export
// @version      0.1.0
// @description  Только смотрит: какие запросы делает панель Bitcop и как устроена страница. Ничего не меняет в Bitcop и никуда не отправляет. Результат — файл, который вы сохраняете сами.
// @match        https://*.bitcop.ru/*
// @exclude      https://bitcop.ru/*
// @exclude      https://www.bitcop.ru/*
// @run-at       document-start
// @noframes
// @sandbox      JavaScript
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_setClipboard
// @grant        GM_info
// @grant        unsafeWindow
// @connect      bitcop.ru
// ==/UserScript==

/*
 * Что делает этот скрипт (этап 0, разведка):
 *  1. Записывает, какие запросы делает сама панель (адрес, метод, параметры, СТРУКТУРА ответа).
 *     Значения строк (имена, заголовки окон, почта) по умолчанию НЕ сохраняются — только их длина
 *     и количество разных значений. Числа (секунды, id) сохраняются: по ним сверяем панель с API.
 *  2. Смотрит устройство страницы: библиотеки, меню, CSP, работают ли Shadow DOM, IndexedDB, буфер.
 *  3. По желанию проверяет API на порту 4443: виден ли он странице (CORS) и совпадают ли цифры.
 *     Ключ вводится в поле со звёздочками, хранится только в памяти до конца проверки,
 *     в отчёт, консоль и ошибки не попадает.
 *
 * Cookie, токены, пароли, заголовки авторизации скрипт не читает и не сохраняет.
 * Отчёт сохраняется файлом на вашем компьютере; перед отправкой его можно открыть и посмотреть.
 */
(function () {
  'use strict';

  if (location.port && location.port !== '443') return; // не трогаем API на :4443 и прочие порты
  const VERSION = '0.1.0';
  const STORE = 'bitcopDiag.v1';
  const MAX_CAPTURES = 400;
  const PAGE_W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const ACCOUNT = location.hostname.split('.')[0];
  // Свои запросы делаем исходным fetch, чтобы они не попадали в список запросов панели.
  const nativeFetch = window.fetch.bind(window);

  // ───────────────────────────── хранилище ─────────────────────────────

  const gmGet = (k, d) => { try { return typeof GM_getValue === 'function' ? GM_getValue(k, d) : d; } catch (e) { return d; } };
  const gmSet = (k, v) => { try { if (typeof GM_setValue === 'function') GM_setValue(k, v); } catch (e) { /* нет места */ } };

  const state = Object.assign({
    started: new Date().toISOString(),
    captures: [],       // запросы панели (обезличенные)
    pages: [],          // загрузки страниц и смены маршрута
    pageInfo: null,     // устройство страницы
    api: null,          // проверка API
    hook: [],           // как удалось перехватить запросы
    tag: '',            // метка, которую пользователь поставил перед открытием отчёта
    samples: false,     // разрешены ли образцы текста
  }, gmGet(STORE, {}));
  state.hook = [];
  let saveTimer = 0;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (state.captures.length > MAX_CAPTURES) state.captures = state.captures.slice(-MAX_CAPTURES);
      gmSet(STORE, state);
      ui.refresh();
    }, 300);
  }

  // ───────────────────────────── обезличивание ─────────────────────────────

  const SECRET_NAME = /key|token|auth|sess|sid$|^sid|csrf|xsrf|verif|sig|pass|pwd|secret|ticket|cookie|bearer|jwt|hash|code/i;
  const SAFE_HEADERS = /^(content-type|accept|x-requested-with|content-length|cache-control|pragma)$/i;
  const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]+/g;
  const LONG_OPAQUE = /^[A-Za-z0-9+/=_-]{24,}$/;

  function maskValue(name, v) {
    v = String(v ?? '');
    if (SECRET_NAME.test(name)) return v ? '***' : '';
    if (EMAIL.test(v)) { EMAIL.lastIndex = 0; return v.replace(EMAIL, '***@***'); }
    EMAIL.lastIndex = 0;
    if (LONG_OPAQUE.test(v)) return `<${v.length} симв.>`;
    if (/^\d{1,4}([-.:/T]\d{1,6})*Z?$/.test(v) || /^-?\d+(\.\d+)?$/.test(v)) return v; // даты, числа
    if (/^(true|false|null|undefined)$/i.test(v)) return v;
    if (v.length <= 40 && /^[\w.\-]+$/.test(v) && !/[А-яЁё]/.test(v)) return v; // служебные слова
    return `<текст ${v.length} симв.>`;
  }

  function maskParams(sp) {
    const out = {};
    for (const [k, v] of sp) out[k] = maskValue(k, v);
    return out;
  }

  // Адрес без секретов: путь целиком (кроме почты), параметры — через maskValue.
  function safeUrl(raw) {
    try {
      const u = new URL(raw, location.href);
      const path = u.pathname.split('/').map(seg => {
        const s = decodeURIComponent(seg);
        if (EMAIL.test(s)) { EMAIL.lastIndex = 0; return '***@***'; }
        EMAIL.lastIndex = 0;
        if (LONG_OPAQUE.test(s)) return `<${s.length} симв.>`;
        return seg;
      }).join('/');
      let hash = '';
      let hashParams = null;
      if (u.hash) {
        const h = u.hash.slice(1);
        const qi = h.indexOf('?');
        const route = qi >= 0 ? h.slice(0, qi) : (h.includes('=') ? '' : h);
        const q = qi >= 0 ? h.slice(qi + 1) : (h.includes('=') ? h : '');
        hashParams = q ? maskParams(new URLSearchParams(q)) : null;
        hash = '#' + route + (q ? '?' + new URLSearchParams(hashParams).toString() : '');
      }
      return {
        origin: u.origin === location.origin ? 'same' : u.origin,
        path,
        params: maskParams(u.searchParams),
        hash,
        hashParams,
        full: (u.origin === location.origin ? '' : u.origin) + path +
          (u.search ? '?' + new URLSearchParams(maskParams(u.searchParams)).toString() : '') + hash,
      };
    } catch (e) {
      return { full: '<не разобран>' };
    }
  }

  // ───────────────────────────── разбор ответов ─────────────────────────────

  // Длительность из строки: «12:34:56», «3 ч 15 мин», «1 ч», «45 мин», «00:05».
  function durationSeconds(s) {
    let m = /^\s*(\d{1,4}):(\d{2})(?::(\d{2}))?\s*$/.exec(s);
    if (m) return m[3] !== undefined ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) : (+m[1]) * 3600 + (+m[2]) * 60;
    m = /^\s*(?:(\d+)\s*ч\.?)?\s*(?:(\d+)\s*мин\.?)?\s*(?:(\d+)\s*сек\.?)?\s*$/i.exec(s);
    if (m && (m[1] || m[2] || m[3])) return (+(m[1] || 0)) * 3600 + (+(m[2] || 0)) * 60 + (+(m[3] || 0));
    return null;
  }

  function strKind(s) {
    if (s === '') return 'пусто';
    if (/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(s)) return 'дата/время ISO';
    if (/^\/Date\(-?\d+([+-]\d{4})?\)\/$/.test(s)) return 'дата /Date()/ (ASP.NET)';
    if (/^\d{8}(T\d{6})?$/.test(s)) return 'дата ГГГГММДД';
    if (/^\d{2}\.\d{2}\.\d{4}( \d{1,2}:\d{2}(:\d{2})?)?$/.test(s)) return 'дата ДД.ММ.ГГГГ';
    if (durationSeconds(s) !== null) return 'длительность';
    if (/^-?\d+([.,]\d+)?$/.test(s)) return 'число строкой';
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(s)) return 'guid';
    EMAIL.lastIndex = 0;
    if (EMAIL.test(s)) { EMAIL.lastIndex = 0; return 'почта'; }
    if (/^https?:\/\//i.test(s)) return 'адрес';
    if (/^[\w-]+(\.[\w-]+)+$/.test(s) && !/\s/.test(s)) return 'домен/файл';
    if (/\.exe$/i.test(s)) return 'exe';
    if (/[\\/]/.test(s) && /\.\w{2,5}\b/.test(s)) return 'путь к файлу';
    if (/^#[0-9a-f]{3,8}$/i.test(s)) return 'цвет';
    return 'текст';
  }

  // Дешёвый хеш, чтобы считать разные значения, не храня их.
  function h32(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }

  // Статистика по путям JSON: типы, суммы чисел, длины строк, число разных значений.
  function analyzeJson(root, allowSamples) {
    const paths = {};
    const P = p => (paths[p] ||= { n: 0, types: {} });
    let nodes = 0;
    (function walk(v, p, depth) {
      if (++nodes > 400000 || depth > 25) return;
      const st = P(p);
      st.n++;
      const t = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
      st.types[t] = (st.types[t] || 0) + 1;
      if (t === 'array') {
        st.lenMax = Math.max(st.lenMax || 0, v.length);
        st.lenSum = (st.lenSum || 0) + v.length;
        for (const x of v) walk(x, p + '[]', depth + 1);
      } else if (t === 'object') {
        for (const k of Object.keys(v)) walk(v[k], p + '.' + k, depth + 1);
      } else if (t === 'number') {
        st.sum = (st.sum || 0) + v;
        st.min = Math.min(st.min ?? v, v);
        st.max = Math.max(st.max ?? v, v);
        st.values ||= [];
        if (st.values.length < 200 && !st.values.includes(v)) st.values.push(v);
      } else if (t === 'string') {
        st.lenMax = Math.max(st.lenMax || 0, v.length);
        st.lenSum = (st.lenSum || 0) + v.length;
        st._set ||= new Set();
        if (st._set.size < 20000) st._set.add(h32(v));
        st.kinds ||= {};
        const k = strKind(v);
        st.kinds[k] = (st.kinds[k] || 0) + 1;
        const d = k === 'длительность' ? durationSeconds(v) : null;
        if (d !== null) st.durSum = (st.durSum || 0) + d;
        const name = p.split('.').pop();
        // Служебные значения (статусы, типы, имена полей) показываем всегда — в них нет личных данных.
        const safe = /^(status|type|kind|mode|report|group\w*|sort\w*|order\w*|timeZone|format|culture|lang\w*|error\w*|message)$/i.test(name) &&
          v.length <= 60 && k !== 'почта';
        if ((allowSamples || safe) && k !== 'почта') {
          st.samples ||= [];
          const sv = v.length > 80 ? v.slice(0, 80) + '…' : v;
          if (st.samples.length < 6 && !st.samples.includes(sv)) st.samples.push(sv.replace(EMAIL, '***@***'));
        }
      }
    })(root, '$', 0);
    for (const st of Object.values(paths)) {
      if (st._set) { st.distinct = st._set.size; delete st._set; }
      if (st.lenSum !== undefined && st.n) { st.lenAvg = Math.round(st.lenSum / st.n); delete st.lenSum; }
    }
    return { nodes, paths };
  }

  // Схема: ключи и типы; у массивов — длина и схема первого элемента.
  function shape(o, depth = 0) {
    if (depth > 8) return '…';
    if (Array.isArray(o)) return o.length ? [`len=${o.length}`, shape(o[0], depth + 1)] : ['len=0'];
    if (o && typeof o === 'object') {
      const r = {};
      for (const k of Object.keys(o).slice(0, 80)) r[k] = shape(o[k], depth + 1);
      return r;
    }
    return o === null ? 'null' : typeof o;
  }

  // HTML-ответ (частичное представление ASP.NET): таблицы, заголовки колонок, длительности.
  function analyzeHtml(text) {
    const r = { length: text.length };
    try {
      const doc = new DOMParser().parseFromString(text, 'text/html');
      r.tables = doc.querySelectorAll('table').length;
      r.rows = doc.querySelectorAll('tr').length;
      r.cells = doc.querySelectorAll('td').length;
      r.headers = [...doc.querySelectorAll('th')].slice(0, 40).map(th => th.textContent.trim().slice(0, 40));
      let dur = 0, durN = 0;
      for (const td of doc.querySelectorAll('td, span, div')) {
        if (td.children.length) continue;
        const d = durationSeconds(td.textContent);
        if (d !== null) { dur += d; durN++; }
      }
      r.durationCells = durN;
      r.durationSum = dur;
      r.scripts = doc.querySelectorAll('script').length;
      r.dataAttrs = [...new Set([...doc.querySelectorAll('*')].flatMap(e => [...e.attributes].map(a => a.name))
        .filter(n => n.startsWith('data-') || n.startsWith('ng-')))].slice(0, 40);
    } catch (e) { r.error = String(e); }
    return r;
  }

  function analyzeBody(text, contentType) {
    if (text == null) return { kind: 'нет тела' };
    const t = String(text);
    const trimmed = t.trimStart();
    if (/json/i.test(contentType || '') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const j = JSON.parse(trimmed);
        const a = analyzeJson(j, state.samples);
        return { kind: 'json', bytes: t.length, shape: shape(j), ...a };
      } catch (e) { /* не JSON */ }
    }
    if (/html/i.test(contentType || '') || trimmed.startsWith('<')) return { kind: 'html', bytes: t.length, html: analyzeHtml(t) };
    if (/javascript/i.test(contentType || '')) return { kind: 'js', bytes: t.length };
    return { kind: 'текст', bytes: t.length, firstChars: maskValue('x', t.slice(0, 40)) };
  }

  function analyzeRequestBody(body, contentType) {
    if (body == null || body === '') return null;
    if (typeof body !== 'string') return { kind: typeof body };
    const t = body.trim();
    if (t.startsWith('{') || t.startsWith('[')) {
      try {
        const j = JSON.parse(t);
        const flat = {};
        (function walk(v, p) {
          if (v && typeof v === 'object') { for (const k of Object.keys(v)) walk(v[k], p ? p + '.' + k : k); return; }
          flat[p] = maskValue(p.split('.').pop(), v);
        })(j, '');
        return { kind: 'json', fields: flat };
      } catch (e) { /* дальше */ }
    }
    if (/=/.test(t) && !/\s/.test(t.slice(0, 50))) return { kind: 'form', fields: maskParams(new URLSearchParams(t)) };
    return { kind: 'текст', length: t.length };
  }

  // ───────────────────────────── перехват запросов панели ─────────────────────────────

  // Эта функция выполняется в мире страницы. Она ничего не хранит: только пересылает событие.
  // Значения заголовков (кроме типа содержимого) не пересылаются.
  function pageHook(W, safeHeadersSrc) {
    const D = W.document;
    if (D.documentElement && D.documentElement.getAttribute('data-bitcop-diag-hook')) return;
    const SAFE = new RegExp(safeHeadersSrc, 'i');
    const emit = rec => {
      try { D.dispatchEvent(new W.CustomEvent('bitcop-diag', { detail: JSON.stringify(rec) })); } catch (e) { /* */ }
    };
    const MAXBODY = 6 * 1024 * 1024;
    const XHR = W.XMLHttpRequest && W.XMLHttpRequest.prototype;
    if (XHR) {
      const open = XHR.open, send = XHR.send, setH = XHR.setRequestHeader;
      XHR.open = function (method, url) {
        this.__bd = { method: String(method || 'GET').toUpperCase(), url: String(url), headers: {}, t0: 0 };
        return open.apply(this, arguments);
      };
      XHR.setRequestHeader = function (name, value) {
        try {
          if (this.__bd) {
            const n = String(name);
            this.__bd.headers[n] = SAFE.test(n) ? String(value).slice(0, 80)
              : /^authorization$/i.test(n) ? (String(value).split(' ')[0] + ' ***') : '***';
          }
        } catch (e) { /* */ }
        return setH.apply(this, arguments);
      };
      XHR.send = function (body) {
        const bd = this.__bd;
        if (bd) {
          bd.t0 = Date.now();
          bd.reqBody = typeof body === 'string' ? body.slice(0, 20000) : (body == null ? null : '<' + Object.prototype.toString.call(body) + '>');
          bd.withCredentials = !!this.withCredentials;
          const xhr = this;
          xhr.addEventListener('loadend', function () {
            let text = null;
            try {
              if (xhr.responseType === '' || xhr.responseType === 'text') text = xhr.responseText;
              else if (xhr.responseType === 'json') text = JSON.stringify(xhr.response);
              else text = null;
            } catch (e) { /* */ }
            emit({
              via: 'xhr', method: bd.method, url: bd.url, headers: bd.headers, reqBody: bd.reqBody,
              withCredentials: bd.withCredentials, status: xhr.status, ms: Date.now() - bd.t0,
              contentType: (function () { try { return xhr.getResponseHeader('content-type'); } catch (e) { return null; } })(),
              responseType: xhr.responseType || 'text',
              body: text && text.length > MAXBODY ? null : text, bodyLength: text ? text.length : 0,
            });
          });
        }
        return send.apply(this, arguments);
      };
    }
    if (W.fetch) {
      const f = W.fetch;
      W.fetch = function (input, init) {
        const t0 = Date.now();
        let url = '', method = 'GET', headers = {}, reqBody = null, credentials = '';
        try {
          url = typeof input === 'string' ? input : (input && input.url) || String(input);
          method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
          credentials = (init && init.credentials) || (input && input.credentials) || '';
          const hs = new W.Headers((init && init.headers) || (input && input.headers) || {});
          hs.forEach((v, k) => { headers[k] = SAFE.test(k) ? v.slice(0, 80) : /^authorization$/i.test(k) ? v.split(' ')[0] + ' ***' : '***'; });
          if (init && typeof init.body === 'string') reqBody = init.body.slice(0, 20000);
        } catch (e) { /* */ }
        const p = f.apply(this, arguments);
        p.then(res => {
          const ct = res.headers.get('content-type');
          res.clone().text().then(text => emit({
            via: 'fetch', method, url, headers, reqBody, credentials, status: res.status, ms: Date.now() - t0,
            contentType: ct, body: text.length > MAXBODY ? null : text, bodyLength: text.length,
          }), () => emit({ via: 'fetch', method, url, headers, reqBody, credentials, status: res.status, ms: Date.now() - t0, contentType: ct, body: null }));
        }, err => emit({ via: 'fetch', method, url, headers, reqBody, credentials, status: 0, ms: Date.now() - t0, error: String(err && err.name) }));
        return p;
      };
    }
    if (W.WebSocket) {
      const WS = W.WebSocket;
      W.WebSocket = function (url, protocols) {
        emit({ via: 'websocket', method: 'WS', url: String(url), status: 0 });
        return protocols === undefined ? new WS(url) : new WS(url, protocols);
      };
      W.WebSocket.prototype = WS.prototype;
      ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach(k => { W.WebSocket[k] = WS[k]; });
    }
    if (W.EventSource) {
      const ES = W.EventSource;
      W.EventSource = function (url, cfg) { emit({ via: 'eventsource', method: 'SSE', url: String(url), status: 0 }); return new ES(url, cfg); };
      W.EventSource.prototype = ES.prototype;
    }
    // Смена маршрута внутри страницы.
    const route = how => emit({ via: 'route', how, url: W.location.href });
    W.addEventListener('hashchange', () => route('hashchange'));
    W.addEventListener('popstate', () => route('popstate'));
    try {
      ['pushState', 'replaceState'].forEach(fn => {
        const orig = W.history[fn];
        W.history[fn] = function () { const r = orig.apply(this, arguments); route(fn); return r; };
      });
    } catch (e) { /* */ }
    D.documentElement && D.documentElement.setAttribute('data-bitcop-diag-hook', '1');
  }

  // Библиотеки и глобальные имена страницы (в мире страницы, только имена и версии).
  function pageProbe(W) {
    const D = W.document;
    const r = { libs: {}, globals: [], docHandlers: {}, basePath: undefined };
    const g = n => { try { return W[n]; } catch (e) { return undefined; } };
    const $ = g('jQuery');
    if ($) {
      r.libs.jQuery = $.fn && $.fn.jquery;
      r.libs.jQueryUI = $.ui && $.ui.version;
      r.libs.jQueryPlugins = Object.keys($.fn || {}).filter(k => !/^(constructor|init|jquery|length|selector|context)$/.test(k) &&
        !Object.prototype.hasOwnProperty.call(Object.getPrototypeOf($.fn) || {}, k)).slice(0, 400);
      r.libs.ajaxSetup = (function () {
        try { const s = $.ajaxSettings || {}; return { cache: s.cache, timeout: s.timeout, headers: Object.keys(s.headers || {}), contentType: s.contentType }; } catch (e) { return null; }
      })();
      try {
        for (const [name, el] of [['document', D], ['window', W], ['body', D.body]]) {
          const ev = $._data ? $._data(el, 'events') : null;
          if (ev) r.docHandlers[name] = Object.fromEntries(Object.entries(ev).map(([k, v]) => [k, v.length]));
        }
      } catch (e) { /* */ }
      r.libs.signalR = !!($.signalR || $.connection);
    }
    const ver = (n, f) => { try { const v = f(g(n)); if (v) r.libs[n] = v; } catch (e) { /* */ } };
    ver('angular', a => a && a.version && a.version.full);
    ver('ko', k => k && (k.version || 'есть'));
    ver('Vue', v => v && (v.version || 'есть'));
    ver('React', v => v && (v.version || 'есть'));
    ver('kendo', k => k && (k.version || 'есть'));
    ver('Highcharts', h => h && (h.version || 'есть'));
    ver('AmCharts', a => a && 'есть');
    ver('am4core', a => a && 'есть');
    ver('Chart', c => c && (c.version || 'есть'));
    ver('d3', d => d && (d.version || 'есть'));
    ver('moment', m => m && (m.version || 'есть'));
    ver('Backbone', b => b && (b.VERSION || 'есть'));
    ver('_', u => u && (u.VERSION || 'есть'));
    ver('Handlebars', h => h && (h.VERSION || 'есть'));
    ver('require', q => q && 'есть (RequireJS)');
    ver('Modernizr', m => m && (m._version || 'есть'));
    ver('google', gg => gg && gg.visualization && 'Google Charts');
    try {
      r.libs.reactRoot = !!D.querySelector('[data-reactroot]');
      r.libs.ngApp = !!D.querySelector('[ng-app],[data-ng-app],.ng-scope');
      r.libs.koBindings = !!D.querySelector('[data-bind]');
    } catch (e) { /* */ }
    // Глобальные имена, которых нет в чистом окне: здесь обычно настройки приложения.
    try {
      const f = D.createElement('iframe');
      f.style.display = 'none';
      D.documentElement.appendChild(f);
      const clean = new Set(Object.getOwnPropertyNames(f.contentWindow));
      f.remove();
      r.globals = Object.getOwnPropertyNames(W).filter(k => !clean.has(k) && !/^(bitcop|__bd|webkit|on)/i.test(k)).slice(0, 300)
        .map(k => {
          let t; try { t = typeof W[k]; } catch (e) { t = '?'; }
          return k + ':' + t;
        });
    } catch (e) { r.globals = ['<не удалось: ' + e.name + '>']; }
    try { const bp = g('basePath'); r.basePath = typeof bp === 'string' ? bp : typeof bp; } catch (e) { /* */ }
    return r;
  }

  const onPageEvent = ev => {
    let rec;
    try { rec = JSON.parse(ev.detail); } catch (e) { return; }
    if (rec.via === 'route') {
      state.pages.push({ at: new Date().toISOString(), how: rec.how, url: safeUrl(rec.url).full, tag: state.tag });
      if (state.pages.length > 300) state.pages = state.pages.slice(-300);
      save();
      return;
    }
    if (rec.via === 'probe') { probeResult = rec.data; return; }
    const u = safeUrl(rec.url);
    const isStatic = /\.(js|css|png|jpe?g|gif|svg|woff2?|ttf|eot|ico|map)(\?|$)/i.test(u.path || '');
    const cap = {
      at: new Date().toISOString(),
      tag: state.tag,
      route: safeUrl(location.href).full,
      via: rec.via,
      method: rec.method,
      url: u.full,
      origin: u.origin,
      path: u.path,
      params: u.params,
      reqHeaders: rec.headers,
      reqBody: analyzeRequestBody(rec.reqBody, rec.headers && (rec.headers['Content-Type'] || rec.headers['content-type'])),
      withCredentials: rec.withCredentials,
      credentials: rec.credentials,
      status: rec.status,
      ms: rec.ms,
      contentType: rec.contentType,
      error: rec.error,
      response: isStatic ? { kind: 'статический файл', bytes: rec.bodyLength } :
        (rec.body == null ? { kind: rec.bodyLength ? 'слишком большой' : 'нет тела', bytes: rec.bodyLength } : analyzeBody(rec.body, rec.contentType)),
    };
    state.captures.push(cap);
    save();
  };
  document.addEventListener('bitcop-diag', onPageEvent);
  let probeResult = null;

  function installHook() {
    const marker = () => document.documentElement && document.documentElement.getAttribute('data-bitcop-diag-hook') === '1';
    // 1) мы уже в мире страницы
    if (PAGE_W === window) {
      try { pageHook(window, SAFE_HEADERS.source); state.hook.push('прямо (мир страницы)'); } catch (e) { state.hook.push('прямо: ошибка ' + e.name); }
      return;
    }
    // 2) встроенный <script> — честный мир страницы (не сработает при строгом CSP).
    //    В самом начале загрузки <html> ещё может не быть: ждём его (это раньше первых скриптов страницы).
    if (!document.documentElement) {
      const mo = new MutationObserver(() => { if (document.documentElement) { mo.disconnect(); installViaPage(); } });
      mo.observe(document, { childList: true });
      return;
    }
    installViaPage();
  }

  function installViaPage() {
    const marker = () => document.documentElement && document.documentElement.getAttribute('data-bitcop-diag-hook') === '1';
    try {
      const s = document.createElement('script');
      s.textContent = '(' + pageHook.toString() + ')(window, ' + JSON.stringify(SAFE_HEADERS.source) + ');';
      (document.head || document.documentElement).appendChild(s);
      s.remove();
      if (marker()) { state.hook.push('через <script> в странице'); return; }
      state.hook.push('<script> в странице не выполнился (CSP?)');
    } catch (e) { state.hook.push('<script>: ошибка ' + e.name); }
    // 3) через unsafeWindow
    try {
      pageHook(PAGE_W, SAFE_HEADERS.source);
      state.hook.push(marker() ? 'через unsafeWindow' : 'unsafeWindow: без подтверждения');
    } catch (e) { state.hook.push('unsafeWindow: ошибка ' + e.name); }
  }

  function runPageProbe() {
    probeResult = null;
    try {
      const s = document.createElement('script');
      s.textContent = '(function(){var r=(' + pageProbe.toString() + ')(window);document.dispatchEvent(new CustomEvent("bitcop-diag",{detail:JSON.stringify({via:"probe",data:r})}));})();';
      (document.head || document.documentElement).appendChild(s);
      s.remove();
    } catch (e) { /* */ }
    if (!probeResult) {
      try { probeResult = pageProbe(PAGE_W); probeResult.via = 'unsafeWindow'; } catch (e) { probeResult = { error: String(e) }; }
    } else probeResult.via = '<script>';
    return probeResult;
  }

  installHook();
  state.pages.push({ at: new Date().toISOString(), how: 'загрузка', url: safeUrl(location.href).full, title: document.title ? `<${document.title.length} симв.>` : '', tag: state.tag });
  if (state.pages.length > 300) state.pages = state.pages.slice(-300);

  // ───────────────────────────── устройство страницы ─────────────────────────────

  // Текст интерфейса (меню, кнопки, заголовки колонок) оставляем, остальное — маскируем.
  const PERSONAL_HINT = /user|profile|account|login|logon|name|employee|person|avatar|email|owner|fio/i;
  function maskText(s) {
    return s.replace(EMAIL, '***@***').replace(/[A-Za-z]/g, 'x').replace(/[А-яЁё]/g, 'х').replace(/\d/g, '0');
  }
  function isPersonalContext(el) {
    for (let e = el, i = 0; e && i < 6; e = e.parentElement, i++) {
      const sig = (e.id || '') + ' ' + (typeof e.className === 'string' ? e.className : '') + ' ' + (e.getAttribute && (e.getAttribute('href') || '') || '');
      if (PERSONAL_HINT.test(sig)) return true;
      if (e.tagName === 'SELECT' || e.tagName === 'TD' || e.tagName === 'OPTION') return true;
    }
    return false;
  }
  function uiText(el) {
    const t = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    return isPersonalContext(el) ? maskText(t) : t.replace(EMAIL, '***@***');
  }

  function cssPath(el) {
    const parts = [];
    for (let e = el; e && e.nodeType === 1 && parts.length < 6; e = e.parentElement) {
      let p = e.tagName.toLowerCase();
      if (e.id) { p += '#' + e.id; parts.unshift(p); break; }
      const cls = typeof e.className === 'string' ? e.className.trim().split(/\s+/).filter(Boolean).slice(0, 3) : [];
      if (cls.length) p += '.' + cls.join('.');
      parts.unshift(p);
    }
    return parts.join(' > ');
  }

  function rect(el) {
    const r = el.getBoundingClientRect();
    return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
  }

  function landmarks() {
    const sel = 'header, nav, aside, main, footer, [role], .navbar, .navbar-inner, .nav, .menu, #menu, .sidebar, #sidebar, ' +
      '.breadcrumb, .toolbar, .btn-toolbar, .page-header, .heading-buttons, #content, .content, #wrapper, .container, .container-fluid, ' +
      '.widget-head, .filter, .filters, form, [class*="menu"], [class*="nav"], [class*="top"], [class*="header"], [class*="toolbar"], [class*="report"]';
    const seen = new Set();
    const out = [];
    for (const el of document.querySelectorAll(sel)) {
      if (seen.has(el) || out.length > 120) continue;
      seen.add(el);
      const r = el.getBoundingClientRect();
      if (r.width < 5 || r.height < 5) continue;
      const cs = getComputedStyle(el);
      out.push({
        path: cssPath(el), rect: rect(el), position: cs.position, zIndex: cs.zIndex,
        links: [...el.querySelectorAll(':scope > a, :scope > li > a, :scope > ul > li > a, :scope > button, :scope > .btn')]
          .slice(0, 25).map(a => ({ text: uiText(a), href: a.getAttribute('href') ? safeUrl(a.getAttribute('href')).full : null })),
      });
    }
    return out;
  }

  function menuLinks() {
    // Все ссылки с маршрутами панели — чтобы найти отчёты «Программы» и «Хронометраж».
    const out = new Map();
    for (const a of document.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href');
      if (!href || /^(javascript:|mailto:|tel:)/i.test(href)) continue;
      const u = safeUrl(href);
      if (u.origin !== 'same') continue;
      const key = u.full;
      if (!out.has(key)) out.set(key, { href: key, text: uiText(a), visible: a.getBoundingClientRect().width > 0 });
    }
    return [...out.values()].slice(0, 200);
  }

  function formControls() {
    // Поля фильтров отчёта: тип, имя, id; значения — только у дат и переключателей.
    return [...document.querySelectorAll('input, select, textarea, button')].slice(0, 150).map(el => {
      const name = el.name || el.id || '';
      const o = { tag: el.tagName.toLowerCase(), type: el.type || '', name, id: el.id || '', classes: typeof el.className === 'string' ? el.className.slice(0, 80) : '' };
      if (el.tagName === 'SELECT') {
        o.options = el.options.length;
        if (!PERSONAL_HINT.test(name + ' ' + o.classes) && el.options.length < 30) o.optionTexts = [...el.options].map(x => uiText(x)).slice(0, 30);
      }
      if (el.tagName === 'BUTTON' || el.type === 'button' || el.type === 'submit') o.text = uiText(el);
      if (el.type === 'checkbox' || el.type === 'radio') o.checked = el.checked;
      if (/date|from|to|begin|end|period/i.test(name) && el.value) o.value = maskValue('date', el.value);
      if (SECRET_NAME.test(name) || el.type === 'password' || el.type === 'hidden') delete o.value;
      return o;
    });
  }

  async function cspAndHeaders() {
    const r = { meta: [...document.querySelectorAll('meta[http-equiv]')].map(m => m.getAttribute('http-equiv') + ': ' + (m.getAttribute('content') || '').slice(0, 500)) };
    try {
      const res = await nativeFetch(location.href, { credentials: 'same-origin', cache: 'no-store' });
      const want = ['content-security-policy', 'content-security-policy-report-only', 'x-frame-options', 'x-content-type-options',
        'server', 'x-aspnetmvc-version', 'x-aspnet-version', 'x-powered-by', 'cache-control', 'permissions-policy', 'referrer-policy'];
      r.headers = {};
      for (const h of want) { const v = res.headers.get(h); if (v) r.headers[h] = v.slice(0, 800); }
      r.status = res.status;
    } catch (e) { r.error = String(e.name); }
    return r;
  }

  async function capabilities() {
    const c = {};
    // Shadow DOM + <style> внутри
    try {
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;left:-9999px;top:0';
      document.documentElement.appendChild(host);
      const sr = host.attachShadow({ mode: 'open' });
      const st = document.createElement('style');
      st.textContent = '.t{width:17px}';
      sr.appendChild(st);
      const d = document.createElement('div');
      d.className = 't';
      sr.appendChild(d);
      c.shadowDom = true;
      c.shadowStyle = d.getBoundingClientRect().width === 17;
      try {
        const sh = new CSSStyleSheet();
        sh.replaceSync('.t2{width:23px}');
        sr.adoptedStyleSheets = [sh];
        const d2 = document.createElement('div');
        d2.className = 't2';
        sr.appendChild(d2);
        c.adoptedStyleSheets = d2.getBoundingClientRect().width === 23;
      } catch (e) { c.adoptedStyleSheets = 'ошибка ' + e.name; }
      host.remove();
    } catch (e) { c.shadowDom = 'ошибка ' + e.name; }
    // IndexedDB
    c.indexedDB = await new Promise(resolve => {
      try {
        const req = indexedDB.open('bitcop-diag-test', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('t');
        req.onerror = () => resolve('ошибка открытия');
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('t', 'readwrite');
          tx.objectStore('t').put({ a: 1 }, 'k');
          tx.oncomplete = () => { db.close(); indexedDB.deleteDatabase('bitcop-diag-test'); resolve('работает'); };
          tx.onerror = () => { db.close(); resolve('ошибка записи'); };
        };
      } catch (e) { resolve('ошибка ' + e.name); }
      setTimeout(() => resolve('нет ответа за 5 с'), 5000);
    });
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const e = await navigator.storage.estimate();
        c.storageQuotaMB = Math.round((e.quota || 0) / 1048576);
        c.storageUsedMB = Math.round((e.usage || 0) / 1048576);
      }
    } catch (e) { /* */ }
    c.clipboardApi = !!(navigator.clipboard && navigator.clipboard.writeText);
    c.gmSetClipboard = typeof GM_setClipboard === 'function';
    c.gmXhr = typeof GM_xmlhttpRequest === 'function';
    c.gmStorage = typeof GM_setValue === 'function';
    c.secureContext = window.isSecureContext;
    // Часовой пояс
    try {
      c.computerTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const f = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
      c.moscowNow = f.format(new Date());
      c.volgogradSupported = !!new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Volgograd' }).format(new Date());
      c.computerOffsetMin = -new Date().getTimezoneOffset();
    } catch (e) { c.intl = 'ошибка ' + e.name; }
    // Высота «слоёв» страницы, чтобы наше окно было поверх
    let z = 0;
    for (const el of document.querySelectorAll('body *')) {
      const v = parseInt(getComputedStyle(el).zIndex, 10);
      if (!isNaN(v) && v > z) z = v;
    }
    c.maxZIndex = z;
    c.bodyFont = getComputedStyle(document.body).fontFamily.slice(0, 120);
    c.bodyFontSize = getComputedStyle(document.body).fontSize;
    c.viewport = [innerWidth, innerHeight, devicePixelRatio];
    c.iframes = document.querySelectorAll('iframe').length;
    return c;
  }

  // Строки-адреса из скриптов панели: так находятся методы, которые грузят отчёты.
  async function scriptEndpoints() {
    const out = { scripts: [], inline: [], endpoints: {} };
    const add = (src, s) => { (out.endpoints[s] ||= []).includes(src) || out.endpoints[s].push(src); };
    const RX = /["'](\/?(?:api|Api|reports?|Reports?|report|data|Data|home|Home|employees?|Employees?|chronometr\w*|Chronometr\w*|programs?|Programs?|productivity\w*|Productivity\w*|timeline|Timeline|stat\w*|Stat\w*|ajax|Ajax|get\w*|Get\w*|load\w*|Load\w*|[A-Z]\w+)\/[\w\-/{}.]*\w)(?:\?[^"'\s]*)?["']/g;
    const RX2 = /\burl\s*:\s*["']([^"']{3,120})["']/g;
    const scan = (src, text) => {
      let m;
      RX.lastIndex = 0;
      while ((m = RX.exec(text)) && Object.keys(out.endpoints).length < 600) {
        const s = m[1];
        if (/\.(png|gif|jpe?g|svg|css|woff2?|ttf|eot|ico)$/i.test(s) || /^\/?content\//i.test(s)) continue;
        add(src, s);
      }
      RX2.lastIndex = 0;
      while ((m = RX2.exec(text)) && Object.keys(out.endpoints).length < 600) if (!/^(http|\/\/)/.test(m[1]) || m[1].includes('bitcop')) add(src, m[1].replace(/([?&](?:apikey|token|key)=)[^&]*/gi, '$1***'));
    };
    let i = 0;
    for (const s of document.querySelectorAll('script')) {
      if (s.src) {
        const u = safeUrl(s.src);
        out.scripts.push(u.full);
        const vendor = /plugins\/|jquery|bootstrap|modernizr|\.min\.js|vendor|lib\//i.test(u.path || '');
        if (u.origin === 'same' && !vendor) {
          try {
            const res = await nativeFetch(s.src, { credentials: 'same-origin' });
            const text = await res.text();
            scan(u.path, text);
          } catch (e) { /* */ }
        }
      } else if (s.textContent.trim() && !s.textContent.includes('bitcop-diag')) {
        i++;
        out.inline.push({ n: i, length: s.textContent.length, vars: (s.textContent.match(/\bvar\s+(\w+)/g) || []).slice(0, 30).map(x => x.slice(4)) });
        scan('inline#' + i, s.textContent);
      }
    }
    out.styles = [...document.querySelectorAll('link[rel=stylesheet]')].map(l => safeUrl(l.href).full);
    return out;
  }

  async function inspectPage() {
    ui.status('Смотрю страницу…');
    const info = {
      at: new Date().toISOString(),
      url: safeUrl(location.href).full,
      routeIsHash: !!location.hash,
      title: document.title ? `<${document.title.length} симв.>` : '',
      doctype: document.doctype ? document.doctype.name + (document.doctype.publicId ? ' ' + document.doctype.publicId : '') : null,
      compatMode: document.compatMode,
      lang: document.documentElement.lang,
      bodyClasses: document.body ? document.body.className.slice(0, 200) : '',
      probe: runPageProbe(),
      csp: await cspAndHeaders(),
      capabilities: await capabilities(),
      landmarks: landmarks(),
      links: menuLinks(),
      controls: formControls(),
      scripts: await scriptEndpoints(),
      storageKeys: {
        local: (() => { try { return Object.keys(localStorage).slice(0, 100); } catch (e) { return 'нет доступа'; } })(),
        session: (() => { try { return Object.keys(sessionStorage).slice(0, 100); } catch (e) { return 'нет доступа'; } })(),
      },
      resources: performance.getEntriesByType('resource').filter(e => /xmlhttprequest|fetch|beacon|other/.test(e.initiatorType))
        .slice(-200).map(e => ({ type: e.initiatorType, url: safeUrl(e.name).full, ms: Math.round(e.duration), bytes: e.transferSize })),
    };
    state.pageInfo = info;
    (state.pageInfos ||= []).push({ url: info.url, at: info.at, links: info.links.length, controls: info.controls.length });
    if (state.pageInfos.length > 30) state.pageInfos = state.pageInfos.slice(-30);
    save();
    ui.status('Страница осмотрена.');
    return info;
  }

  // Копия страницы без личных данных — для страницы-заглушки в UI-тестах.
  function sanitizedHtml() {
    const clone = document.documentElement.cloneNode(true);
    clone.querySelectorAll('script, noscript, iframe, object, embed, #bitcop-diag-host, [data-bitcop-diag]').forEach(e => e.remove());
    clone.removeAttribute('data-bitcop-diag-hook');
    clone.querySelectorAll('input, textarea').forEach(e => {
      e.removeAttribute('value');
      if (e.tagName === 'TEXTAREA') e.textContent = '';
    });
    clone.querySelectorAll('meta').forEach(m => { if (SECRET_NAME.test(m.getAttribute('name') || '')) m.remove(); });
    clone.querySelectorAll('img').forEach(i => { if (PERSONAL_HINT.test(i.getAttribute('src') || '') || PERSONAL_HINT.test(i.className || '')) i.removeAttribute('src'); });
    // Атрибуты: убираем всё похожее на секреты и личное
    clone.querySelectorAll('*').forEach(e => {
      for (const a of [...e.attributes]) {
        if (/^on/i.test(a.name)) { e.removeAttribute(a.name); continue; }
        if (SECRET_NAME.test(a.name) || EMAIL.test(a.value) || (a.name !== 'class' && a.name !== 'style' && LONG_OPAQUE.test(a.value))) e.removeAttribute(a.name);
        EMAIL.lastIndex = 0;
        if (/^(title|alt|data-original-title|data-content|placeholder|aria-label)$/i.test(a.name) && a.value) {
          e.setAttribute(a.name, isPersonalContext(e) ? maskText(a.value) : a.value.replace(EMAIL, '***@***'));
        }
        if (a.name === 'href' || a.name === 'src' || a.name === 'action') {
          try {
            const u = safeUrl(a.value);
            e.setAttribute(a.name, u.origin === 'same' ? u.path + (Object.keys(u.params || {}).length ? '?' + new URLSearchParams(u.params) : '') + (u.hash || '') : a.value.replace(/([?&](?:apikey|token|key)=)[^&]*/gi, '$1***'));
          } catch (er) { /* */ }
        }
      }
    });
    // Текст: интерфейс оставляем, данные (таблицы, списки сотрудников, имя в шапке) маскируем.
    const KEEP = new Set(['A', 'BUTTON', 'LABEL', 'TH', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LEGEND', 'TITLE']);
    const walker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
    const texts = [];
    while (walker.nextNode()) texts.push(walker.currentNode);
    for (const t of texts) {
      const p = t.parentElement;
      if (!p || p.tagName === 'STYLE') continue;
      if (!t.nodeValue.trim()) continue;
      let keep = false;
      for (let e = p, i = 0; e && i < 4; e = e.parentElement, i++) if (KEEP.has(e.tagName) || /\b(nav|menu|btn|navbar|breadcrumb|heading|widget-head|tab)\b/i.test(typeof e.className === 'string' ? e.className : '')) { keep = true; break; }
      if (/^\s*[\d\s:.,%чмин-]+\s*$/.test(t.nodeValue)) keep = false; // числа и время в таблицах — маскируем
      if (keep && !isPersonalContext(p)) t.nodeValue = t.nodeValue.replace(EMAIL, '***@***');
      else t.nodeValue = maskText(t.nodeValue);
    }
    // Стили панели — внутрь файла, чтобы заглушка выглядела как оригинал без доступа к панели.
    let css = '';
    for (const sh of document.styleSheets) {
      try {
        if (sh.ownerNode && sh.ownerNode.closest && sh.ownerNode.closest('#bitcop-diag-host')) continue;
        const base = sh.href || location.href;
        css += `\n/* ${sh.href ? safeUrl(sh.href).full : 'inline'} */\n` +
          [...sh.cssRules].map(r => r.cssText.replace(/url\((['"]?)(?!data:|https?:|\/\/)([^'")]+)\1\)/g, (m0, q, p) => {
            try { return `url(${q}${new URL(p, base).pathname}${q})`; } catch (e) { return m0; }
          })).join('\n');
      } catch (e) { css += `\n/* стиль ${sh.href ? safeUrl(sh.href).full : ''} недоступен: ${e.name} */\n`; }
    }
    clone.querySelectorAll('link[rel=stylesheet], style').forEach(e => e.remove());
    const head = clone.querySelector('head') || clone;
    const st = document.createElement('style');
    st.setAttribute('data-from', 'bitcop-diag');
    st.textContent = css;
    head.appendChild(st);
    const note = `Копия страницы Bitcop без личных данных. Снято диагностикой ${VERSION} ${new Date().toISOString()}. Адрес: ${safeUrl(location.href).full}`.replace(/--/g, '—');
    return '<!DOCTYPE html>\n<!-- ' + note + ' -->\n' + clone.outerHTML;
  }

  // ───────────────────────────── проверка API на :4443 ─────────────────────────────

  function gmRequest(url, timeout = 60000) {
    return new Promise(resolve => {
      if (typeof GM_xmlhttpRequest !== 'function') { resolve({ status: -1, error: 'нет GM_xmlhttpRequest' }); return; }
      const t0 = Date.now();
      try {
        GM_xmlhttpRequest({
          method: 'GET', url, timeout, anonymous: true,
          onload: r => resolve({ status: r.status, ms: Date.now() - t0, text: r.responseText, headers: r.responseHeaders || '' }),
          onerror: r => resolve({ status: 0, ms: Date.now() - t0, error: 'нет соединения' + (r && r.error ? ': ' + r.error : '') }),
          ontimeout: () => resolve({ status: 0, ms: Date.now() - t0, error: 'таймаут' }),
          onabort: () => resolve({ status: 0, ms: Date.now() - t0, error: 'прервано' }),
        });
      } catch (e) { resolve({ status: -1, error: e.name }); }
    });
  }

  function corsHeaders(raw) {
    const out = {};
    for (const line of String(raw || '').split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i < 0) continue;
      const k = line.slice(0, i).trim().toLowerCase();
      if (/^(access-control-|content-type|server|vary|x-powered-by)/.test(k)) out[k] = line.slice(i + 1).trim().slice(0, 200);
    }
    return out;
  }

  const ymd = d => d.toISOString().slice(0, 10).replace(/-/g, '');

  async function apiCheck(key, opts) {
    const base = `https://${ACCOUNT}.bitcop.ru:4443/api/v1/`;
    const scrub = s => (key ? String(s).split(key).join('***') : String(s)).replace(/(apikey=)[^&\s"']+/gi, '$1***');
    const res = { at: new Date().toISOString(), base: base.replace(ACCOUNT, '<аккаунт>'), withKey: !!key, steps: [], refs: {}, retries: { calls: 0, failures: 0 } };
    const step = (name, data) => { res.steps.push({ name, ...JSON.parse(scrub(JSON.stringify(data))) }); ui.status(name + '…'); };

    // 1. CORS без ключа: читает ли страница ответ API (даже ошибку) обычным fetch.
    const probeUrl = base + 'employees';
    try {
      const r = await nativeFetch(probeUrl, { mode: 'cors', credentials: 'omit', cache: 'no-store' });
      step('fetch со страницы, без ключа', { ok: true, status: r.status, acao: r.headers.get('access-control-allow-origin') });
    } catch (e) {
      let opaque = null;
      try { const r2 = await nativeFetch(probeUrl, { mode: 'no-cors', credentials: 'omit', cache: 'no-store' }); opaque = r2.type; } catch (e2) { opaque = 'ошибка ' + e2.name; }
      step('fetch со страницы, без ключа', { ok: false, error: e.name, noCorsResult: opaque, note: opaque === 'opaque' ? 'сервер отвечает, но не разрешает странице читать ответ (нет CORS)' : 'сервер не ответил' });
    }
    const g0 = await gmRequest(probeUrl, 30000);
    step('GM_xmlhttpRequest, без ключа', { status: g0.status, ms: g0.ms, error: g0.error, headers: corsHeaders(g0.headers), body: g0.text ? analyzeBody(g0.text, 'json').shape : null });

    if (!key) return res;

    // 2. С ключом: тот же вопрос про CORS, но на успешном ответе.
    const withKey = (path, params) => base + path + '?' + new URLSearchParams({ ...params, apikey: key });
    try {
      const r = await nativeFetch(withKey('employees', {}), { mode: 'cors', credentials: 'omit', cache: 'no-store' });
      const t = await r.text();
      step('fetch со страницы, с ключом', { ok: true, status: r.status, acao: r.headers.get('access-control-allow-origin'), bytes: t.length });
    } catch (e) { step('fetch со страницы, с ключом', { ok: false, error: e.name }); }

    async function getJson(path, params) {
      let last = null;
      for (let a = 0; a < 7; a++) {
        if (a) { res.retries.failures++; await new Promise(r => setTimeout(r, Math.min(2 ** a, 30) * 1000)); }
        res.retries.calls++;
        const r = await gmRequest(withKey(path, params));
        last = r;
        if (r.status === 0 || r.status >= 500 || r.status === 429) continue;
        try { return { status: r.status, ms: r.ms, json: JSON.parse(r.text) }; } catch (e) { return { status: r.status, ms: r.ms, error: 'не JSON' }; }
      }
      return { status: last && last.status, error: last && last.error ? last.error : 'нет ответа' };
    }
    const items = b => (b && (Array.isArray(b.items) ? b.items : Array.isArray(b.data) ? b.data : (b.data && Array.isArray(b.data.items) ? b.data.items : []))) || [];

    const emp = await getJson('employees', {});
    const emps = items(emp.json);
    step('GET /employees', { status: emp.status, ms: emp.ms, error: emp.error, count: emps.length, ids: emps.map(e => e.id), active: emps.filter(e => e.active).length,
      fields: emps[0] ? Object.keys(emps[0]) : [], timeZones: [...new Set(emps.map(e => e.timeZone))] });

    const id = opts.employeeId || (emps[0] && emps[0].id);
    const [y, m] = opts.month.split('-').map(Number);
    const B = ymd(new Date(Date.UTC(y, m - 1, 1))), E = ymd(new Date(Date.UTC(y, m, 1)));
    const day = opts.day.replace(/-/g, '');
    const dn = new Date(Date.UTC(+day.slice(0, 4), +day.slice(4, 6) - 1, +day.slice(6, 8) + 1));
    const D1 = ymd(dn);
    res.employeeId = id; res.month = opts.month; res.day = opts.day;

    const sumF = (arr, f) => arr.reduce((s, x) => s + (Number(x[f]) || 0), 0);
    const prodM = await getJson('productivity', { begin: B, end: E, employees: id });
    const pm = items(prodM.json).find(x => x.id === id) || items(prodM.json)[0] || {};
    step('GET /productivity за месяц', { status: prodM.status, ms: prodM.ms, error: prodM.error, fields: Object.keys(pm) });
    for (const f of ['totalTime', 'productiveTime', 'neutralTime', 'unproductiveTime']) if (pm[f] != null) res.refs[`месяц: /productivity ${f}`] = pm[f];

    const progM = await getJson('programs', { begin: B, end: E, employees: id });
    const pr = items(progM.json);
    step('GET /programs за месяц', { status: progM.status, ms: progM.ms, error: progM.error, count: pr.length, fields: pr[0] ? Object.keys(pr[0]) : [] });
    if (pr.length) {
      res.refs['месяц: /programs сумма productiveTime'] = sumF(pr, 'productiveTime');
      res.refs['месяц: /programs сумма totalTime'] = sumF(pr, 'totalTime');
      const top = [...pr].sort((a, b) => b.totalTime - a.totalTime).slice(0, 5);
      top.forEach((p, i) => { res.refs[`месяц: /programs №${i + 1} по времени, totalTime`] = p.totalTime; });
    }

    const prodD = await getJson('productivity', { begin: day, end: D1, employees: id });
    const pd = items(prodD.json).find(x => x.id === id) || items(prodD.json)[0] || {};
    step('GET /productivity за день', { status: prodD.status, ms: prodD.ms, error: prodD.error });
    for (const f of ['totalTime', 'productiveTime', 'neutralTime', 'unproductiveTime']) if (pd[f] != null) res.refs[`день: /productivity ${f}`] = pd[f];

    const chr = await getJson('chronometry', { begin: day, end: D1, user: id });
    let durSum = 0, intervals = 0, rows = 0;
    const titles = new Set();
    for (const u of (chr.json && chr.json.data) || []) for (const b of u.items || []) { intervals++; for (const it of b.items || []) { rows++; durSum += Number(it.duration) || 0; titles.add(h32(String(it.program) + '\u0001' + String(it.title))); } }
    step('GET /chronometry за день', { status: chr.status, ms: chr.ms, error: chr.error, intervals, rows, distinctWindows: titles.size, bytes: chr.json ? JSON.stringify(chr.json).length : 0 });
    res.refs['день: /chronometry сумма duration'] = durSum;
    res.chronometryDistinctWindows = titles.size;
    return res;
  }

  // Ищем числа API среди чисел, которые панель получила сама (секунды, мс, минуты, часы).
  function numberHunt() {
    const refs = state.api && state.api.refs;
    if (!refs) return [];
    const found = [];
    const cands = [];
    for (const c of state.captures) {
      const paths = c.response && c.response.paths;
      if (paths) {
        for (const [p, st] of Object.entries(paths)) {
          if (/id$/i.test(p.split('.').pop().replace('[]', ''))) continue; // id — не время
          if (st.sum !== undefined) cands.push({ c, p, what: 'сумма', v: st.sum });
          for (const v of st.values || []) cands.push({ c, p, what: 'значение', v });
          if (st.durSum) cands.push({ c, p, what: 'сумма длительностей (строки)', v: st.durSum });
        }
      }
      const h = c.response && c.response.html;
      if (h && h.durationSum) cands.push({ c, p: 'html', what: 'сумма длительностей в ячейках', v: h.durationSum });
    }
    const scales = [[1, 'с', 1], [1000, 'мс', 1000], [1 / 60, 'мин', 1], [1 / 3600, 'ч', 0.02]];
    for (const [name, ref] of Object.entries(refs)) {
      if (!ref) continue;
      const single = /№\d/.test(name); // время отдельной программы: только секунды и мс
      for (const x of cands) {
        for (const [k, unit, tol] of (single ? scales.slice(0, 2) : scales)) {
          if (Math.abs(ref * k) >= 1 && Math.abs(x.v - ref * k) <= tol) {
            found.push({ ref: name, refValue: ref, panel: `${x.c.method} ${x.c.path}`, path: x.p, what: x.what, unit, panelValue: x.v, tag: x.c.tag });
            break;
          }
        }
      }
    }
    const seen = new Set();
    return found.filter(f => { const k = f.ref + f.panel + f.path + f.what; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 200);
  }

  // ───────────────────────────── отчёт ─────────────────────────────

  function buildReport() {
    let tm = {};
    try {
      tm = {
        scriptHandler: GM_info.scriptHandler, version: GM_info.version, sandboxMode: GM_info.sandboxMode, injectInto: GM_info.injectInto,
        isIncognito: GM_info.isIncognito, platform: GM_info.platform, userAgentData: GM_info.userAgentData && { brands: GM_info.userAgentData.brands, platform: GM_info.userAgentData.platform },
        manifestVersion: GM_info.manifestVersion || (GM_info.script && GM_info.script.options && GM_info.script.options.manifest_version) || undefined,
      };
    } catch (e) { tm = { error: e.name }; }
    const endpoints = {};
    for (const c of state.captures) {
      const k = `${c.method} ${c.origin === 'same' ? '' : c.origin}${c.path}`;
      const e = endpoints[k] ||= { count: 0, statuses: {}, tags: [], routes: [], kinds: [], paramNames: [], msMax: 0, failures: 0 };
      e.count++;
      e.statuses[c.status] = (e.statuses[c.status] || 0) + 1;
      if (!c.status || c.status >= 500) e.failures++;
      e.msMax = Math.max(e.msMax, c.ms || 0);
      if (c.tag && !e.tags.includes(c.tag)) e.tags.push(c.tag);
      if (!e.routes.includes(c.route) && e.routes.length < 5) e.routes.push(c.route);
      if (c.response && !e.kinds.includes(c.response.kind)) e.kinds.push(c.response.kind);
      for (const p of Object.keys(c.params || {})) if (!e.paramNames.includes(p)) e.paramNames.push(p);
      for (const p of Object.keys((c.reqBody && c.reqBody.fields) || {})) if (!e.paramNames.includes('тело:' + p)) e.paramNames.push('тело:' + p);
    }
    // Похоже на заголовки окон: много разных длинных строк.
    const titleLike = [];
    for (const c of state.captures) {
      for (const [p, st] of Object.entries((c.response && c.response.paths) || {})) {
        if (st.types && st.types.string && st.distinct >= 10 && (st.lenAvg || 0) >= 8 && (st.kinds || {})['текст'] >= st.n / 2) {
          titleLike.push({ request: `${c.method} ${c.path}`, tag: c.tag, path: p, strings: st.n, distinct: st.distinct, lenAvg: st.lenAvg, lenMax: st.lenMax });
        }
      }
    }
    return {
      what: 'Bitcop: диагностика для «Отчёта по проектам», этап 0',
      version: VERSION,
      generated: new Date().toISOString(),
      privacy: state.samples ? 'ВКЛЮЧЕНЫ образцы текста (до 6 значений на поле)' : 'Текст не сохранён: только длины и число разных значений. Числа сохранены.',
      browser: { userAgent: navigator.userAgent, language: navigator.language, platform: navigator.platform },
      tampermonkey: tm,
      hook: state.hook,
      summary: { captures: state.captures.length, endpoints: Object.keys(endpoints).length, pages: state.pages.length },
      endpoints,
      titleLike,
      numberMatches: numberHunt(),
      api: state.api,
      pageInfo: state.pageInfo,
      pageInfos: state.pageInfos,
      pages: state.pages,
      captures: state.captures,
    };
  }

  function download(name, text, type) {
    const blob = new Blob([text], { type: type + ';charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  }

  // ───────────────────────────── окно диагностики (Shadow DOM) ─────────────────────────────

  const ui = {
    host: null, root: null,
    status(t) { if (this.root) this.root.getElementById('st').textContent = t; },
    refresh() {
      if (!this.root) return;
      const r = this.root;
      r.getElementById('count').textContent = String(state.captures.length);
      const ep = new Set(state.captures.map(c => c.method + ' ' + c.path));
      r.getElementById('eps').textContent = String(ep.size);
      r.getElementById('tagnow').textContent = state.tag || '—';
      const last = state.captures.slice(-8).reverse().map(c =>
        `${c.status || '×'} ${c.method} ${c.url.slice(0, 90)}  · ${c.response ? c.response.kind : ''}${c.response && c.response.bytes ? ' ' + Math.round(c.response.bytes / 1024) + ' КБ' : ''}`).join('\n');
      r.getElementById('last').textContent = last || 'Пока ни одного запроса. Откройте отчёт в панели.';
      r.getElementById('pageok').textContent = state.pageInfo ? '✓ ' + new Date(state.pageInfo.at).toLocaleTimeString() : '';
      r.getElementById('apiok').textContent = state.api ? '✓ ' + (state.api.withKey ? 'с ключом' : 'без ключа') : '';
      const t = { programs: false, chrono: false };
      for (const c of state.captures) { if (/программ/i.test(c.tag)) t.programs = true; if (/хрон/i.test(c.tag)) t.chrono = true; }
      r.getElementById('s2').textContent = t.programs ? '✓' : '';
      r.getElementById('s3').textContent = t.chrono ? '✓' : '';
    },
    mount() {
      if (this.host || !document.body) return;
      const host = document.createElement('div');
      host.id = 'bitcop-diag-host';
      host.setAttribute('data-bitcop-diag', '1');
      host.style.cssText = 'all:initial;position:fixed;z-index:2147483646;right:12px;bottom:12px';
      document.body.appendChild(host);
      const root = host.attachShadow({ mode: 'open' });
      this.host = host; this.root = root;
      const now = new Date();
      const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const pm = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}`;
      root.innerHTML = `
<style>
  :host{all:initial}
  *{box-sizing:border-box;font-family:-apple-system,"Segoe UI",Roboto,Arial,sans-serif;font-size:13px;color:#222}
  .wrap{display:flex;flex-direction:column;align-items:flex-end}
  .badge{background:#2d6cdf;color:#fff;border-radius:18px;padding:7px 12px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.25);user-select:none}
  .badge *{color:#fff}
  .panel{display:none;width:520px;max-height:80vh;overflow:auto;background:#fff;border:1px solid #ccd;border-radius:10px;box-shadow:0 6px 30px rgba(0,0,0,.3);padding:14px;margin-bottom:8px}
  .open .panel{display:block}
  h2{font-size:15px;margin:0 0 8px}
  h3{font-size:13px;margin:12px 0 4px}
  ol{margin:4px 0 4px 18px;padding:0}
  li{margin:3px 0}
  button{background:#eef2fb;border:1px solid #9ab;border-radius:6px;padding:4px 9px;cursor:pointer;margin:2px 4px 2px 0}
  button.main{background:#2d6cdf;color:#fff;border-color:#2d6cdf}
  input,select{border:1px solid #9ab;border-radius:5px;padding:3px 6px;margin:2px 4px 2px 0}
  .ok{color:#1a7f37;font-weight:600}
  pre{background:#f5f6f8;border-radius:6px;padding:6px;font:11px/1.35 Consolas,monospace;white-space:pre-wrap;word-break:break-all;max-height:140px;overflow:auto}
  .muted{color:#667;font-size:12px}
  .x{float:right;cursor:pointer;font-size:18px;line-height:14px}
  .row{display:flex;flex-wrap:wrap;align-items:center}
</style>
<div class="wrap" id="wrap">
  <div class="panel" role="dialog" aria-label="Диагностика Bitcop">
    <span class="x" id="close" title="Свернуть">×</span>
    <h2>Диагностика для «Отчёта по проектам»</h2>
    <div class="muted">Скрипт только смотрит и ничего не отправляет. Запросов панели записано: <b id="count">0</b> (разных: <b id="eps">0</b>). Метка сейчас: <b id="tagnow">—</b></div>
    <h3>Шаги</h3>
    <ol>
      <li>Скрипт запустился <span class="ok">✓</span></li>
      <li>Нажмите <button data-tag="Программы">Сейчас открою «Программы»</button>, откройте отчёт «Программы» за прошлый месяц,
          режим «Всё время», нужного сотрудника, постройте отчёт. Переключите «Группы / Программы», если есть. <span class="ok" id="s2"></span></li>
      <li>Нажмите <button data-tag="Хронометраж">Сейчас открою «Хронометраж»</button>, откройте «Хронометраж» за один рабочий день
          (лучше 23.10.2026) того же сотрудника. Раскройте пару строк, если раскрываются. <span class="ok" id="s3"></span></li>
      <li><button id="inspect">Осмотреть страницу</button> — на странице отчёта, где удобно поставить кнопку. <span class="ok" id="pageok"></span></li>
      <li>Необязательно — проверка API на порту 4443 (сверка цифр с панелью):
        <div class="row">
          <input id="key" type="password" placeholder="API-ключ (не сохраняется)" autocomplete="off" style="width:200px">
          <input id="month" type="month" value="${pm}" title="Месяц для сверки">
          <input id="day" type="date" value="2026-10-23" title="День для хронологии">
          <input id="emp" type="number" min="1" placeholder="id сотр." style="width:70px" title="id сотрудника в Bitcop (пусто — первый)">
          <button id="api">Проверить API</button> <span class="ok" id="apiok"></span>
        </div>
        <div class="muted">Без ключа проверяется только, пускает ли API страницу панели (CORS).</div>
      </li>
      <li><button class="main" id="save">Сохранить отчёт</button> <button id="savehtml">Сохранить страницу без личных данных</button>
          <button id="copy">Скопировать отчёт</button></li>
    </ol>
    <label class="muted"><input type="checkbox" id="samples"> Сохранять образцы текста (названия программ, заголовки окон) — только если готовы ими поделиться</label>
    <h3>Последние запросы</h3>
    <pre id="last"></pre>
    <div class="muted" id="st"></div>
    <div class="row" style="margin-top:6px"><button data-tag="">Снять метку</button><button id="clear">Очистить записи</button></div>
  </div>
  <div class="badge" id="badge">🔍 Bitcop-диагностика</div>
</div>`;
      const wrap = root.getElementById('wrap');
      root.getElementById('badge').onclick = () => wrap.classList.toggle('open');
      root.getElementById('close').onclick = () => wrap.classList.remove('open');
      root.addEventListener('keydown', e => { if (e.key === 'Escape') { wrap.classList.remove('open'); e.stopPropagation(); } });
      root.querySelectorAll('[data-tag]').forEach(b => { b.onclick = () => { state.tag = b.getAttribute('data-tag'); save(); ui.status(state.tag ? `Метка «${state.tag}»: следующие запросы будут помечены ею.` : 'Метка снята.'); }; });
      root.getElementById('samples').checked = !!state.samples;
      root.getElementById('samples').onchange = e => { state.samples = e.target.checked; save(); };
      root.getElementById('inspect').onclick = () => inspectPage().catch(e => ui.status('Ошибка осмотра: ' + e.name));
      root.getElementById('api').onclick = async () => {
        const keyEl = root.getElementById('key');
        const key = keyEl.value.trim();
        keyEl.value = '';
        const opts = { month: root.getElementById('month').value || pm, day: root.getElementById('day').value || '2026-10-23', employeeId: Number(root.getElementById('emp').value) || null };
        ui.status('Проверяю API…');
        try {
          state.api = await apiCheck(key, opts);
          ui.status('API проверен.' + (key ? ` Совпадений чисел с панелью: ${numberHunt().length}.` : ''));
        } catch (e) {
          state.api = { error: (key ? String(e && e.message).split(key).join('***') : String(e && e.message)).slice(0, 300) };
          ui.status('Ошибка проверки API.');
        }
        save();
      };
      const fname = ext => `bitcop-diag-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.${ext}`;
      root.getElementById('save').onclick = () => { download(fname('json'), JSON.stringify(buildReport(), null, 1), 'application/json'); ui.status('Файл отчёта сохранён в «Загрузки».'); };
      root.getElementById('savehtml').onclick = () => {
        try { download(fname('html'), sanitizedHtml(), 'text/html'); ui.status('Копия страницы сохранена. Откройте её и проверьте, что личных данных нет.'); } catch (e) { ui.status('Не удалось: ' + e.name); }
      };
      root.getElementById('copy').onclick = () => {
        const t = JSON.stringify(buildReport());
        try { GM_setClipboard(t, 'text'); ui.status('Скопировано.'); } catch (e) {
          navigator.clipboard.writeText(t).then(() => ui.status('Скопировано.'), () => ui.status('Не удалось скопировать — сохраните файлом.'));
        }
      };
      root.getElementById('clear').onclick = () => {
        if (!confirm('Удалить все записи диагностики?')) return;
        state.captures = []; state.pages = []; state.pageInfo = null; state.pageInfos = []; state.api = null; state.tag = '';
        if (typeof GM_deleteValue === 'function') GM_deleteValue(STORE);
        save();
        ui.status('Записи очищены.');
      };
      this.refresh();
    },
  };

  const mount = () => ui.mount();
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
  save();

  // Для автоматических тестов (только в тестовой заглушке).
  if (PAGE_W.__BITCOP_DIAG_TEST__) PAGE_W.__bitcopDiag = { buildReport, sanitizedHtml, inspectPage, apiCheck, numberHunt, state, durationSeconds, safeUrl };
})();
