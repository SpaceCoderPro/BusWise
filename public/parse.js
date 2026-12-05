/* Pure helpers: Wojhati (MDV/EFA) JSON -> tidy objects. No DOM. Works in browser (window.BW) and Node. */
(function (root) {
  'use strict';
  const DUBAI = 4 * 3600e3; // UTC+4, no DST
  const list = x => (x == null ? [] : Array.isArray(x) ? x : [x]);
  const p2 = n => String(n).padStart(2, '0');
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  const parts = ms => {
    const d = new Date(ms + DUBAI);
    return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), wd: d.getUTCDay() };
  };
  const hhmm = ms => (ms == null ? '--:--' : `${p2(parts(ms).h)}:${p2(parts(ms).mi)}`);
  const ymd = ms => { const p = parts(ms); return `${p.y}${p2(p.mo)}${p2(p.d)}`; };
  const dayLabel = (ms, now = Date.now()) => {
    const k = ymd(ms);
    if (k === ymd(now)) return 'Today';
    if (k === ymd(now + 864e5)) return 'Tomorrow';
    const p = parts(ms);
    return `${DAYS[p.wd]} ${p.d} ${MONTHS[p.mo - 1]}`;
  };
  const ymdLabel = s => (s && s.length === 8 ? `${+s.slice(6, 8)} ${MONTHS[+s.slice(4, 6) - 1]} ${s.slice(0, 4)}` : '');

  /* A point carries stamp{date:YYYYMMDD,time:HHMM,rtDate,rtTime} and dateTime{date:DD.MM.YYYY,time:HH:MM,...} */
  function stampMs(pt, live) {
    const s = (pt && pt.stamp) || {}, dt = (pt && pt.dateTime) || {};
    let d = (live && s.rtDate) || s.date, t = (live && s.rtTime) || s.time;
    if (!d || !t) {
      const dd = (live && dt.rtDate) || dt.date, tt = (live && dt.rtTime) || dt.time;
      if (!dd || !tt) return null;
      const [D, M, Y] = dd.split('.');
      d = Y + M + D; t = tt.replace(':', '');
    }
    return Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +t.slice(0, 2), +t.slice(2, 4)) - DUBAI;
  }


  /* Coordinates. With coordOutputFormat=WGS84 Wojhati sends "lon,lat" as degrees x 1,000,000 (or plain degrees).
     Returns [lat, lon] inside the UAE box, or null (e.g. when the server answered in its own projected system). */
  function parseCoord(v) {
    if (v == null) return null;
    const parts = String(v).trim().split(',');
    if (parts.length < 2) return null;
    const a = Number(parts[0]), b = Number(parts[1]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    const ok = (lon, lat) => (lat >= 22 && lat <= 27 && lon >= 50 && lon <= 58 ? [lat, lon] : null);
    for (const k of [1e6, 1]) {
      const r = ok(a / k, b / k) || ok(b / k, a / k);
      if (r) return r;
    }
    return null;
  }
  const parsePath = s => String(s || '').trim().split(/\s+/).map(parseCoord).filter(Boolean);

  /* Colours: one fixed colour per kind of transport, and a stable colour per bus line. */
  const KIND_COLOR = {
    'metro-red': '#E5173F', 'metro-green': '#0FA958', metro: '#C2185B',
    tram: '#0CA89E', water: '#2F7DF6', taxi: '#E0AE00', walk: '#8A97A8', other: '#6B7A90',
  };
  const BUS_COLORS = ['#F76707', '#7048E8', '#E64980', '#8D5524', '#3B5BDB', '#5C940D'];
  const hashLine = line => { let h = 2166136261; for (const ch of String(line || 'bus')) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0; return h; };
  function colorFor(kind, line) {
    if (kind !== 'bus') return KIND_COLOR[kind] || KIND_COLOR.other;
    return BUS_COLORS[hashLine(line) % BUS_COLORS.length];
  }
  /* Within one result set, two different bus lines never share a colour (until there are more lines than colours). */
  function assignBusColors(trips) {
    const lines = [...new Set(trips.flatMap(t => t.legs.filter(l => l.kind === 'bus').map(l => l.line || l.label)))].sort();
    const map = {}, used = new Set();
    for (const ln of lines) {
      let i = hashLine(ln) % BUS_COLORS.length, tries = 0;
      while (used.has(i) && tries++ < BUS_COLORS.length) i = (i + 1) % BUS_COLORS.length;
      used.add(i); map[ln] = BUS_COLORS[i];
    }
    trips.forEach(t => t.legs.forEach(l => { if (l.kind === 'bus') l.color = map[l.line || l.label]; }));
  }

  function classify(m) {
    m = m || {};
    const text = `${m.product || ''} ${m.name || ''} ${m.number || ''}`;
    const type = String(m.type || '');
    const num = String(m.number || '').trim();
    // Walking legs: Wojhati marks them type 99 / code -1 (they can still carry a `diva` block, so do not rely on its absence).
    const nothing = !num && !String(m.name || '').trim() && !String(m.destination || '').trim();
    if (['98', '99', '100'].includes(type) || String(m.code) === '-1' || /walk|foot|fu[sß]|gehen|transfer|interchange/i.test(text) || (nothing && !m.product))
      return { kind: 'walk', label: 'Walk', line: '' };
    if (/metro|u-?bahn|rail|train/i.test(m.product || '') || /^M(Red|Green)/i.test(num)) {
      if (/green/i.test(num + (m.name || ''))) return { kind: 'metro-green', label: 'Green', line: num };
      if (/red/i.test(num + (m.name || ''))) return { kind: 'metro-red', label: 'Red', line: num };
      return { kind: 'metro', label: 'Metro', line: num };
    }
    if (/tram/i.test(text)) return { kind: 'tram', label: num || 'Tram', line: num };
    if (/water|ferry|abra|marine|boat|ship/i.test(text)) return { kind: 'water', label: num || 'Water bus', line: num };
    if (/taxi/i.test(text)) return { kind: 'taxi', label: 'Taxi', line: num };
    if (/bus/i.test(text) || num) return { kind: 'bus', label: num || 'Bus', line: num };
    return { kind: 'other', label: String(m.name || m.product || '').trim() || 'Ride', line: num };
  }

  function parseLeg(l) {
    const pts = list(l.points), a = pts[0] || {}, b = pts[pts.length - 1] || {};
    const m = l.mode || {};
    const dep = stampMs(a, false), arr = stampMs(b, false);
    const depL = stampMs(a, true) ?? dep, arrL = stampMs(b, true) ?? arr;
    const min = +l.timeMinute || (depL != null && arrL != null ? Math.round((arrL - depL) / 60000) : 0);
    const cls = classify(m);
    const ll = { from: parseCoord(a.ref && a.ref.coords), to: parseCoord(b.ref && b.ref.coords) };
    let path = parsePath(l.path);
    if (path.length < 2) path = [ll.from, ll.to].filter(Boolean);
    return {
      ...cls,
      color: colorFor(cls.kind, cls.line || cls.label),
      ll, path,
      dest: m.destination || '',
      from: a.name || '', to: b.name || '',
      fromPlat: a.platformName || '', toPlat: b.platformName || '',
      dep, depL, arr, arrL, min,
      live: m.realtime === '1',
      delay: dep != null && depL != null ? Math.round((depL - dep) / 60000) : 0,
      dist: +l.distance || 0,
      stops: list(l.stopSeq).map(s => {
        const r = s.ref || {};
        return { name: s.name, time: ((r.depDateTime || r.arrDateTime || '').split(' ')[1]) || '', ll: parseCoord(r.coords) };
      }),
    };
  }

  function fareOf(t) {
    try {
      for (const f of list(t.itdFare && t.itdFare.fares && t.itdFare.fares.fare)) {
        for (const g of list(f.genericTicketGroups)) {
          const o = {};
          list(g.genericTickets).forEach(e => { o[e.ticket] = e.value; });
          if (o.FOR_RIDER === 'Adult' && o.PRICE) return +o.PRICE / 100; // "750" -> AED 7.50
        }
        if (f.fareAdult) return +f.fareAdult;
      }
    } catch (e) { /* no fare */ }
    return null;
  }

  function parseTrip(t) {
    const legs = list(t.legs).map(parseLeg);
    if (!legs.length) return null;
    // wait time between consecutive transit legs (walk legs in between are subtracted)
    for (let i = 0; i < legs.length; i++) {
      if (legs[i].kind === 'walk') continue;
      let j = i + 1, walk = 0;
      while (j < legs.length && legs[j].kind === 'walk') { walk += legs[j].min; j++; }
      if (j < legs.length && legs[j].depL != null && legs[i].arrL != null) {
        const wait = Math.round((legs[j].depL - legs[i].arrL) / 60000 - walk);
        if (wait >= 3) legs[i].waitAfter = wait;
      }
    }
    const transit = legs.filter(l => l.kind !== 'walk');
    const start = legs[0].depL, end = legs[legs.length - 1].arrL;
    return {
      legs, transit,
      start, end,
      minutes: start != null && end != null ? Math.round((end - start) / 60000) : (+String(t.duration || '').split(':')[1] || 0),
      changes: Math.max(transit.length - 1, 0),
      waitTotal: legs.reduce((s, l) => s + (l.waitAfter || 0), 0),
      walkMin: legs.filter(l => l.kind === 'walk').reduce((s, l) => s + l.min, 0),
      live: transit.some(l => l.live),
      fare: fareOf(t),
      raw: t,
    };
  }

  function parseTrips(data) {
    const trips = list(data && data.trips).map(parseTrip).filter(Boolean).sort((a, b) => a.start - b.start);
    assignBusColors(trips);
    const dt = (data && data.dateTime) || {};
    const amb = p => Array.isArray(p && p.points) && p.points.length > 1;
    return {
      trips,
      ttpFrom: dt.ttpFrom || '', ttpTo: dt.ttpTo || '',
      ambiguous: amb(data && data.origin) || amb(data && data.destination),
    };
  }

  const api = { DUBAI, list, p2, parts, hhmm, ymd, dayLabel, ymdLabel, stampMs, classify, parseLeg, parseTrip, parseTrips, fareOf, parseCoord, parsePath, colorFor, KIND_COLOR };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.BW = api;
})(typeof self !== 'undefined' ? self : this);
