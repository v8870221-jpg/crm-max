/* CRM Заявки — клиентское приложение */
'use strict';

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

/* Безопасное хранилище: в sandboxed-iframe (предпросмотр) localStorage может бросать */
const storage = (() => {
  try {
    const ls = window.localStorage;
    ls.setItem('__crm_t', '1');
    ls.removeItem('__crm_t');
    return ls;
  } catch (e) {
    const mem = {};
    return {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null),
      setItem: (k, v) => { mem[k] = String(v); },
      removeItem: (k) => { delete mem[k]; }
    };
  }
})();

/* Глобальная ловля ошибок — чтобы в предпросмотре было видно, а не белый экран */
window.addEventListener('error', (e) => {
  try {
    const t = document.getElementById('toast');
    if (t) {
      t.textContent = 'Ошибка: ' + (e.message || 'см. консоль');
      t.classList.add('err');
      t.classList.remove('hidden');
      setTimeout(() => t.classList.add('hidden'), 6000);
    }
  } catch (_) {}
});

/* Открытие ссылок с фолбэком (в iframe без allow-popups window.open блокируется) */
function openUrl(url) {
  let w = null;
  try { w = window.open(url, '_blank'); } catch (e) {}
  if (!w) {
    const a = document.createElement('a');
    a.href = url;
    a.setAttribute('download', '');
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
}

const state = {
  token: storage.getItem('crm_token') || null,
  me: null,
  city: storage.getItem('crm_city') || 'chelyabinsk',
  data: { chelyabinsk: null, novosibirsk: null },
  sort: 'date_desc',
  dirFilter: '',
  selected: new Set(),
  editing: false,
  clipRaw: null,
  copyList: [],
  copyIdx: 0
};

const MONTHS_RU = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];
const COLORS = ['#2563eb', '#16a34a', '#d97706', '#dc2626', '#7c3aed', '#0891b2', '#db2777', '#65a30d', '#ea580c', '#475569'];

/* ================= Утилиты ================= */
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtMoney(n) {
  if (n == null || n === '') return '—';
  return Number(n).toLocaleString('ru-RU');
}
function fmtDateShort(d) {
  if (!d) return '—';
  const x = new Date(d);
  const p = (n) => String(n).padStart(2, '0');
  return p(x.getDate()) + '.' + p(x.getMonth() + 1);
}
function fmtDateFull(d) {
  if (!d) return '—';
  const x = new Date(d);
  const p = (n) => String(n).padStart(2, '0');
  return p(x.getDate()) + '.' + p(x.getMonth() + 1) + '.' + x.getFullYear();
}
function fmtDateTime(d) {
  if (!d) return '—';
  const x = new Date(d);
  const p = (n) => String(n).padStart(2, '0');
  return p(x.getDate()) + '.' + p(x.getMonth() + 1) + ' ' + p(x.getHours()) + ':' + p(x.getMinutes());
}
function todayStart() { const d = new Date(); d.setHours(0, 0, 0, 0); return d; }
function dayDiff(a, b) { return Math.round((a - b) / 86400000); }

let toastTimer = null;
function toast(msg, isErr) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('err', !!isErr);
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3200);
}

function confirmDlg(title, text) {
  return new Promise((resolve) => {
    $('#confirmTitle').textContent = title;
    $('#confirmText').textContent = text;
    $('#confirmModal').classList.remove('hidden');
    const yes = $('#confirmNo');
    const onClose = (v) => {
      $('#confirmYes').onclick = null; $('#confirmNo').onclick = null;
      $('#confirmModal').classList.add('hidden');
      resolve(v);
    };
    $('#confirmYes').onclick = () => onClose(true);
    $('#confirmNo').onclick = () => onClose(false);
  });
}

async function api(path, opts) {
  opts = opts || {};
  const doFetch = () => fetch('/api/' + path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: Object.assign(
      { 'Content-Type': 'application/json' },
      state.token ? { 'Authorization': 'Bearer ' + state.token } : {},
      opts.headers || {}
    ),
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  let res;
  try {
    res = await doFetch();
  } catch (e) {
    // бесплатный хостинг может «спать» — ждём пробуждения и повторяем запрос
    await new Promise(r => setTimeout(r, 4000));
    res = await doFetch();
  }
  let data = null;
  try { data = await res.json(); } catch (e) {}
  if (res.status === 401) { logout(false); throw new Error('Сессия истекла — войдите снова'); }
  if (!res.ok) throw new Error((data && data.error) || ('Ошибка ' + res.status));
  return data;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    // фолбэк
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e2) {}
    document.body.removeChild(ta);
    return ok;
  }
}

/* ================= Авторизация ================= */
function logout(callApi) {
  state.token = null;
  state.me = null;
  storage.removeItem('crm_token');
  $('#appScreen').classList.add('hidden');
  $('#authScreen').classList.remove('hidden');
  if (callApi !== false) toast('Вы вышли');
}

async function doLogin(name, password) {
  const r = await api('auth/login', { body: { name, password } });
  state.token = r.token;
  state.me = r.user;
  storage.setItem('crm_token', r.token);
  enterApp();
}

async function doRegister(invite, name, password) {
  const r = await api('auth/register', { body: { invite, name, password } });
  state.token = r.token;
  state.me = r.user;
  storage.setItem('crm_token', r.token);
  enterApp();
}

/* ================= Данные ================= */
async function loadCity(city) {
  const r = await api('state?city=' + city);
  state.data[city] = r;
  return r;
}

async function refresh() {
  try {
    await Promise.all([loadCity('chelyabinsk'), loadCity('novosibirsk')]);
    renderAll();
  } catch (e) {
    toast(e.message, true);
  }
}

function cur() { return state.data[state.city]; }
function ordersOf(status) {
  const d = cur();
  if (!d) return [];
  return d.orders.filter(o => status === 'pending' ? o.status !== 'shipped' : o.status === 'shipped');
}

/* ================= Сортировка и фильтр ================= */
function sortList(list) {
  const arr = list.slice();
  const od = (o) => new Date(o.orderDate || o.createdAt).getTime();
  if (state.sort === 'date_desc') arr.sort((a, b) => od(b) - od(a));
  else if (state.sort === 'date_asc') arr.sort((a, b) => od(a) - od(b));
  else if (state.sort === 'deadline') arr.sort((a, b) => {
    const da = a.deadlineAt ? new Date(a.deadlineAt).getTime() : Infinity;
    const db_ = b.deadlineAt ? new Date(b.deadlineAt).getTime() : Infinity;
    return da - db_;
  });
  else if (state.sort === 'dir') {
    const d = cur();
    const name = (id) => {
      const dd = d && d.directions.find(x => x.id === id);
      return dd ? dd.name.toLowerCase() : 'яя';
    };
    arr.sort((a, b) => {
      const na = name(a.directionId), nb = name(b.directionId);
      if (na !== nb) return na < nb ? -1 : 1;
      return od(b) - od(a);
    });
  }
  return arr.filter(o => !state.dirFilter || o.directionId === state.dirFilter);
}

function deadlineChip(o) {
  if (o.status === 'shipped') return '<span class="status-chip chip-ok">отгружён</span>';
  if (!o.deadlineAt) return '<span class="dir-none">—</span>';
  const dl = new Date(o.deadlineAt); dl.setHours(0, 0, 0, 0);
  const t = todayStart();
  const diff = dayDiff(dl, t);
  if (diff < 0) return '<span class="status-chip chip-over">просрочен ' + (-diff) + ' дн.</span>';
  if (diff === 0) return '<span class="status-chip chip-soon">сегодня</span>';
  if (o.softDeadlineAt && new Date(o.softDeadlineAt) <= t) return '<span class="status-chip chip-soon">осталось ' + diff + ' дн.</span>';
  return '<span class="status-chip chip-ok">' + diff + ' дн.</span>';
}
function isOverdue(o) {
  if (o.status === 'shipped' || !o.deadlineAt) return false;
  const dl = new Date(o.deadlineAt); dl.setHours(0, 0, 0, 0);
  return dl < todayStart();
}

/* ================= Рендер ================= */
function dirBadge(d) {
  if (!d) return '<span class="dir-none">—</span>';
  return '<span class="dir-badge" style="background:' + esc(d.color) + '">' + esc(d.name) + '</span>';
}

function renderCounts() {
  for (const c of ['chelyabinsk', 'novosibirsk']) {
    const d = state.data[c];
    const n = d ? d.orders.filter(o => o.status !== 'shipped').length : 0;
    $(c === 'chelyabinsk' ? '#cntChelyabinsk' : '#cntNovosibirsk').textContent = n;
  }
}

function renderDirFilter() {
  const d = cur();
  const sel = $('#dirFilter');
  const val = state.dirFilter;
  sel.innerHTML = '<option value="">Все направления</option>' +
    ((d && d.directions) || []).map(x =>
      '<option value="' + esc(x.id) + '">' + esc(x.name) + '</option>').join('');
  sel.value = val;
  if (sel.value !== val) { state.dirFilter = ''; sel.value = ''; }
}

function renderPending() {
  const body = $('#pendBody');
  const d = cur();
  const list = sortList(ordersOf('pending'));
  $('#pendCount').textContent = '(' + ordersOf('pending').length + ')';
  $('#pendEmpty').classList.toggle('hidden', list.length > 0);

  body.innerHTML = list.map(o => {
    const dir = d.directions.find(x => x.id === o.directionId);
    const sel = state.selected.has(o.id) ? ' row-selected' : '';
    const urg = o.urgent ? ' row-urgent' : '';
    const overdue = isOverdue(o) ? ' num-over' : '';
    return '<tr data-id="' + o.id + '" class="' + urg + sel + '">' +
      '<td class="col-check"><input type="checkbox" class="row-check" data-id="' + o.id + '"' + (state.selected.has(o.id) ? ' checked' : '') + '></td>' +
      '<td><b>' + esc(o.number || '—') + '</b></td>' +
      '<td>' + fmtDateShort(o.orderDate) + '</td>' +
      '<td>' + esc((o.product || '').slice(0, 22)) + '</td>' +
      '<td class="num">' + fmtMoney(o.price) + '</td>' +
      '<td class="num">' + (o.markup != null ? fmtMoney(o.markup) : '—') + '</td>' +
      '<td>' + dirBadge(dir) + '</td>' +
      '<td class="num"><b>' + fmtMoney(o.total) + '</b></td>' +
      '<td class="' + overdue.trim() + '">' + deadlineChip(o) + '</td>' +
      '</tr>';
  }).join('');

  // итоги
  const tot = $('#pendTotals');
  if (list.length) {
    const sp = list.reduce((s, o) => s + (o.price || 0), 0);
    const sm = list.reduce((s, o) => s + (o.markup || 0), 0);
    const st = list.reduce((s, o) => s + (o.total || 0), 0);
    tot.hidden = false;
    tot.innerHTML = '<span>Σ товаров: <b>' + fmtMoney(sp) + ' ₽</b></span>' +
      '<span>Σ наценок: <b>' + fmtMoney(sm) + ' ₽</b></span>' +
      '<span>Σ итого: <b>' + fmtMoney(st) + ' ₽</b></span>';
  } else tot.hidden = true;

  // синхронизация «выбрать все»
  const all = list.length > 0 && list.every(o => state.selected.has(o.id));
  $('#checkAll').checked = all;
}

function renderShipped() {
  const body = $('#shipBody');
  const d = cur();
  const curSheet = (d.sheets || []).find(s => !s.endedAt);
  let list = ordersOf('shipped');
  if (curSheet) list = list.filter(o => o.sheetId === curSheet.id);
  list.sort((a, b) => new Date(b.shippedAt) - new Date(a.shippedAt));
  $('#shipCount').textContent = '(' + list.length + ')';
  $('#shipEmpty').classList.toggle('hidden', list.length > 0);

  body.innerHTML = list.map(o => {
    const dir = d.directions.find(x => x.id === o.directionId);
    return '<tr data-id="' + o.id + '">' +
      '<td><b>' + esc(o.number || '—') + '</b></td>' +
      '<td>' + fmtDateShort(o.orderDate) + '</td>' +
      '<td>' + esc((o.product || '').slice(0, 22)) + '</td>' +
      '<td class="num">' + fmtMoney(o.price) + '</td>' +
      '<td class="num">' + (o.markup != null ? fmtMoney(o.markup) : '—') + '</td>' +
      '<td>' + dirBadge(dir) + '</td>' +
      '<td class="num"><b>' + fmtMoney(o.total) + '</b></td>' +
      '<td>' + fmtDateTime(o.shippedAt) + '</td>' +
      '</tr>';
  }).join('');

  const tot = $('#shipTotals');
  if (list.length) {
    const sp = list.reduce((s, o) => s + (o.price || 0), 0);
    const sm = list.reduce((s, o) => s + (o.markup || 0), 0);
    const st = list.reduce((s, o) => s + (o.total || 0), 0);
    tot.hidden = false;
    tot.innerHTML = '<span>Σ товаров: <b>' + fmtMoney(sp) + ' ₽</b></span>' +
      '<span>Σ наценок: <b>' + fmtMoney(sm) + ' ₽</b></span>' +
      '<span>Σ итого: <b>' + fmtMoney(st) + ' ₽</b></span>';
  } else tot.hidden = true;
}

function renderMonths() {
  const d = cur();
  const shipped = ordersOf('shipped');
  const byMonth = {};
  for (const o of shipped) {
    if (!o.shippedAt) continue;
    const x = new Date(o.shippedAt);
    const key = x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0');
    (byMonth[key] = byMonth[key] || []).push(o);
  }
  const keys = Object.keys(byMonth).sort().reverse();
  $('#monthList').innerHTML = keys.map(k => {
    const [y, m] = k.split('-').map(Number);
    const list = byMonth[k].sort((a, b) => new Date(b.shippedAt) - new Date(a.shippedAt));
    const st = list.reduce((s, o) => s + (o.total || 0), 0);
    const sm = list.reduce((s, o) => s + (o.markup || 0), 0);
    return '<div class="month-item" data-month="' + k + '">' +
      '<div class="month-head"><span>' + MONTHS_RU[m - 1] + ' ' + y + ' · ' + list.length + ' шт.</span>' +
      '<span class="m-sum">Σ ' + fmtMoney(st) + ' ₽ · наценки ' + fmtMoney(sm) + ' ₽ ▸</span></div>' +
      '<div class="month-body">' +
      list.map(o => '<div class="m-row" data-id="' + o.id + '"><span><b>' + esc(o.number || '—') + '</b> · ' +
        esc((o.product || '').slice(0, 26)) + '</span><span>' + fmtMoney(o.total) + ' ₽</span></div>').join('') +
      '<div class="m-actions"><button class="btn btn-sm btn-export-month" data-month="' + k + '">⬇ CSV за ' + MONTHS_RU[m - 1] + '</button></div>' +
      '</div></div>';
  }).join('') || '<div class="empty">Отгруженных за месяц пока нет</div>';
}

function renderCopyBar() {
  const n = state.selected.size;
  $('#copyBar').classList.toggle('hidden', n === 0);
  $('#copySelCount').textContent = 'Выбрано: ' + n;
}

function renderAll() {
  renderCounts();
  renderDirFilter();
  renderPending();
  renderShipped();
  renderMonths();
  renderCopyBar();
}

/* ================= Добавление заявки ================= */
function looksLikeOrder(text) {
  if (!text || text.trim().length < 20) return false;
  const p = CRMParser.parse(text, { city: state.city });
  return !!(p.number || (p.present && p.present.mapUrl));
}

async function addOrder(raw) {
  const r = await api('orders', { body: { city: state.city, raw } });
  if (r.mode === 'updated') toast('Заказ ' + (r.order.number || '') + ' обновлён');
  else toast('Заказ ' + (r.order.number || '—') + ' добавлен');
  if (r.warnings && r.warnings.length) setTimeout(() => toast('⚠ ' + r.warnings.join(', ')), 1400);
  $('#pasteArea').value = '';
  try { storage.setItem('crm_last_raw', raw); } catch (e) {}
  state.clipRaw = null;
  $('#clipBanner').classList.add('hidden');
  await refresh();
  return r;
}

function showClipBanner(raw, source) {
  if (!raw || raw === state.clipRaw) return;
  if (!looksLikeOrder(raw)) return;
  state.clipRaw = raw;
  const p = CRMParser.parse(raw, { city: state.city });
  $('#clipBannerText').textContent = (source === 'share' ? 'Получена заявка' : 'В буфере заявка') +
    (p.number ? ' ' + p.number : '') + ' — добавить?';
  $('#clipBanner').classList.remove('hidden');
}

async function checkClipboard(source) {
  try {
    const text = await navigator.clipboard.readText();
    if (text && text !== storage.getItem('crm_last_raw')) showClipBanner(text, source);
  } catch (e) {
    /* нет доступа — просто игнорируем */
  }
}

/* ================= Копирование ================= */
async function copyOneFlow(ids) {
  state.copyList = ids.map(id => findOrder(id)).filter(Boolean);
  if (!state.copyList.length) return;
  state.copyIdx = 0;
  $('#copyFlow').classList.remove('hidden');
  await showCopyStep();
}
async function showCopyStep() {
  const o = state.copyList[state.copyIdx];
  if (!o) { $('#copyFlow').classList.add('hidden'); toast('Скопировано ' + state.copyList.length + ' заявок'); return; }
  $('#copyFlowTitle').textContent = 'Копирование ' + (state.copyIdx + 1) + ' из ' + state.copyList.length + ' · ' + (o.number || '');
  $('#copyFlowText').textContent = o.raw || '';
  const ok = await copyText(o.raw || '');
  if (!ok) toast('Не удалось скопировать — выделите текст вручную', true);
  else toast('Скопировано: ' + (o.number || ''));
}
function findOrder(id) {
  const d = cur();
  return d && d.orders.find(o => o.id === id);
}

/* ================= Карточка заказа ================= */
function openOrder(id) {
  state.editing = false;
  renderOrderCard(id);
  $('#orderModal').classList.remove('hidden');
}
function closeOrder() {
  $('#orderModal').classList.add('hidden');
}

function renderOrderCard(id) {
  const d = cur();
  const o = findOrder(id);
  if (!o) { closeOrder(); return; }
  const dir = d.directions.find(x => x.id === o.directionId);
  const comments = (d.comments || []).filter(c => c.orderId === o.id);
  const responsible = (d.users || []).find(u => u.id === o.responsibleId);
  const shippedBy = (d.users || []).find(u => u.id === o.shippedBy);
  const hist = (o.history || []).slice(-5).reverse();

  const grid = state.editing ? editGrid(o, d) : (
    '<div class="oc-grid">' +
    cell('Дата заявки', fmtDateFull(o.orderDate)) +
    cell('Телефон', o.phone ? '<a href="tel:' + esc(o.phone) + '" style="color:var(--primary)">' + esc(o.phone) + '</a>' : '—') +
    cell('Товар', esc(o.product || '—')) +
    cell('Цена', fmtMoney(o.price) + ' ₽') +
    cell('Наценка', (o.markup != null ? fmtMoney(o.markup) + ' ₽' : '—') + (o.markupSource === 'auto' ? ' <small>(авто)</small>' : o.markupSource === 'text' ? ' <small>(из заявки)</small>' : '')) +
    cell('Доставка', o.delivery != null ? fmtMoney(o.delivery) + ' ₽' : '—') +
    cell('Итого', '<b>' + fmtMoney(o.total) + ' ₽</b>') +
    cell('Направление', dirBadge(dir)) +
    cell('Срок', deadlineChip(o) + (o.deadlineAt ? ' <small>' + fmtDateFull(o.deadlineAt) + '</small>' : '')) +
    cell('Ответственный', esc(responsible ? responsible.name : '—')) +
    (o.status === 'shipped' ? cell('Отгружен', fmtDateTime(o.shippedAt) + (shippedBy ? ' · ' + esc(shippedBy.name) : '')) : '') +
    (o.addrCity || o.address ? '<div class="oc-addr"><div class="k">Адрес</div>' + esc([o.address, o.addrCity].filter(Boolean).join(', ')) + '</div>' : '') +
    '</div>'
  );

  const histHtml = hist.length ? '<div class="oc-comments"><h4>История изменений</h4>' +
    hist.map(h => '<div class="comment"><div>' + esc(Object.keys(h.changes).join(', ')) + '</div><div class="c-meta">' +
      fmtDateTime(h.at) + '</div></div>').join('') + '</div>' : '';

  $('#orderCard').innerHTML =
    '<div class="oc-head">' +
    '<div><div class="oc-num">' + esc(o.number || 'Без номера') + (o.urgent ? ' <span class="status-chip chip-over">срочно</span>' : '') + '</div>' +
    '<div class="oc-date">' + fmtDateFull(o.orderDate) + ' · ' + (o.status === 'shipped' ? 'отгружен' : 'не отгружён') + '</div></div>' +
    '<button class="icon-btn" id="ocClose">✕</button></div>' +
    grid +
    '<div class="oc-actions">' +
    (o.status === 'shipped'
      ? '<button class="btn" id="ocUnship">↩ Вернуть в неотгруженные</button>'
      : '<button class="btn btn-green" id="ocShip">✓ Отгружен</button>') +
    '<button class="btn" id="ocCopy">📋 Копировать</button>' +
    '<button class="btn" id="ocRoute">🗺 Маршрут</button>' +
    '<button class="btn urgent-toggle' + (o.urgent ? ' on' : '') + '" id="ocUrgent">' + (o.urgent ? 'Срочно ✓' : 'Срочно') + '</button>' +
    '<button class="btn" id="ocEdit">' + (state.editing ? 'Отмена' : '✎ Редактировать') + '</button>' +
    '<button class="btn btn-danger" id="ocDelete">🗑 Удалить</button>' +
    '</div>' +
    '<div class="oc-comments"><h4>Комментарии (' + comments.length + ')</h4>' +
    comments.map(c => {
      const u = (d.users || []).find(x => x.id === c.userId);
      return '<div class="comment">' + esc(c.text) + '<div class="c-meta">' + esc(u ? u.name : '') + ' · ' + fmtDateTime(c.at) + '</div></div>';
    }).join('') +
    '<div class="comment-form"><input type="text" id="cInput" placeholder="Комментарий…"><button class="btn btn-primary btn-sm" id="cSend">→</button></div></div>' +
    histHtml;

  // обработчики
  $('#ocClose').onclick = closeOrder;
  const ship = $('#ocShip'); if (ship) ship.onclick = () => shipOrder(o.id, true);
  const unship = $('#ocUnship'); if (unship) unship.onclick = () => shipOrder(o.id, false);
  $('#ocCopy').onclick = async () => {
    const ok = await copyText(o.raw || '');
    toast(ok ? 'Заявка скопирована в исходном виде' : 'Не удалось скопировать', !ok);
  };
  $('#ocRoute').onclick = () => {
    let url = o.mapUrl || '';
    if (o.lat != null && o.lon != null) url = 'https://yandex.ru/maps/?ll=' + o.lon + ',' + o.lat + '&z=16';
    if (!url) { toast('Нет ссылки на карту', true); return; }
    openUrl(url);
  };
  $('#ocUrgent').onclick = async () => {
    try { await api('orders/' + o.id, { method: 'PATCH', body: { urgent: !o.urgent } }); await refresh(); renderOrderCard(o.id); }
    catch (e) { toast(e.message, true); }
  };
  $('#ocEdit').onclick = () => { state.editing = !state.editing; renderOrderCard(o.id); };
  $('#ocDelete').onclick = async () => {
    const ok = await confirmDlg('Удалить заказ?', (o.number || '') + ' — будет перемещён в архив удалённых');
    if (!ok) return;
    try { await api('orders/' + o.id, { method: 'DELETE' }); closeOrder(); await refresh(); toast('Заказ удалён'); }
    catch (e) { toast(e.message, true); }
  };
  $('#cSend').onclick = sendComment;
  $('#cInput').addEventListener('keydown', e => { if (e.key === 'Enter') sendComment(); });

  if (state.editing) bindEdit(o, d);

  async function sendComment() {
    const inp = $('#cInput');
    const text = inp.value.trim();
    if (!text) return;
    try { await api('orders/' + o.id + '/comments', { body: { text } }); inp.value = ''; await refresh(); renderOrderCard(o.id); }
    catch (e) { toast(e.message, true); }
  }
}

function cell(k, v) {
  return '<div><div class="k">' + k + '</div><div class="v">' + v + '</div></div>';
}

function editGrid(o, d) {
  const dirs = (d.directions || []).map(x =>
    '<option value="' + x.id + '"' + (x.id === o.directionId ? ' selected' : '') + '>' + esc(x.name) + '</option>').join('');
  const users = (d.users || []).map(u =>
    '<option value="' + u.id + '"' + (u.id === o.responsibleId ? ' selected' : '') + '>' + esc(u.name) + '</option>').join('');
  const dl = o.deadlineAt ? o.deadlineAt.slice(0, 10) : '';
  return '<div class="oc-edit-grid">' +
    '<label>№ заказа<input type="text" id="eNumber" value="' + esc(o.number || '') + '"></label>' +
    '<label>Дата заявки<input type="date" id="eDate" value="' + (o.orderDate ? o.orderDate.slice(0, 10) : '') + '"></label>' +
    '<label>Телефон<input type="text" id="ePhone" value="' + esc(o.phone || '') + '"></label>' +
    '<label>Товар<input type="text" id="eProduct" value="' + esc(o.product || '') + '"></label>' +
    '<label>Цена<input type="number" id="ePrice" value="' + (o.price != null ? o.price : '') + '"></label>' +
    '<label>Доставка<input type="number" id="eDelivery" value="' + (o.delivery != null ? o.delivery : '') + '"></label>' +
    '<label>Итого<input type="number" id="eTotal" value="' + (o.total != null ? o.total : '') + '"></label>' +
    '<label>Наценка<input type="number" id="eMarkup" value="' + (o.markup != null ? o.markup : '') + '"></label>' +
    '<label>Срок отгрузки<input type="date" id="eDeadline" value="' + dl + '"></label>' +
    '<label>Направление<select id="eDir"><option value="">— нет —</option>' + dirs + '</select></label>' +
    '<label>Ответственный<select id="eResp">' + users + '</select></label>' +
    '<label class="full">Адрес<input type="text" id="eAddr" value="' + esc(o.address || '') + '"></label>' +
    '<div class="full modal-actions"><button class="btn" id="eCancel">Отмена</button><button class="btn btn-primary" id="eSave">Сохранить</button></div>' +
    '</div>';
}

function bindEdit(o, d) {
  $('#eCancel').onclick = () => { state.editing = false; renderOrderCard(o.id); };
  $('#eSave').onclick = async () => {
    const body = {
      number: $('#eNumber').value.trim() || null,
      orderDate: $('#eDate').value ? new Date($('#eDate').value).toISOString() : null,
      phone: $('#ePhone').value.trim() || null,
      product: $('#eProduct').value.trim() || null,
      price: $('#ePrice').value === '' ? null : Number($('#ePrice').value),
      delivery: $('#eDelivery').value === '' ? null : Number($('#eDelivery').value),
      total: $('#eTotal').value === '' ? null : Number($('#eTotal').value),
      markup: $('#eMarkup').value === '' ? null : Number($('#eMarkup').value),
      deadlineAt: $('#eDeadline').value ? new Date($('#eDeadline').value).toISOString() : null,
      directionId: $('#eDir').value || null,
      responsibleId: $('#eResp').value || null,
      address: $('#eAddr').value.trim() || null
    };
    try {
      await api('orders/' + o.id, { method: 'PATCH', body });
      state.editing = false;
      await refresh();
      renderOrderCard(o.id);
      toast('Сохранено');
    } catch (e) { toast(e.message, true); }
  };
}

async function shipOrder(id, ship) {
  const o = findOrder(id);
  try {
    await api('orders/' + id + (ship ? '/ship' : '/unship'), { method: 'POST', body: {} });
    closeOrder();
    await refresh();
    toast(ship
      ? 'Заказ ' + (o && o.number ? o.number : '') + ' отгружён ✓'
      : 'Заказ возвращён в неотгружённые');
  } catch (e) { toast(e.message, true); }
}

/* ================= События UI ================= */
function bindUI() {
  // вкладки городов
  $$('.city-tab').forEach(btn => {
    btn.onclick = () => {
      state.city = btn.dataset.city;
      state.selected.clear();
      state.dirFilter = '';
      storage.setItem('crm_city', state.city);
      $$('.city-tab').forEach(b => b.classList.toggle('active', b === btn));
      renderAll();
    };
  });

  // авторизация
  $$('.auth-tab').forEach(t => t.onclick = () => {
    $$('.auth-tab').forEach(x => x.classList.toggle('active', x === t));
    $('#loginForm').classList.toggle('hidden', t.dataset.authTab !== 'login');
    $('#registerForm').classList.toggle('hidden', t.dataset.authTab !== 'register');
  });
  // Вход/регистрация без <form>: в sandboxed-iframe отправка форм заблокирована
  $('#loginBtn').onclick = async () => {
    try { await doLogin($('#loginName').value, $('#loginPass').value); }
    catch (err) { $('#authError').textContent = err.message; $('#authError').classList.remove('hidden'); }
  };
  $('#regBtn').onclick = async () => {
    try { await doRegister($('#regInvite').value.trim(), $('#regName').value.trim(), $('#regPass').value); }
    catch (err) { $('#authError').textContent = err.message; $('#authError').classList.remove('hidden'); }
  };
  const enterNav = (input, btn) => input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); btn.click(); }
  });
  enterNav($('#loginName'), $('#loginBtn'));
  enterNav($('#loginPass'), $('#loginBtn'));
  enterNav($('#regInvite'), $('#regBtn'));
  enterNav($('#regName'), $('#regBtn'));
  enterNav($('#regPass'), $('#regBtn'));
  $('#btnLogout').onclick = () => logout(true);

  // вставка
  $('#btnAddOrder').onclick = async () => {
    const raw = $('#pasteArea').value.trim();
    if (!raw) { toast('Вставьте текст заявки', true); return; }
    try { await addOrder(raw); } catch (e) { toast(e.message, true); }
  };
  $('#btnFromClipboard').onclick = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text) { toast('Буфер пуст — скопируйте сообщение', true); return; }
      $('#pasteArea').value = text;
      await addOrder(text);
    } catch (e) {
      toast('Нет доступа к буферу — вставьте вручную в поле', true);
      $('#pasteArea').focus();
    }
  };
  $('#clipAdd').onclick = async () => {
    if (!state.clipRaw) return;
    try { await addOrder(state.clipRaw); } catch (e) { toast(e.message, true); }
  };
  $('#clipDismiss').onclick = () => { state.clipRaw = null; $('#clipBanner').classList.add('hidden'); };

  // сортировка/фильтр
  $('#sortSel').onchange = () => { state.sort = $('#sortSel').value; renderPending(); };
  $('#dirFilter').onchange = () => { state.dirFilter = $('#dirFilter').value; renderPending(); };

  // таблица: клики
  $('#pendBody').addEventListener('click', (e) => {
    const chk = e.target.closest('.row-check');
    if (chk) {
      e.stopPropagation();
      if (chk.checked) state.selected.add(chk.dataset.id);
      else state.selected.delete(chk.dataset.id);
      renderPending(); renderCopyBar();
      return;
    }
    const tr = e.target.closest('tr[data-id]');
    if (tr) openOrder(tr.dataset.id);
  });
  $('#shipBody').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (tr) openOrder(tr.dataset.id);
  });
  $('#checkAll').onchange = () => {
    const list = sortList(ordersOf('pending'));
    if ($('#checkAll').checked) list.forEach(o => state.selected.add(o.id));
    else state.selected.clear();
    renderPending(); renderCopyBar();
  };

  // месяцы
  $('#monthList').addEventListener('click', async (e) => {
    const exp = e.target.closest('.btn-export-month');
    if (exp) { exportCsv('month', exp.dataset.month); return; }
    const row = e.target.closest('.m-row');
    if (row) { openOrder(row.dataset.id); return; }
    const head = e.target.closest('.month-head');
    if (head) head.parentElement.classList.toggle('open');
  });

  // массовое копирование
  $('#btnClearSel').onclick = () => { state.selected.clear(); $('#checkAll').checked = false; renderPending(); renderCopyBar(); };
  $('#btnCopyMany').onclick = () => copyOneFlow(Array.from(state.selected));
  $('#btnCopyAll').onclick = async () => {
    const list = Array.from(state.selected).map(findOrder).filter(Boolean);
    if (!list.length) return;
    const text = list.map(o => o.raw || '').join('\n\n');
    const ok = await copyText(text);
    toast(ok ? 'Скопировано ' + list.length + ' заявок одним блоком' : 'Ошибка копирования', !ok);
  };
  $('#copyFlowNext').onclick = () => { state.copyIdx++; showCopyStep(); };
  $('#copyFlowBack').onclick = () => { state.copyIdx = Math.max(0, state.copyIdx - 1); showCopyStep(); };

  // лист отгруженных
  $('#btnResetSheet').onclick = async () => {
    const ok = await confirmDlg('Новый лист?', 'Текущий лист отгруженных закроется и уйдёт в историю (его можно будет выгрузить позже).');
    if (!ok) return;
    try { await api('sheets/reset', { body: { city: state.city } }); await refresh(); toast('Начат новый лист'); }
    catch (e) { toast(e.message, true); }
  };
  $('#btnExportCurrent').onclick = () => exportCsv('current');

  // направления
  $('#dirSave').onclick = async () => {
    const name = $('#dirName').value.trim();
    if (!name) { toast('Введите название', true); return; }
    const color = ($('#colorRow .color-dot.sel') || {}).dataset ? $('#colorRow .color-dot.sel').dataset.color : COLORS[0];
    const city = $('#dirBoth').checked ? 'both' : state.city;
    try {
      await api('directions', { body: { name, color, city } });
      $('#directionModal').classList.add('hidden');
      $('#dirName').value = '';
      await refresh();
      toast('Направление создано');
    } catch (e) { toast(e.message, true); }
  };
  $('#dirCancel').onclick = () => $('#directionModal').classList.add('hidden');

  // приглашения
  $('#btnInvites').onclick = openInvites;
  $('#inviteClose').onclick = () => $('#invitesModal').classList.add('hidden');
  $('#inviteCreate').onclick = async () => {
    try { await api('invites', { body: {} }); await loadInvites(); toast('Код создан'); }
    catch (e) { toast(e.message, true); }
  };

  // бэкап/восстановление базы (админ)
  $('#btnExportDb').onclick = () => {
    openUrl('/api/export-db?token=' + encodeURIComponent(state.token || ''));
  };
  $('#btnImportDb').onclick = () => $('#importDbFile').click();
  $('#importDbFile').onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const ok = await confirmDlg('Загрузить базу?', 'Все текущие данные на сервере будут заменены содержимым этого файла.');
    if (!ok) return;
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      const r = await api('import-db', { body: { data } });
      toast('База восстановлена: заказов ' + r.orders + ', сотрудников ' + r.users);
      $('#invitesModal').classList.add('hidden');
      await refresh();
    } catch (err) { toast('Ошибка: ' + err.message, true); }
  };

  // закрытие модалок по фону
  ['orderModal', 'confirmModal', 'directionModal', 'invitesModal', 'copyFlow'].forEach(id => {
    const m = $('#' + id);
    m.addEventListener('click', (e) => { if (e.target === m) m.classList.add('hidden'); });
  });

  // буфер обмена при открытии
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.token) checkClipboard('visibility');
  });

  // диплинк «поделиться» (share_target)
  const sp = new URLSearchParams(location.search);
  const shared = sp.get('text') || sp.get('title');
  if (shared) {
    try { history.replaceState({}, '', '/'); } catch (e) {}
    setTimeout(() => showClipBanner(shared, 'share'), 500);
  }
}

function exportCsv(mode, value) {
  const q = new URLSearchParams({ city: state.city, mode, token: state.token || '' });
  if (value) q.set('value', value);
  openUrl('/api/export?' + q.toString());
}

/* ================= Приглашения ================= */
async function loadInvites() {
  const r = await api('invites');
  $('#inviteList').innerHTML = r.invites.map(i =>
    '<div class="invite-item"><div><code>' + esc(i.code) + '</code>' +
    '<div class="c-meta" style="color:var(--muted);font-size:11px">использован: ' + (i.usedCount || 0) + ' раз</div></div>' +
    (i.active
      ? '<button class="btn btn-sm btn-danger inv-del" data-code="' + esc(i.code) + '">Отозвать</button>'
      : '<span style="color:var(--muted)">отозван</span>') +
    '</div>').join('');
  $$('.inv-del').forEach(b => b.onclick = async () => {
    try { await api('invites/' + b.dataset.code, { method: 'DELETE' }); await loadInvites(); } catch (e) { toast(e.message, true); }
  });
}
async function openInvites() {
  $('#invitesModal').classList.remove('hidden');
  await loadInvites();
}

/* ================= Направления: быстрое меню ================= */
function openDirectionPicker(orderId, anchor) {
  const d = cur();
  const o = findOrder(orderId);
  if (!o) return;
  // простой циклический выбор + кнопка создания
  const modal = $('#directionModal');
  $('#dirName').value = '';
  $('#dirBoth').checked = true;
  modal.classList.remove('hidden');
  $('#dirSave').onclick = async () => {
    const name = $('#dirName').value.trim();
    if (!name) { toast('Введите название', true); return; }
    const sel = $('#colorRow .color-dot.sel');
    const color = sel ? sel.dataset.color : COLORS[0];
    const city = $('#dirBoth').checked ? 'both' : state.city;
    try {
      const r = await api('directions', { body: { name, color, city } });
      await api('orders/' + orderId, { method: 'PATCH', body: { directionId: r.direction.id } });
      modal.classList.add('hidden');
      await refresh();
      renderOrderCard(orderId);
      toast('Направление назначено');
    } catch (e) { toast(e.message, true); }
  };
}

/* ================= Инициализация ================= */
async function enterApp() {
  $('#authScreen').classList.add('hidden');
  $('#appScreen').classList.remove('hidden');
  $$('.city-tab').forEach(b => b.classList.toggle('active', b.dataset.city === state.city));
  if (state.me && state.me.role === 'admin') $('#btnInvites').hidden = false;
  await refresh();
  checkClipboard('start');
  connectSSE();
}

let es = null;
function connectSSE() {
  if (es) { es.close(); es = null; }
  if (!state.token) return;
  es = new EventSource('/api/stream?token=' + encodeURIComponent(state.token));
  es.onmessage = () => { refresh(); };
  es.onerror = () => {
    es.close(); es = null;
    setTimeout(connectSSE, 5000);
  };
}

async function init() {
  bindUI();
  // цветовые точки
  $('#colorRow').innerHTML = COLORS.map((c, i) =>
    '<div class="color-dot' + (i === 0 ? ' sel' : '') + '" data-color="' + c + '" style="background:' + c + '"></div>').join('');
  $$('#colorRow .color-dot').forEach(d => d.onclick = () => {
    $$('#colorRow .color-dot').forEach(x => x.classList.remove('sel'));
    d.classList.add('sel');
  });

  // кнопка создания направления в фильтре
  const addDirBtn = document.createElement('button');
  addDirBtn.className = 'btn btn-sm';
  addDirBtn.textContent = '+ Направление';
  addDirBtn.style.marginLeft = '6px';
  addDirBtn.onclick = () => {
    $('#dirName').value = '';
    $('#directionModal').classList.remove('hidden');
    // переопределяем сохранение — простое создание без назначения
    $('#dirSave').onclick = async () => {
      const name = $('#dirName').value.trim();
      if (!name) { toast('Введите название', true); return; }
      const sel = $('#colorRow .color-dot.sel');
      const color = sel ? sel.dataset.color : COLORS[0];
      const city = $('#dirBoth').checked ? 'both' : state.city;
      try {
        await api('directions', { body: { name, color, city } });
        $('#directionModal').classList.add('hidden');
        await refresh();
        toast('Направление создано');
      } catch (e) { toast(e.message, true); }
    };
  };
  $('#dirFilter').insertAdjacentElement('afterend', addDirBtn);

  if (state.token) {
    try {
      await refresh();
      enterApp();
    } catch (e) {
      logout(false);
    }
  } else {
    $('#authScreen').classList.remove('hidden');
  }

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
}

init();
