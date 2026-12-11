/* Парсер заявок из MAX — общий модуль (браузер + Node) */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CRMParser = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MONTHS = {
    'января': 1, 'февраля': 2, 'марта': 3, 'апреля': 4, 'мая': 5, 'июня': 6,
    'июля': 7, 'августа': 8, 'сентября': 9, 'октября': 10, 'ноября': 11, 'декабря': 12,
    'январе': 1, 'феврале': 2, 'марте': 3, 'апреле': 4, 'мае': 5, 'июне': 6,
    'июле': 7, 'августе': 8, 'сентябре': 9, 'октябре': 10, 'ноябре': 11, 'декабре': 12,
    'январь': 1, 'февраль': 2, 'март': 3, 'апрель': 4, 'май': 5, 'июнь': 6,
    'июль': 7, 'август': 8, 'сентябрь': 9, 'октябрь': 10, 'ноябрь': 11, 'декабрь': 12
  };
  const SEASONS = { 'весн': 3, 'лет': 6, 'осен': 9, 'зим': 12 };

  const CITY_DEFAULT_DAYS = { chelyabinsk: 21, novosibirsk: 7 };
  const SOFT_DAYS = { chelyabinsk: 14 }; // мягкий порог для Челябинска при сроке по умолчанию
  const MARKUP_RULES = {
    chelyabinsk: {
      match: [
        { kw: 'корыто черное', value: 10000 },
        { kw: 'корыто чёрное', value: 10000 },
        { kw: 'гранд', value: 4000 },
        { kw: 'уют', value: 8000 },
        { kw: 'топчик', value: 4000 }
      ],
      percent: 10
    },
    novosibirsk: { match: [], percent: null }
  };

  function num(s) {
    if (s == null) return null;
    const n = parseInt(String(s).replace(/[\s\u00a0]/g, ''), 10);
    return isNaN(n) ? null : n;
  }

  function parseDate(str, yearHint) {
    // 10.12 | 10.12.2026 | 10/12
    const m = String(str).match(/(\d{1,2})[.\/](\d{1,2})(?:[.\/](\d{2,4}))?/);
    if (!m) return null;
    let y = m[3] ? parseInt(m[3], 10) : yearHint;
    if (y != null && y < 100) y += 2000;
    const d = new Date(y || new Date().getFullYear(), parseInt(m[2], 10) - 1, parseInt(m[1], 10));
    return isNaN(d) ? null : d;
  }

  function addDays(d, n) {
    const x = new Date(d.getTime());
    x.setDate(x.getDate() + n);
    return x;
  }

  function startOfDay(d) {
    const x = new Date(d.getTime());
    x.setHours(0, 0, 0, 0);
    return x;
  }

  function fmtDate(d) {
    if (!d) return '';
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getDate()) + '.' + p(d.getMonth() + 1) + '.' + d.getFullYear();
  }

  function fmtDateShort(d) {
    if (!d) return '';
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getDate()) + '.' + p(d.getMonth() + 1);
  }

  /* Разбор «срока» из текста */
  function parseDeadlineSpec(text) {
    let m;
    // диапазон дней: 5-7 дней / 5–7 дн.
    m = text.match(/(\d{1,2})\s*[-–—]\s*(\d{1,2})\s*(?:дн|дней|дня)/i);
    if (m) return { kind: 'days', days: Math.max(+m[1], +m[2]) };
    // просто дней: 7 дней / 7 дн
    m = text.match(/(\d{1,2})\s*(?:дн|дней|дня)\b/i);
    if (m) return { kind: 'days', days: +m[1] };
    // «срок 7» / «отгрузка 5-7 дней» уже покрыто; «срок: 10»
    m = text.match(/срок\D{0,15}?(\d{1,2})\b/i);
    if (m) return { kind: 'days', days: +m[1] };
    // дата: «к 15.03», «до 15.03.2027»
    m = text.match(/(?:к|до)\s*(\d{1,2}[.\/]\d{1,2}(?:[.\/]\d{2,4})?)/i);
    if (m) return { kind: 'date', dateStr: m[1] };
    // «до 1 апреля» / «к 1 марта»
    m = text.match(/(?:к|до)\s+(\d{1,2})\s+([а-яё]+)/i);
    if (m && MONTHS[m[2].toLowerCase()] != null) return { kind: 'date', day: +m[1], month: MONTHS[m[2].toLowerCase()] };
    // «в апреле» / «до апреля»
    m = text.match(/(?:в|до)\s+([а-яё]+)/i);
    if (m && MONTHS[m[2].toLowerCase()] != null) return { kind: 'date', day: 1, month: MONTHS[m[2].toLowerCase()] };
    // сезоны: на весну / к лету / осенью / зимой
    for (const key of Object.keys(SEASONS)) {
      if (new RegExp(key + '[а-яё]*', 'i').test(text)) return { kind: 'season', month: SEASONS[key] };
    }
    return null;
  }

  /* Вычисление дедлайна */
  function computeDeadline(orderDate, spec, city) {
    const od = startOfDay(orderDate || new Date());
    let type, at;
    if (spec && spec.kind === 'days') {
      type = 'days';
      at = addDays(od, spec.days);
    } else if (spec && spec.kind === 'date') {
      type = 'date';
      if (spec.dateStr) {
        const d = parseDate(spec.dateStr, od.getFullYear());
        at = d;
        if (at && at < od) at = new Date(at.getFullYear() + 1, at.getMonth(), at.getDate());
      } else {
        at = new Date(od.getFullYear(), spec.month - 1, spec.day || 1);
        if (at < od) at = new Date(od.getFullYear() + 1, spec.month - 1, spec.day || 1);
      }
    } else if (spec && spec.kind === 'season') {
      type = 'season';
      at = new Date(od.getFullYear(), spec.month - 1, 1);
      if (at < od) at = new Date(od.getFullYear() + 1, spec.month - 1, 1);
    } else {
      type = 'default';
      const days = CITY_DEFAULT_DAYS[city] != null ? CITY_DEFAULT_DAYS[city] : 7;
      at = addDays(od, days);
    }
    at = startOfDay(at);
    let softAt = null;
    if (type === 'default' && SOFT_DAYS[city] != null) softAt = addDays(od, SOFT_DAYS[city]);
    if (type === 'days' && spec.days >= 14) softAt = addDays(od, Math.max(1, spec.days - 7));
    return { type, at, softAt };
  }

  /* Наценка */
  function calcMarkup(city, product, price, explicit, rulesMap) {
    if (explicit != null) return { value: explicit, source: 'text' };
    const rules = (rulesMap && rulesMap[city]) || MARKUP_RULES[city];
    if (!rules) return { value: null, source: null };
    const p = String(product || '').toLowerCase();
    for (const r of rules.match || []) {
      if (r.kw && p.indexOf(r.kw) !== -1) return { value: r.value, source: 'auto' };
    }
    if (rules.percent != null && price) return { value: Math.round(price * rules.percent / 100), source: 'auto' };
    return { value: null, source: null };
  }

  function extractPhone(line) {
    const digits = String(line).replace(/[^\d]/g, '');
    if (digits.length === 11 && /^[78]/.test(digits)) return digits;
    if (digits.length === 10 && /^[2-9]/.test(digits)) return '8' + digits;
    return null;
  }

  /* Главная функция разбора */
  function parse(raw, opts) {
    opts = opts || {};
    const city = opts.city || 'chelyabinsk';
    const now = opts.now ? new Date(opts.now) : new Date();
    const out = {
      warnings: [],
      present: {},
      raw: String(raw || '')
    };
    const text = out.raw;
    if (!text.trim()) { out.warnings.push('пустой текст'); return out; }

    const lines = text.split(/\r?\n/).map(l => l.trim());
    const nonEmpty = lines.filter(l => l);
    const used = new Set();
    const lower = s => String(s).toLowerCase();

    let number = null, orderDate = null, phone = null, delivery = null;
    let price = null, total = null, markupExplicit = null, mapUrl = null;

    nonEmpty.forEach((line, i) => {
      let m;
      if (!number && (m = line.match(/^заказ\s+([^\s(«»,]+)/i))) {
        number = m[1].replace(/[.!]$/, '');
        used.add(i);
        const dm = line.match(/от\s+(\d{1,2}[.\/]\d{1,2}(?:[.\/]\d{2,4})?)/);
        if (dm) orderDate = parseDate(dm[1], now.getFullYear());
        return;
      }
      if (!phone && extractPhone(line) && /^\+?[\d\s()\-]{10,}$/.test(line)) {
        phone = extractPhone(line); used.add(i); return;
      }
      if ((m = line.match(/^доставка\s*[:\-]?\s*([\d\s]+)/i))) {
        delivery = num(m[1]); used.add(i); return;
      }
      if ((m = line.match(/^(?:цена|стоимость\s+товара)\s*[:\-]?\s*([\d\s]+)/i))) {
        price = num(m[1]); used.add(i); return;
      }
      if ((m = line.match(/^(?:итого|общая\s+стоимость|всего\s+к\s+оплате|всего)\s*[:\-]?\s*([\d\s]+)/i))) {
        total = num(m[1]); used.add(i); return;
      }
      if ((m = line.match(/^наценк[а-яё]*\s*[:\-]?\s*([\d\s]+)/i))) {
        markupExplicit = num(m[1]); used.add(i); return;
      }
      if (/yandex\.ru\/maps|maps\.yandex|google\.[a-z.]+\/maps|2gis\.com/i.test(line)) {
        mapUrl = line; used.add(i); return;
      }
    });

    // номер заказа: «В123 …» в начале первой строки (частичное обновление)
    if (!number && nonEmpty.length) {
      const m0 = nonEmpty[0].match(/^([A-Za-zА-Яа-я]\d{1,5})(?=\s|$|[,.;])/);
      if (m0) { number = m0[1]; used.add(0); }
    }
    // …либо «Заказ В123» где угодно
    if (!number) {
      const m = text.match(/заказ\s+([A-Za-zА-Яа-я]\d+)/i);
      if (m) number = m[1];
    }
    if (!orderDate) {
      const m = text.match(/от\s+(\d{1,2}[.\/]\d{1,2}(?:[.\/]\d{2,4})?)/);
      if (m) orderDate = parseDate(m[1], now.getFullYear());
    }
    if (!phone) {
      const m = text.match(/(?:\+?7|8)[\s\-]?\(?\d{3}\)?[\s\-]?\d{3}[\s\-]?\d{2}[\s\-]?\d{2}/);
      if (m) phone = extractPhone(m[0]);
    }
    if (delivery == null) {
      const m = text.match(/доставка\s*[:\-]?\s*([\d\s]+)/i);
      if (m) delivery = num(m[1]);
    }
    if (price == null) {
      const m = text.match(/(?:^|\n)\s*(?:цена|стоимость\s+товара)\s*[:\-]?\s*([\d\s]+)/i);
      if (m) price = num(m[1]);
    }
    if (total == null) {
      const m = text.match(/(?:итого|общая\s+стоимость|всего)\s*[:\-]?\s*([\d\s]+)/i);
      if (m) total = num(m[1]);
    }
    if (markupExplicit == null) {
      const m = text.match(/наценк[а-яё]*\s*[:\-]?\s*([\d\s]+)/i);
      if (m) markupExplicit = num(m[1]);
    }
    if (!mapUrl) {
      const m = text.match(/https?:\/\/[^\s)\]]*(?:yandex\.ru\/maps|maps\.yandex|google\.[a-z.]+\/maps|2gis\.com)[^\s)\]]*/i);
      if (m) mapUrl = m[0];
    }

    const priceIdx = nonEmpty.findIndex(l => /^(?:цена|стоимость\s+товара)/i.test(l));
    const deliveryIdx = nonEmpty.findIndex(l => /^доставка/i.test(l));
    const phoneIdx = nonEmpty.findIndex((l, i) => used.has(i) && /^\+?[\d\s()\-]{10,}$/.test(l));
    const numberIdx = nonEmpty.findIndex((l, i) => used.has(i) && /^зака/i.test(l));

    // Товар: строка перед «Цена», либо после «Доставка»
    let product = null, productIdx = -1;
    if (priceIdx > 0) {
      const cand = priceIdx - 1;
      if (!used.has(cand)) { product = nonEmpty[cand]; productIdx = cand; }
    }
    if (!product && deliveryIdx >= 0) {
      for (let i = deliveryIdx + 1; i < nonEmpty.length; i++) {
        if (!used.has(i)) { product = nonEmpty[i]; productIdx = i; break; }
      }
    }
    // последний шанс: строка без адресных маркеров и не содержащая номер заказа
    if (!product) {
      const addrRe = /улица|проспект|переулок|набережная|шоссе|микрорайон|ул\.|проезд|линия|мкр|стоимость|итого|наценка|доставка/i;
      for (let i = 0; i < nonEmpty.length; i++) {
        if (used.has(i)) continue;
        const l = nonEmpty[i];
        if (addrRe.test(l) || /^\d+([.,]\d+)?$/.test(l) || l.length > 70) continue;
        if (number && l.indexOf(number) !== -1) continue;
        product = l; productIdx = i; break;
      }
    }

    // Короткий адрес «Город Улица 2»: между телефоном/номером и доставкой
    let cityShort = null;
    const shortFrom = Math.max(phoneIdx, numberIdx);
    if (deliveryIdx > shortFrom + 1) {
      for (let i = shortFrom + 1; i < deliveryIdx; i++) {
        if (!used.has(i) && i !== productIdx) { cityShort = nonEmpty[i]; break; }
      }
    }

    // Полный адрес: непотреблённые строки после «Итого» до ссылки на карты
    const totalIdx = nonEmpty.findIndex((l, i) => used.has(i) && /^(?:итого|общая\s+стоимость|всего)/i.test(l));
    const mapIdx = nonEmpty.findIndex((l, i) => used.has(i) && /maps/i.test(l));
    let addressLines = [];
    if (totalIdx >= 0) {
      const end = mapIdx > totalIdx ? mapIdx : nonEmpty.length;
      for (let i = totalIdx + 1; i < end; i++) {
        if (!used.has(i) && i !== productIdx) addressLines.push(nonEmpty[i]);
      }
    } else if (mapIdx > 0) {
      // без «Итого»: строки перед картой (кроме использованных)
      for (let i = 0; i < mapIdx; i++) {
        if (!used.has(i) && i !== productIdx && i !== priceIdx && i !== deliveryIdx) addressLines.push(nonEmpty[i]);
      }
      // оставим последние 1–2
      addressLines = addressLines.slice(-2);
    }
    let address = addressLines.join(', ');
    let addrCity = addressLines.length ? addressLines[addressLines.length - 1] : null;

    // Координаты из ссылки
    let lat = null, lon = null;
    if (mapUrl) {
      try {
        const dec = decodeURIComponent(mapUrl);
        let m = dec.match(/ll=([\d.\-]+),([\d.\-]+)/) || dec.match(/point=([\d.\-]+)[,%2C]+([\d.\-]+)/);
        if (m) { lon = parseFloat(m[1]); lat = parseFloat(m[2]); }
      } catch (e) {}
    }

    // Срок
    const spec = parseDeadlineSpec(text);
    const orderDateFinal = orderDate || now;
    const dl = computeDeadline(orderDateFinal, spec, city);

    // Наценка
    const mk = calcMarkup(city, product, price, markupExplicit, opts.markupRules);

    // Присутствующие поля (для частичного обновления)
    const p = out.present;
    if (number) p.number = true;
    if (orderDate) p.orderDate = true;
    if (phone) p.phone = true;
    if (delivery != null) p.delivery = true;
    if (product) p.product = true;
    if (price != null) p.price = true;
    if (total != null) p.total = true;
    if (markupExplicit != null) p.markupExplicit = true;
    if (cityShort) p.cityShort = true;
    if (address) p.address = true;
    if (mapUrl) p.mapUrl = true;
    if (spec) p.deadlineSpec = true;

    out.number = number;
    out.orderDate = orderDate;
    out.phone = phone;
    out.delivery = delivery;
    out.product = product;
    out.price = price;
    out.total = total;
    out.markupExplicit = markupExplicit;
    out.markup = mk.value;
    out.markupSource = mk.source;
    out.cityShort = cityShort;
    out.address = address;
    out.addrCity = addrCity;
    out.mapUrl = mapUrl;
    out.lat = lat;
    out.lon = lon;
    out.deadlineType = dl.type;
    out.deadlineAt = dl.at;
    out.softDeadlineAt = dl.softAt;
    out.deadlineDays = spec && spec.kind === 'days' ? spec.days : null;

    if (!number) out.warnings.push('не найден номер заказа');
    if (total == null && price == null) out.warnings.push('не найдена стоимость');
    return out;
  }

  return {
    parse,
    computeDeadline,
    calcMarkup,
    parseDeadlineSpec,
    fmtDate,
    fmtDateShort,
    CITY_DEFAULT_DAYS,
    MARKUP_RULES
  };
});
