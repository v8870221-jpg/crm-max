#!/usr/bin/env node
/* CRM заявок — сервер (zero dependencies: Node >= 18) */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const parser = require('./parser.js');

const PORT = parseInt(process.env.PORT || '8080', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUB_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.csv': 'text/csv; charset=utf-8'
};

/* ---------- Хранилище ---------- */
let db = null;

function uid(prefix) {
  return (prefix || '') + crypto.randomBytes(8).toString('hex');
}

function defaultSettings() {
  return {
    cityDefaults: { chelyabinsk: 21, novosibirsk: 7 },
    softDays: { chelyabinsk: 14 },
    markupRules: parser.MARKUP_RULES
  };
}

function seed() {
  const pass = crypto.randomBytes(4).toString('hex');
  const invite = crypto.randomBytes(4).toString('hex');
  db = {
    secret: crypto.randomBytes(32).toString('hex'),
    version: 1,
    users: [{
      id: uid('u_'), name: 'admin', role: 'admin',
      passHash: hashPassword(pass), createdAt: new Date().toISOString(), active: true
    }],
    invites: [{ code: invite, createdAt: new Date().toISOString(), createdBy: null, active: true, usedCount: 0 }],
    orders: [],
    directions: [
      { id: uid('d_'), name: 'Гранд', color: '#2563eb', city: 'both', createdAt: new Date().toISOString(), createdBy: null, active: true }
    ],
    sheets: [],
    comments: [],
    events: [],
    settings: defaultSettings()
  };
  const creds = 'Логин: admin\nПароль: ' + pass + '\nКод-приглашение: ' + invite + '\n';
  try {
    fs.writeFileSync(path.join(DATA_DIR, 'CREDS.txt'), creds, 'utf8');
  } catch (e) {}
  console.log('=== Первый запуск ===\n' + creds);
}

function load() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(DB_FILE)) {
      db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      if (!db.settings) db.settings = defaultSettings();
      return;
    }
  } catch (e) {
    console.error('Ошибка чтения базы:', e.message);
  }
  seed();
  save();
}

function save() {
  db.version = (db.version || 0) + 1;
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db), 'utf8');
  fs.renameSync(tmp, DB_FILE);
}

/* ---------- Пароли и токены ---------- */
function hashPassword(pass) {
  const salt = crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(String(pass), salt, 64).toString('hex');
  return salt + ':' + h;
}
function verifyPassword(pass, stored) {
  if (!stored || stored.indexOf(':') < 0) return false;
  const [salt, h] = stored.split(':');
  const test = crypto.scryptSync(String(pass), salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(test, 'hex'));
}
function signToken(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', db.secret).update(body).digest('base64url');
  return body + '.' + sig;
}
function verifyToken(token) {
  if (!token || token.indexOf('.') < 0) return null;
  const [body, sig] = token.split('.');
  const expect = crypto.createHmac('sha256', db.secret).update(body).digest('base64url');
  if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch (e) { return null; }
}

/* ---------- Журнал и live-рассылка ---------- */
function logEvent(userId, action, target, details) {
  db.events.push({ at: new Date().toISOString(), by: userId, action, target, details });
  if (db.events.length > 2000) db.events = db.events.slice(-1500);
}

const loginFails = {}; // защита от перебора паролей: key -> {fails, until}
const sseClients = new Set();
function broadcast() {
  const msg = 'data: ' + JSON.stringify({ type: 'state', version: db.version }) + '\n\n';
  for (const res of sseClients) {
    try { res.write(msg); } catch (e) { sseClients.delete(res); }
  }
}
function commit(userId, action, target, details) {
  if (userId) logEvent(userId, action, target, details);
  save();
  broadcast();
}

/* ---------- Утилиты запросов ---------- */
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => {
      data += c;
      if (data.length > 20 * 1024 * 1024) { reject(new Error('too large')); req.destroy(); }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}
function auth(req, url) {
  let token = null;
  const hdr = req.headers.authorization;
  if (hdr && hdr.indexOf('Bearer ') === 0) token = hdr.slice(7);
  if (!token && url.searchParams.get('token')) token = url.searchParams.get('token');
  const payload = verifyToken(token);
  if (!payload) return null;
  const user = db.users.find(u => u.id === payload.uid && u.active);
  return user || null;
}

/* ---------- Поиск и обновление заказа ---------- */
function findOrder(id) { return db.orders.find(o => o.id === id && !o.deletedAt); }

function currentSheet(city) {
  let s = db.sheets.filter(x => x.city === city && !x.endedAt)
    .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))[0];
  if (!s) {
    s = { id: uid('s_'), city, title: 'текущий', startedAt: new Date().toISOString(), endedAt: null, createdBy: null };
    db.sheets.push(s);
  }
  return s;
}

function cityRules(city) {
  const r = (db.settings.markupRules || {})[city];
  return r || null;
}

function applyParseToOrder(order, parsed, user, mode) {
  const changes = {};
  const set = (key, val) => {
    if (val === undefined || val === null) return;
    const from = order[key];
    if (from === val) return;
    order[key] = val;
    changes[key] = { from, to: val };
  };
  const p = parsed.present || {};

  if (mode === 'create') {
    set('number', parsed.number);
    set('orderDate', parsed.orderDate ? parsed.orderDate.toISOString() : null);
    set('phone', parsed.phone);
    set('cityShort', parsed.cityShort);
    set('delivery', parsed.delivery);
    set('product', parsed.product);
    set('price', parsed.price);
    set('total', parsed.total);
    set('address', parsed.address);
    set('addrCity', parsed.addrCity);
    set('mapUrl', parsed.mapUrl);
    set('lat', parsed.lat);
    set('lon', parsed.lon);
    if (parsed.markup != null) { order.markup = parsed.markup; order.markupSource = parsed.markupSource; }
    // срок — всегда
    order.deadlineType = parsed.deadlineType;
    order.deadlineAt = parsed.deadlineAt ? parsed.deadlineAt.toISOString() : null;
    order.softDeadlineAt = parsed.softDeadlineAt ? parsed.softDeadlineAt.toISOString() : null;
    order.deadlineDays = parsed.deadlineDays;
    changes.deadlineAt = { from: null, to: order.deadlineAt };
  } else {
    // частичное обновление: только присутствующие поля
    if (p.number) set('number', parsed.number);
    if (p.orderDate) set('orderDate', parsed.orderDate ? parsed.orderDate.toISOString() : order.orderDate);
    if (p.phone) set('phone', parsed.phone);
    if (p.cityShort) set('cityShort', parsed.cityShort);
    if (p.delivery) set('delivery', parsed.delivery);
    if (p.product) set('product', parsed.product);
    if (p.price) set('price', parsed.price);
    if (p.total) set('total', parsed.total);
    if (p.address) set('address', parsed.address);
    if (p.mapUrl) { set('mapUrl', parsed.mapUrl); set('lat', parsed.lat); set('lon', parsed.lon); }
    if (p.markupExplicit) {
      order.markup = parsed.markup; order.markupSource = 'text';
      changes.markup = { from: null, to: order.markup };
    } else if (order.markupSource === 'auto') {
      // пересчёт авто-наценки при смене товара/цены
      const mk = parser.calcMarkup(order.city, order.product, order.price, null, cityRules(order.city));
      if (mk.value !== order.markup) { changes.markup = { from: order.markup, to: mk.value }; order.markup = mk.value; order.markupSource = mk.source; }
    }
    if (p.deadlineSpec) {
      const od = order.orderDate ? new Date(order.orderDate) : parsed.orderDate || new Date();
      const dl = parser.computeDeadline(od, parser.parseDeadlineSpec(parsed.raw), order.city);
      changes.deadlineAt = { from: order.deadlineAt, to: dl.at.toISOString() };
      order.deadlineType = dl.type;
      order.deadlineAt = dl.at.toISOString();
      order.softDeadlineAt = dl.softAt ? dl.softAt.toISOString() : null;
      order.deadlineDays = dl.type === 'days' ? parsed.deadlineDays : order.deadlineDays;
    }
  }

  if (Object.keys(changes).length) {
    order.updatedAt = new Date().toISOString();
    order.updatedBy = user ? user.id : null;
    order.history = order.history || [];
    order.history.push({ at: order.updatedAt, by: user ? user.id : null, changes });
  }
  return Object.keys(changes).length > 0;
}

/* ---------- CSV ---------- */
function csvCell(v) {
  if (v == null) v = '';
  const s = String(v);
  return /[;\n"\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function orderRow(o, users, dirs) {
  const u = users.find(x => x.id === o.shippedBy);
  const d = dirs.find(x => x.id === o.directionId);
  const od = o.orderDate ? parser.fmtDate(new Date(o.orderDate)) : '';
  const sh = o.shippedAt ? new Date(o.shippedAt).toLocaleString('ru-RU', { timeZone: 'Asia/Yekaterinburg' }) : '';
  return [
    o.number || '', od, o.phone || '', o.addrCity || o.cityShort || '',
    o.address || '', o.product || '', o.price != null ? o.price : '',
    o.markup != null ? o.markup : '', d ? d.name : '',
    o.delivery != null ? o.delivery : '', o.total != null ? o.total : '',
    sh, u ? u.name : '', o.mapUrl || ''
  ];
}
function buildCsv(list, users, dirs) {
  const header = ['№', 'Дата заявки', 'Телефон', 'Город', 'Адрес', 'Товар', 'Цена', 'Наценка', 'Направление', 'Доставка', 'Итого', 'Отгружен', 'Кто отгрузил', 'Ссылка на карту'];
  const rows = [header.map(csvCell).join(';')];
  let sp = 0, sm = 0, st = 0;
  for (const o of list) {
    rows.push(orderRow(o, users, dirs).map(csvCell).join(';'));
    sp += o.price || 0; sm += o.markup || 0; st += o.total || 0;
  }
  rows.push('');
  rows.push(['Итого (Σ цена)', '', '', '', '', '', sp, sm, '', '', st].map(csvCell).join(';'));
  return '\uFEFF' + rows.join('\r\n');
}

/* ---------- Роутер ---------- */
async function handleApi(req, res, url) {
  const method = req.method;
  // CORS: приложение может работать в sandboxed-iframe (origin null) и на другом домене
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,PATCH,OPTIONS');
  if (method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const route = parts.slice(1).join('/');
  const needAuth = !['auth/login', 'auth/register'].includes(route);
  const user = needAuth ? auth(req, url) : null;
  if (needAuth && !user) return json(res, 401, { error: 'unauthorized' });

  /* --- auth --- */
  if (route === 'auth/register' && method === 'POST') {
    const b = await readBody(req);
    const code = String(b.invite || '').trim();
    const name = String(b.name || '').trim();
    const pass = String(b.password || '');
    const inv = db.invites.find(i => i.code === code && i.active);
    if (!inv) return json(res, 400, { error: 'Неверный или отозванный код-приглашение' });
    if (name.length < 2) return json(res, 400, { error: 'Имя — минимум 2 символа' });
    if (pass.length < 4) return json(res, 400, { error: 'Пароль — минимум 4 символа' });
    if (db.users.some(u => u.name.toLowerCase() === name.toLowerCase())) return json(res, 400, { error: 'Такое имя уже занято' });
    const u = { id: uid('u_'), name, role: 'operator', passHash: hashPassword(pass), createdAt: new Date().toISOString(), active: true };
    db.users.push(u);
    inv.usedCount = (inv.usedCount || 0) + 1;
    commit(u.id, 'register', 'user:' + u.id, name);
    const token = signToken({ uid: u.id, exp: Date.now() + 30 * 86400000 });
    return json(res, 200, { token, user: pubUser(u) });
  }
  if (route === 'auth/login' && method === 'POST') {
    const b = await readBody(req);
    // защита от перебора: 5 неудачных попыток → блок на 15 минут
    const failKey = String(b.name || '').trim().toLowerCase() + '|' + (req.socket.remoteAddress || '?');
    const nowTs = Date.now();
    const rec = loginFails[failKey];
    if (rec && rec.until > nowTs) {
      return json(res, 429, { error: 'Слишком много неудачных попыток входа. Попробуйте через 15 минут.' });
    }
    const u = db.users.find(x => x.name.toLowerCase() === String(b.name || '').trim().toLowerCase() && x.active);
    if (!u || !verifyPassword(b.password, u.passHash)) {
      const r2 = loginFails[failKey] || { fails: 0, until: 0 };
      r2.fails += 1;
      if (r2.fails >= 5) { r2.until = nowTs + 15 * 60000; r2.fails = 0; }
      loginFails[failKey] = r2;
      if (Object.keys(loginFails).length > 5000) {
        for (const k of Object.keys(loginFails)) {
          if (loginFails[k].until && loginFails[k].until < nowTs) delete loginFails[k];
        }
      }
      return json(res, 401, { error: 'Неверное имя или пароль' });
    }
    delete loginFails[failKey];
    const token = signToken({ uid: u.id, exp: Date.now() + 30 * 86400000 });
    logEvent(u.id, 'login', 'user:' + u.id, null); save();
    return json(res, 200, { token, user: pubUser(u) });
  }

  /* --- state --- */
  if (route === 'state' && method === 'GET') {
    const city = url.searchParams.get('city') || 'chelyabinsk';
    return json(res, 200, {
      me: pubUser(user),
      city,
      orders: db.orders.filter(o => o.city === city && !o.deletedAt),
      deleted: db.orders.filter(o => o.city === city && o.deletedAt && user.role === 'admin'),
      directions: db.directions.filter(d => d.active && (d.city === 'both' || d.city === city)),
      sheets: db.sheets.filter(s => s.city === city),
      comments: db.comments,
      users: db.users.filter(u => u.active).map(pubUser),
      settings: { cityDefaults: db.settings.cityDefaults, softDays: db.settings.softDays },
      version: db.version
    });
  }

  /* --- orders --- */
  if (route === 'orders' && method === 'POST') {
    const b = await readBody(req);
    const city = b.city === 'novosibirsk' ? 'novosibirsk' : 'chelyabinsk';
    const parsed = parser.parse(b.raw, { city, markupRules: db.settings.markupRules });
    if (!parsed.number && !(parsed.present && Object.keys(parsed.present).length)) {
      return json(res, 400, { error: 'Не удалось распознать заявку', warnings: parsed.warnings });
    }
    let mode = 'created';
    let order = null;
    if (parsed.number) {
      const exist = db.orders.find(o => !o.deletedAt && o.city === city && (o.number || '').trim().toLowerCase() === parsed.number.trim().toLowerCase());
      if (exist) {
        applyParseToOrder(exist, parsed, user, 'update');
        order = exist; mode = 'updated';
      }
    }
    if (!order) {
      order = {
        id: uid('o_'), city, raw: String(b.raw || ''), status: 'pending',
        directionId: null, urgent: false, markup: null, markupSource: null,
        responsibleId: user.id, createdBy: user.id, createdAt: new Date().toISOString(),
        shippedAt: null, sheetId: null, shippedBy: null, deletedAt: null, history: []
      };
      applyParseToOrder(order, parsed, user, 'create');
      db.orders.push(order);
    }
    commit(user.id, mode === 'updated' ? 'order.update' : 'order.create', 'order:' + order.id, order.number);
    return json(res, 200, { mode, order, warnings: parsed.warnings });
  }

  const mOrder = route.match(/^orders\/([^/]+)(?:\/([^/]+))?$/);
  if (mOrder) {
    const order = findOrder(mOrder[1]);
    if (!order) return json(res, 404, { error: 'Заказ не найден' });
    const sub = mOrder[2];

    if (!sub && method === 'PATCH') {
      const b = await readBody(req);
      const allowed = ['number', 'orderDate', 'phone', 'product', 'price', 'delivery', 'total', 'markup',
        'address', 'cityShort', 'addrCity', 'mapUrl', 'lat', 'lon', 'deadlineAt', 'deadlineType',
        'deadlineDays', 'softDeadlineAt', 'directionId', 'urgent', 'responsibleId', 'status'];
      const changes = {};
      for (const k of allowed) {
        if (Object.prototype.hasOwnProperty.call(b, k)) {
          const from = order[k];
          let to = b[k];
          if (k === 'orderDate' || k === 'deadlineAt' || k === 'softDeadlineAt') to = to ? new Date(to).toISOString() : null;
          if (k === 'directionId' && to) {
            const d = db.directions.find(x => x.id === to && x.active);
            if (!d) continue;
          }
          if (k === 'responsibleId' && to && !db.users.some(u => u.id === to && u.active)) continue;
          if (String(from) !== String(to)) { order[k] = to; changes[k] = { from, to }; }
        }
      }
      // ручная наценка
      if (Object.prototype.hasOwnProperty.call(b, 'markup')) order.markupSource = b.markup == null ? null : 'manual';
      // пересчёт авто-наценки при смене товара/цены
      if ((changes.price || changes.product) && order.markupSource === 'auto') {
        const mk = parser.calcMarkup(order.city, order.product, order.price, null, cityRules(order.city));
        if (mk.value !== order.markup) { changes.markup = { from: order.markup, to: mk.value }; order.markup = mk.value; }
      }
      if (Object.keys(changes).length) {
        order.updatedAt = new Date().toISOString();
        order.updatedBy = user.id;
        order.history = order.history || [];
        order.history.push({ at: order.updatedAt, by: user.id, changes });
        commit(user.id, 'order.edit', 'order:' + order.id, Object.keys(changes).join(','));
      } else save();
      return json(res, 200, { order });
    }

    if (sub === 'ship' && method === 'POST') {
      if (order.status === 'shipped') return json(res, 200, { order });
      const sheet = currentSheet(order.city);
      order.status = 'shipped';
      order.shippedAt = new Date().toISOString();
      order.shippedBy = user.id;
      order.sheetId = sheet.id;
      order.updatedAt = order.shippedAt;
      commit(user.id, 'order.ship', 'order:' + order.id, order.number);
      return json(res, 200, { order });
    }
    if (sub === 'unship' && method === 'POST') {
      order.status = 'pending';
      order.shippedAt = null;
      order.shippedBy = null;
      order.sheetId = null;
      order.updatedAt = new Date().toISOString();
      commit(user.id, 'order.unship', 'order:' + order.id, order.number);
      return json(res, 200, { order });
    }
    if (sub === 'comments' && method === 'POST') {
      const b = await readBody(req);
      const text = String(b.text || '').trim();
      if (!text) return json(res, 400, { error: 'Пустой комментарий' });
      const c = { id: uid('c_'), orderId: order.id, userId: user.id, text: text.slice(0, 2000), at: new Date().toISOString() };
      db.comments.push(c);
      commit(user.id, 'comment.add', 'order:' + order.id, text.slice(0, 60));
      return json(res, 200, { comment: c });
    }
    if (!sub && method === 'DELETE') {
      order.deletedAt = new Date().toISOString();
      order.deletedBy = user.id;
      commit(user.id, 'order.delete', 'order:' + order.id, order.number);
      return json(res, 200, { ok: true });
    }
    if (!sub && method === 'GET') {
      return json(res, 200, { order, comments: db.comments.filter(c => c.orderId === order.id) });
    }
  }

  /* --- restore deleted (admin) --- */
  const mRestore = route.match(/^orders\/([^/]+)\/restore$/);
  if (mRestore && method === 'POST' && user.role === 'admin') {
    const o = db.orders.find(x => x.id === mRestore[1] && x.deletedAt);
    if (!o) return json(res, 404, { error: 'Не найден' });
    o.deletedAt = null; o.deletedBy = null;
    commit(user.id, 'order.restore', 'order:' + o.id, o.number);
    return json(res, 200, { order: o });
  }

  /* --- directions --- */
  if (route === 'directions' && method === 'POST') {
    const b = await readBody(req);
    const name = String(b.name || '').trim().slice(0, 60);
    const color = /^#[0-9a-fA-F]{6}$/.test(b.color || '') ? b.color : '#2563eb';
    const city = ['chelyabinsk', 'novosibirsk', 'both'].includes(b.city) ? b.city : 'both';
    if (!name) return json(res, 400, { error: 'Введите название направления' });
    const d = { id: uid('d_'), name, color, city, createdAt: new Date().toISOString(), createdBy: user.id, active: true };
    db.directions.push(d);
    commit(user.id, 'direction.create', 'direction:' + d.id, name);
    return json(res, 200, { direction: d });
  }
  const mDir = route.match(/^directions\/([^/]+)$/);
  if (mDir && method === 'DELETE') {
    const d = db.directions.find(x => x.id === mDir[1]);
    if (!d) return json(res, 404, { error: 'Не найдено' });
    d.active = false;
    commit(user.id, 'direction.delete', 'direction:' + d.id, d.name);
    return json(res, 200, { ok: true });
  }

  /* --- sheets --- */
  if (route === 'sheets/reset' && method === 'POST') {
    const b = await readBody(req);
    const city = b.city === 'novosibirsk' ? 'novosibirsk' : 'chelyabinsk';
    const cur = db.sheets.find(s => s.city === city && !s.endedAt);
    if (cur) {
      cur.endedAt = new Date().toISOString();
      cur.title = parser.fmtDateShort(new Date(cur.startedAt)) + ' – ' + parser.fmtDateShort(new Date(cur.endedAt));
      cur.closedBy = user.id;
    }
    const s = { id: uid('s_'), city, title: 'текущий', startedAt: new Date().toISOString(), endedAt: null, createdBy: user.id };
    db.sheets.push(s);
    commit(user.id, 'sheet.reset', 'city:' + city, cur ? cur.title : null);
    return json(res, 200, { sheet: s });
  }

  /* --- export CSV --- */
  if (route === 'export' && method === 'GET') {
    const city = url.searchParams.get('city') === 'novosibirsk' ? 'novosibirsk' : 'chelyabinsk';
    const mode = url.searchParams.get('mode') || 'current';
    const value = url.searchParams.get('value') || '';
    let list = [];
    let fname = 'otchet.csv';
    const shipped = db.orders.filter(o => o.city === city && !o.deletedAt && o.shippedAt);
    if (mode === 'current') {
      const cur = db.sheets.find(s => s.city === city && !s.endedAt);
      list = cur ? shipped.filter(o => o.sheetId === cur.id) : [];
      fname = 'list-' + city + '-current.csv';
    } else if (mode === 'sheet') {
      list = shipped.filter(o => o.sheetId === value);
      fname = 'list-' + value + '.csv';
    } else if (mode === 'month') {
      const [y, mo] = value.split('-').map(Number);
      list = shipped.filter(o => {
        const d = new Date(o.shippedAt);
        return d.getFullYear() === y && d.getMonth() + 1 === mo;
      });
      fname = 'otchet-' + value + '.csv';
    } else if (mode === 'pending') {
      list = db.orders.filter(o => o.city === city && !o.deletedAt && o.status !== 'shipped');
      fname = 'ne-otgruzhennye-' + city + '.csv';
    } else {
      return json(res, 400, { error: 'bad mode' });
    }
    list = list.slice().sort((a, b) => (a.orderDate || a.createdAt) < (b.orderDate || b.createdAt) ? -1 : 1);
    const csv = buildCsv(list, db.users, db.directions);
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="' + fname + '"',
      'Cache-Control': 'no-store'
    });
    res.end(csv);
    return;
  }

  /* --- invites (admin) --- */
  if (route === 'invites') {
    if (user.role !== 'admin') return json(res, 403, { error: 'Только для админа' });
    if (method === 'GET') return json(res, 200, { invites: db.invites });
    if (method === 'POST') {
      const code = crypto.randomBytes(4).toString('hex');
      const inv = { code, createdAt: new Date().toISOString(), createdBy: user.id, active: true, usedCount: 0 };
      db.invites.push(inv);
      commit(user.id, 'invite.create', 'invite:' + code, null);
      return json(res, 200, { invite: inv });
    }
    const mDel = url.pathname.match(/invites\/([^/]+)$/);
    if (mDel && method === 'DELETE') {
      const inv = db.invites.find(i => i.code === mDel[1]);
      if (inv) { inv.active = false; commit(user.id, 'invite.revoke', 'invite:' + inv.code, null); }
      return json(res, 200, { ok: true });
    }
  }

  /* --- users --- */
  if (route === 'users' && method === 'GET') {
    return json(res, 200, { users: db.users.filter(u => u.active).map(pubUser) });
  }

  /* --- events (admin) --- */
  if (route === 'events' && method === 'GET') {
    if (user.role !== 'admin') return json(res, 403, { error: 'Только для админа' });
    return json(res, 200, { events: db.events.slice(-200).reverse() });
  }

  /* --- бэкап/восстановление базы (admin) --- */
  if (route === 'export-db' && method === 'GET') {
    if (user.role !== 'admin') return json(res, 403, { error: 'Только для админа' });
    const fname = 'crm-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': 'attachment; filename="' + fname + '"',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store'
    });
    res.end(JSON.stringify(db, null, 2));
    return;
  }
  if (route === 'import-db' && method === 'POST') {
    if (user.role !== 'admin') return json(res, 403, { error: 'Только для админа' });
    const b = await readBody(req);
    const incoming = b && b.data;
    if (!incoming || !Array.isArray(incoming.users) || !Array.isArray(incoming.orders)) {
      return json(res, 400, { error: 'Файл не похоже на базу CRM' });
    }
    const keepSecret = db.secret;
    db = incoming;
    if (!db.secret) db.secret = keepSecret;
    if (!db.settings) db.settings = defaultSettings();
    if (!db.sheets) db.sheets = [];
    if (!db.comments) db.comments = [];
    if (!db.directions) db.directions = [];
    if (!db.events) db.events = [];
    if (!db.invites) db.invites = [];
    commit(user.id, 'db.import', 'db', 'пользователей: ' + db.users.length + ', заказов: ' + db.orders.length);
    return json(res, 200, { ok: true, orders: db.orders.length, users: db.users.length });
  }

  return json(res, 404, { error: 'not found' });
}

function pubUser(u) {
  return { id: u.id, name: u.name, role: u.role };
}

/* ---------- SSE ---------- */
function handleStream(req, res, url) {
  const user = auth(req, url);
  if (!user) {
    res.writeHead(401, { 'Access-Control-Allow-Origin': '*' });
    res.end();
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*'
  });
  res.write(':ok\n\n');
  sseClients.add(res);
  const ping = setInterval(() => { try { res.write(':ping\n\n'); } catch (e) {} }, 25000);
  req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
}

/* ---------- Статика ---------- */
function serveStatic(req, res, urlPath) {
  let p = decodeURIComponent(urlPath);
  if (p === '/' || p === '') p = '/index.html';
  const full = path.normalize(path.join(PUB_DIR, p));
  // parser.js живёт в корне проекта (общий для сервера и браузера)
  const shared = path.join(__dirname, 'parser.js');
  const target = (p === '/parser.js') ? shared : full;
  if (!target.startsWith(PUB_DIR) && target !== shared) { res.writeHead(403); res.end(); return; }
  fs.readFile(target, (err, data) => {
    if (err) {
      // SPA fallback — только для навигации без расширения, файлы отдаём 404
      if (path.extname(p)) { res.writeHead(404); res.end('not found'); return; }
      fs.readFile(path.join(PUB_DIR, 'index.html'), (e2, idx) => {
        if (e2) { res.writeHead(404); res.end('not found'); return; }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(idx);
      });
      return;
    }
    const ext = path.extname(full).toLowerCase();
    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
    if (full.endsWith('sw.js')) headers['Cache-Control'] = 'no-cache';
    else if (ext === '.html') headers['Cache-Control'] = 'no-cache';
    else headers['Cache-Control'] = 'public, max-age=3600';
    res.writeHead(200, headers);
    res.end(data);
  });
}

/* ---------- Сервер ---------- */
load();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      if (url.pathname === '/api/stream') return handleStream(req, res, url);
      return await handleApi(req, res, url);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
    return serveStatic(req, res, url.pathname);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: 'internal error' });
    else try { res.end(); } catch (e2) {}
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('CRM сервер запущен: http://0.0.0.0:' + PORT);
});
