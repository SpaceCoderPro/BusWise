(() => {
  'use strict';
  const BW = window.BW;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = n => `<svg aria-hidden="true"><use href="#i-${n}"/></svg>`;

  /* ---------- storage: everything the user saves stays in this browser (localStorage), never on the server ---------- */
  const store = (() => {
    const mem = {};
    let ls = null;
    try { ls = window.localStorage; ls.setItem('bw.t', '1'); ls.removeItem('bw.t'); } catch (e) { ls = null; }   // private mode, blocked storage
    return {
      get(k, d) {
        try { const raw = ls && ls.getItem('bw.' + k); if (raw != null) return JSON.parse(raw); } catch (e) { /* corrupt value: fall through */ }
        return k in mem ? mem[k] : d;
      },
      set(k, v) {
        mem[k] = v;
        try { if (ls) ls.setItem('bw.' + k, JSON.stringify(v)); } catch (e) { /* quota: keep the in-memory copy */ }
        try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) { /* optional */ }
      },
      clear() {
        Object.keys(mem).forEach(k => delete mem[k]);
        try { if (ls) Object.keys(ls).filter(k => k.startsWith('bw.') && k !== 'bw.api').forEach(k => ls.removeItem(k)); } catch (e) { /* ignore */ }
      },
    };
  })();
  const API = (() => { try { return localStorage.getItem('bw.api') || '/api'; } catch (e) { return '/api'; } })();

  /* ---------- places ---------- */
  const okPlace = p => !!p && typeof p === 'object' && typeof p.name === 'string' && typeof p.value === 'string' && p.value !== '' && (p.type === 'any' || p.type === 'stopID');
  const slim = p => ({ name: p.name, short: p.short || p.name, sub: p.sub || '', kind: p.kind || '', type: p.type, value: p.value, coord: typeof p.coord === 'string' ? p.coord : null });
  const recentPlaces = () => { const v = store.get('recent', []); return Array.isArray(v) ? v.filter(okPlace).map(slim).slice(0, 8) : []; };
  const loadFavs = () => { const v = store.get('favs', []); return Array.isArray(v) ? v.filter(f => f && okPlace(f.from) && okPlace(f.to)).map(f => ({ from: slim(f.from), to: slim(f.to) })).slice(0, 8) : []; };
  const state = { from: null, to: null, mode: 'now', route: ['LEASTTIME', 'LEASTINTERCHANGE', 'LEASTWALKING'].includes(store.get('route', '')) ? store.get('route', '') : 'LEASTTIME', trips: [], demo: false };
  let favs = loadFavs();

  const placeKey = p => (p ? p.type + ':' + p.value : '');
  const pairKey = (a, b) => placeKey(a) + '>' + placeKey(b);

  function pointToPlace(p) {
    const ref = p.ref || {}, isStop = p.anyType === 'stop';
    const ll = BW.parseCoord(ref.coords);
    let coord = null;
    if (ll) coord = `${ll[1].toFixed(5)}:${ll[0].toFixed(5)}:WGS84[dd.ddddd]`;
    else { const [x, y] = String(ref.coords || '').split(',').map(v => Math.round(+v)); if (x > 1000 && y > 1000) coord = `${x}:${y}:DMGV`; }
    return {
      name: p.name, short: p.object || p.name, sub: p.mainLoc || ref.place || '', kind: p.anyType,
      type: isStop ? 'stopID' : 'any', value: isStop ? (p.stateless || ref.id) : p.stateless, coord,
    };
  }

  /* ---------- network ---------- */
  class ApiError extends Error { constructor(m, retry) { super(m); this.retry = !!retry; } }
  async function api(name, params, tries = 2) {
    if (navigator.onLine === false) throw new Error('You are offline.');
    for (let attempt = 1; ; attempt++) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 45000);
      try {
        const res = await fetch(`${API}/${name}?${new URLSearchParams(params)}`, { signal: ctl.signal });
        const text = await res.text();
        let data;
        try { data = JSON.parse(text); } catch (e) {
          throw new ApiError(res.ok ? 'Wojhati sent something that is not JSON.' : `The server answered with status ${res.status}.`, res.status >= 500);
        }
        if (data && data.error && !data.stopFinder && !data.trips) throw new ApiError(String(data.error), res.status >= 500);
        if (res.headers.get('x-buswise-demo')) state.demo = true;
        return data;
      } catch (e) {
        if (e.name === 'AbortError') throw new Error('Wojhati took too long to answer.');
        if (!(e instanceof ApiError)) e = new ApiError('Could not reach the server.', true);
        if (!e.retry || attempt >= tries) throw e;
        await new Promise(r => setTimeout(r, 700));
      } finally { clearTimeout(timer); }
    }
  }

  /* ---------- planner: autocomplete ---------- */
  function setupField(key) {
    const wrap = $(`.field[data-f="${key}"]`), input = $('input', wrap), ul = $('.suggest', wrap), clear = $('.clear', wrap);
    let timer, seq = 0, items = [];
    const close = () => { ul.hidden = true; };
    const pick = p => {
      state[key] = p; input.value = p.short || p.name; clear.hidden = false; close();
      const rec = recentPlaces().filter(r => placeKey(r) !== placeKey(p));
      store.set('recent', [p, ...rec].slice(0, 8));
      syncSave();
      if (key === 'from' && !state.to) $('#to').focus();
    };
    const render = (list, hint) => {
      items = list;
      ul.innerHTML = list.length
        ? list.map((p, i) => `<li role="option" data-i="${i}">${icon(p.kind === 'stop' ? 'stop' : 'pin')}<div><div class="t">${esc(p.short || p.name)}</div><div class="s">${esc(p.sub)}</div></div></li>`).join('')
        : `<li class="hint">${esc(hint || 'No matches')}</li>`;
      ul.hidden = false;
    };
    const search = async q => {
      const mine = ++seq;
      render([], 'Searching…');
      try {
        const d = await api('XML_STOPFINDER_REQUEST', { language: 'en', outputFormat: 'JSON', type_sf: 'any', name_sf: q, coordOutputFormat: 'WGS84' });
        if (mine !== seq) return;
        let pts = d && d.stopFinder && d.stopFinder.points;
        pts = Array.isArray(pts) ? pts : (pts && pts.point ? BW.list(pts.point) : []);
        render(pts.map(pointToPlace).filter(p => p.value).slice(0, 8), 'No stops or places match that. Try a shorter name.');
        showDemo();
      } catch (e) { if (mine === seq) render([], 'Search failed: ' + e.message); }
    };
    input.addEventListener('input', () => {
      state[key] = null; clear.hidden = !input.value; clearTimeout(timer);
      syncSave();
      const q = input.value.trim();
      if (q.length < 2) { seq++; const r = recentPlaces(); r.length ? render(r, '') : close(); return; }
      timer = setTimeout(() => search(q), 250);
    });
    input.addEventListener('focus', () => {
      input.select();
      if (!input.value) { const r = recentPlaces(); if (r.length) render(r, ''); }
    });
    ul.addEventListener('pointerdown', e => {
      const li = e.target.closest('li[data-i]');
      if (li) { e.preventDefault(); pick(items[+li.dataset.i]); }
    });
    clear.addEventListener('click', () => { input.value = ''; state[key] = null; clear.hidden = true; syncSave(); input.focus(); });
    input.addEventListener('keydown', e => {
      if (e.key === 'Escape') close();
      if (e.key === 'Enter' && !ul.hidden && items[0] && !state[key]) { e.preventDefault(); pick(items[0]); }
    });
    document.addEventListener('pointerdown', e => { if (!wrap.contains(e.target)) close(); });
    return { set(p) { state[key] = p; input.value = p ? (p.short || p.name) : ''; clear.hidden = !p; } };
  }
  const fields = { from: setupField('from'), to: setupField('to') };

  $('#swap').addEventListener('click', () => {
    const f = state.from, t = state.to;
    fields.from.set(t); fields.to.set(f); syncSave();
  });

  /* ---------- planner: when + preference ---------- */
  const nowLocal = () => new Date(Date.now() + BW.DUBAI).toISOString().slice(0, 16);
  $('#at').value = nowLocal();
  $$('#when button').forEach(b => b.addEventListener('click', () => {
    state.mode = b.dataset.m;
    $$('#when button').forEach(x => x.setAttribute('aria-checked', x === b));
    $('#at').hidden = state.mode === 'now';
    if (state.mode !== 'now' && !$('#at').value) $('#at').value = nowLocal();
  }));
  $$('#pref button').forEach(b => {
    b.setAttribute('aria-checked', b.dataset.r === state.route);
    b.addEventListener('click', () => {
      state.route = b.dataset.r; store.set('route', state.route);
      $$('#pref button').forEach(x => x.setAttribute('aria-checked', x === b));
    });
  });

  /* ---------- saved trips ---------- */
  function renderQuick() {
    const q = $('#quick');
    q.hidden = !favs.length;
    q.innerHTML = favs.map((f, i) => `<div class="chip-wrap">
      <button type="button" class="chip" data-i="${i}">${esc(f.from.short)}${icon('arrow')}${esc(f.to.short)}</button>
      <button type="button" class="chip-x" data-i="${i}" aria-label="Remove saved trip ${esc(f.from.short)} to ${esc(f.to.short)}">&times;</button></div>`).join('');
  }
  $('#quick').addEventListener('click', e => {
    const x = e.target.closest('.chip-x');
    if (x) { favs.splice(+x.dataset.i, 1); store.set('favs', favs); renderQuick(); syncSave(); return; }
    const c = e.target.closest('.chip'); if (!c) return;
    const f = favs[+c.dataset.i]; if (!f) return;
    fields.from.set(f.from); fields.to.set(f.to); syncSave(); search();
  });
  function syncSave() {
    const on = state.from && state.to && favs.some(f => pairKey(f.from, f.to) === pairKey(state.from, state.to));
    $('#save').setAttribute('aria-pressed', !!on);
    $('#save').setAttribute('aria-label', on ? 'Remove this saved trip' : 'Save this trip');
  }
  $('#save').addEventListener('click', () => {
    if (!state.from || !state.to) return notice('warn', 'Choose From and To first', 'Pick both places from the suggestions, then save the trip.');
    const k = pairKey(state.from, state.to);
    favs = favs.some(f => pairKey(f.from, f.to) === k) ? favs.filter(f => pairKey(f.from, f.to) !== k) : [...favs, { from: state.from, to: state.to }].slice(-8);
    store.set('favs', favs); renderQuick(); syncSave();
  });

  /* ---------- notices ---------- */
  function notice(kind, title, body) {
    $('#notice').innerHTML = `<div class="note ${kind}" role="${kind === 'bad' ? 'alert' : 'status'}">${icon('warn')}<div><b>${esc(title)}</b>${body ? '<br>' + esc(body) : ''}</div></div>`;
  }
  const clearNotice = () => { $('#notice').innerHTML = ''; };
  const showDemo = () => { $('#demo').hidden = !state.demo; };

  /* ---------- search ---------- */
  function when() {
    if (state.mode === 'now') { const ms = Date.now(); return { dir: 'dep', date: BW.ymd(ms), time: BW.p2(BW.parts(ms).h) + BW.p2(BW.parts(ms).mi) }; }
    const v = $('#at').value || nowLocal();
    return { dir: state.mode, date: v.slice(0, 10).replace(/-/g, ''), time: v.slice(11, 13) + v.slice(14, 16) };
  }
  function tripParams(w, useCoord) {
    const place = (p, pre) => (useCoord && p.coord ? { ['type_' + pre]: 'coord', ['name_' + pre]: p.coord } : { ['type_' + pre]: p.type, ['name_' + pre]: p.value });
    return {
      language: 'en', outputFormat: 'JSON', useRealtime: '1', calcNumberOfTrips: '6', routeType: state.route,
      coordOutputFormat: 'WGS84',
      itdTripDateTimeDepArr: w.dir, itdDate: w.date, itdTime: w.time,
      ...place(state.from, 'origin'), ...place(state.to, 'destination'),
    };
  }

  async function search() {
    collapseAll(); clearNotice(); $('#results').innerHTML = '';
    if (!state.from || !state.to) {
      return notice('warn', 'Choose From and To', 'Type at least two letters, then tap a suggestion for each place.');
    }
    if (placeKey(state.from) === placeKey(state.to)) return notice('warn', 'From and To are the same place', '');
    document.activeElement && document.activeElement.blur();
    const go = $('.go'); go.disabled = true; go.textContent = 'Searching…';
    const slow = setTimeout(() => { go.textContent = 'Waking the server…'; }, 7000);
    $('#results').innerHTML = '<div class="skel"></div><div class="skel"></div><div class="skel"></div>';
    $('#results').scrollIntoView({ behavior: 'smooth', block: 'start' });
    try {
      const w = when();
      let parsed = BW.parseTrips(await api('XML_TRIP_REQUEST2', tripParams(w, false)));
      // Some places resolve more reliably by coordinates than by their stateless id.
      if (!parsed.trips.length && (state.from.coord || state.to.coord)) {
        const again = BW.parseTrips(await api('XML_TRIP_REQUEST2', tripParams(w, true)));
        if (again.trips.length) parsed = again;
      }
      showDemo();
      state.trips = parsed.trips;
      renderResults(parsed, w);
    } catch (e) {
      $('#results').innerHTML = '';
      notice('bad', "Couldn't reach Wojhati", e.message + ' Check your connection and try again.');
    } finally { clearTimeout(slow); go.disabled = false; go.textContent = 'Find journeys'; }
  }
  $('#form').addEventListener('submit', e => { e.preventDefault(); search(); });

  /* ---------- results ---------- */
  const lineIcon = k => ({ walk: 'walk', bus: 'bus', 'metro-red': 'metro', 'metro-green': 'metro', metro: 'metro', tram: 'tram', water: 'water', taxi: 'taxi' }[k] || 'other');
  const fareText = f => (f % 1 ? f.toFixed(2) : String(f));

  function ribbon(t) {
    return t.legs.map(l => {
      const seg = `<span class="seg ${l.kind}" style="--c:${l.color};flex:${Math.max(l.min, 1)} 1 0" title="${esc(l.kind === 'walk' ? 'Walk ' + l.min + ' min' : l.label)}">${icon(lineIcon(l.kind))}${l.kind === 'walk' ? '' : `<span class="lbl">${esc(l.label)}</span>`}</span>`;
      const wait = l.waitAfter ? `<span class="seg wait ${l.waitAfter >= 15 ? 'long' : ''}" style="flex:${l.waitAfter} 1 0" title="Wait ${l.waitAfter} min"><span class="lbl">${l.waitAfter}′</span></span>` : '';
      return seg + wait;
    }).join('');
  }
  function leaveText(ms) {
    const d = Math.round((ms - Date.now()) / 60000);
    if (d >= 180) return '';
    if (d < -1) return 'Departed';
    if (d <= 0) return 'Leave now';
    return d >= 60 ? `Leave in ${Math.floor(d / 60)} h ${d % 60} min` : `Leave in ${d} min`;
  }
  function waitCallout(t) {
    const w = t.legs.filter(l => l.waitAfter);
    if (!w.length) return '';
    const worst = w.reduce((a, b) => (b.waitAfter > a.waitAfter ? b : a));
    return `<span class="callout ${worst.waitAfter >= 15 ? 'long' : ''}">${icon('warn')}<span>${worst.waitAfter} min wait at ${esc(worst.to)}</span></span>`;
  }

  function renderResults(parsed, w) {
    const { trips } = parsed, box = $('#results');
    const to = parsed.ttpTo;
    if (to) {
      const end = Date.UTC(+to.slice(0, 4), +to.slice(4, 6) - 1, +to.slice(6, 8));
      const left = Math.ceil((end - (Date.now() + BW.DUBAI)) / 864e5);
      if (left <= 45 && left >= 0) notice('info', `Timetable data runs to ${BW.ymdLabel(to)}`, `That is in ${left} day${left === 1 ? '' : 's'}. Later dates may show no journeys until RTA publishes the next timetable.`);
    }
    if (!trips.length) {
      if (parsed.ambiguous) notice('warn', 'Wojhati could not pin down one of the places', 'Pick each place from the suggestion list instead of typing the full name.');
      else if (to && w.date > to) notice('warn', 'No timetable for that date yet', `Wojhati only has timetables up to ${BW.ymdLabel(to)}.`);
      else notice('warn', 'No journeys found', 'Try another time, or Least walking, or a nearby stop.');
      box.innerHTML = '';
      return;
    }
    const fastest = Math.min(...trips.map(t => t.minutes));
    const fewest = Math.min(...trips.map(t => t.changes));
    const fewestCount = trips.filter(t => t.changes === fewest).length;
    const when_ = `${BW.dayLabel(trips[0].start)}, ${w.dir === 'arr' ? 'arriving by ' : 'from '}${w.time.slice(0, 2)}:${w.time.slice(2)}`;
    box.innerHTML = `<p class="head">${esc(state.from.short)} to ${esc(state.to.short)}. ${esc(when_)}. Tap a journey for the map and steps.</p>` + trips.map((t, i) => {
      const badges = [];
      if (t.minutes === fastest && trips.some(x => x.minutes !== fastest)) badges.push('<span class="badge">Fastest</span>');
      if (t.changes === fewest && fewestCount < trips.length) badges.push('<span class="badge alt">Fewest changes</span>');
      return `<article class="trip" data-i="${i}">
        <button type="button" class="trip-head" aria-expanded="false" aria-controls="tb${i}" aria-label="Journey ${i + 1}: ${BW.hhmm(t.start)} to ${BW.hhmm(t.end)}, ${t.minutes} minutes. Show details">
          ${badges.join('')}
          <span class="trip-top"><span class="times">${BW.hhmm(t.start)}${icon('arrow')}${BW.hhmm(t.end)}</span><span class="dur">${t.minutes}<small>min</small></span></span>
          <span class="ribbon">${ribbon(t)}</span>
          <span class="meta">
            <span class="leave" data-start="${t.start}"><b>${esc(leaveText(t.start))}</b></span>
            ${t.live ? '<span class="live">Live</span>' : '<span class="sched">Scheduled</span>'}
            ${t.fare != null ? `<span><b>AED ${fareText(t.fare)}</b></span>` : ''}
            <span>${t.changes ? t.changes + (t.changes === 1 ? ' change' : ' changes') : 'Direct'}</span>
          </span>
          ${waitCallout(t)}
          <span class="more"><span class="more-t">Map and steps</span>${icon('chev')}</span>
        </button>
        <div class="trip-body" id="tb${i}" hidden></div>
      </article>`;
    }).join('');
    fitRibbons();
  }
  // A label that does not fit its segment is hidden (the icon, colour and the steps below still tell the story).
  function fitRibbons() {
    const labels = $$('.ribbon .lbl');
    labels.forEach(l => { l.hidden = false; });
    labels.forEach(l => { if (l.scrollWidth > l.clientWidth + 1) l.hidden = true; });
  }
  let fitTimer;
  window.addEventListener('resize', () => { clearTimeout(fitTimer); fitTimer = setTimeout(fitRibbons, 120); });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(fitRibbons);
  setInterval(() => $$('.leave').forEach(el => { el.innerHTML = `<b>${esc(leaveText(+el.dataset.start))}</b>`; }), 30000);

  /* ---------- expand in place ---------- */
  const maps = new Map();
  function collapseAll() {
    $$('.trip.open').forEach(card => {
      const i = +card.dataset.i;
      if (maps.has(i)) { maps.get(i).remove(); maps.delete(i); }
      card.classList.remove('open'); $('.more-t', card).textContent = 'Map and steps';
      $('.trip-head', card).setAttribute('aria-expanded', 'false');
      const body = $('.trip-body', card); body.hidden = true; body.innerHTML = '';
    });
  }
  $('#results').addEventListener('click', e => {
    const head = e.target.closest('.trip-head'); if (!head) return;
    const card = head.closest('.trip'), wasOpen = card.classList.contains('open');
    collapseAll();
    if (!wasOpen) expand(card);
  });

  function timeline(t) {
    const steps = [];
    t.legs.forEach(l => {
      if (l.kind === 'walk') {
        steps.push(`<li class="step walk"><span class="ico">${icon('walk')}</span><h3>Walk ${l.min} min</h3><p>${esc(l.from)} to ${esc(l.to)}${l.dist ? ` (${l.dist >= 1000 ? (l.dist / 1000).toFixed(1) + ' km' : l.dist + ' m'})` : ''}</p></li>`);
        return;
      }
      const late = l.delay > 0 ? ` <b>(+${l.delay} min)</b>` : '';
      const stops = l.stops.length > 2 ? `<details><summary>${l.stops.length - 1} stops</summary><ul class="stops">${l.stops.map(s => `<li><span>${esc(s.name)}</span><span>${esc(s.time)}</span></li>`).join('')}</ul></details>` : '';
      steps.push(`<li class="step ${l.kind}" style="--c:${l.color}"><span class="ico">${icon(lineIcon(l.kind))}</span>
        <h3><span class="tag">${esc(l.kind.startsWith('metro') ? l.label + ' line' : l.label)}</span>${l.dest ? 'to ' + esc(l.dest) : ''}</h3>
        <p>Board at <b>${esc(l.from)}</b>${l.fromPlat ? ', platform ' + esc(l.fromPlat) : ''}</p>
        <p>Departs <b>${BW.hhmm(l.depL)}</b>${late} ${l.live ? '<span class="live">Live</span>' : '<span class="sched">Scheduled</span>'}</p>
        ${stops}
        <p>Get off at <b>${esc(l.to)}</b> at <b>${BW.hhmm(l.arrL)}</b></p></li>`);
      if (l.waitAfter) steps.push(`<li class="wait-box"><span class="callout ${l.waitAfter >= 15 ? 'long' : ''}">${icon('warn')}<span>Wait ${l.waitAfter} min at ${esc(l.to)}</span></span></li>`);
    });
    return `<ol class="tl">${steps.join('')}</ol>`;
  }

  function expand(card) {
    const i = +card.dataset.i, t = state.trips[i]; if (!t) return;
    const body = $('.trip-body', card);
    const hasMap = t.legs.some(l => l.path.length > 1);
    body.innerHTML = (hasMap
      ? '<div class="mapwrap"><div class="map" role="img" aria-label="Map of the route"></div></div>'
      : '<p class="mapmsg">No map for this journey: Wojhati did not send route coordinates. The steps below are still correct.</p>')
      + timeline(t);
    body.hidden = false; card.classList.add('open');
    $('.trip-head', card).setAttribute('aria-expanded', 'true');
    $('.more-t', card).textContent = 'Hide details';
    if (hasMap) drawMap($('.map', body), t, i);
    requestAnimationFrame(() => card.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }

  /* ---------- map ---------- */
  function drawMap(el, t, idx) {
    if (!window.L) { el.parentElement.outerHTML = '<p class="mapmsg">The map library did not load. The steps below are still correct.</p>'; return; }
    const L = window.L;
    const map = L.map(el, { zoomControl: true, scrollWheelZoom: false, attributionControl: true, tap: false });
    maps.set(idx, map);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      { maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' }).addTo(map);
    if (matchMedia('(prefers-color-scheme: dark)').matches) el.classList.add('dark-tiles');

    const all = [];
    // casing first so every leg has a white outline on top of the map
    t.legs.filter(l => l.kind !== 'walk' && l.path.length > 1).forEach(l => L.polyline(l.path, { color: '#fff', weight: 10, opacity: .95, lineCap: 'round', lineJoin: 'round' }).addTo(map));
    t.legs.forEach(l => {
      if (l.path.length < 2) return;
      all.push(...l.path);
      L.polyline(l.path, l.kind === 'walk'
        ? { color: l.color, weight: 5, dashArray: '1 9', lineCap: 'round', opacity: .95 }
        : { color: l.color, weight: 6, lineCap: 'round', lineJoin: 'round' }).addTo(map);
    });
    // line number pins at the middle of each transit leg
    t.legs.forEach(l => {
      if (l.kind === 'walk' || l.path.length < 2) return;
      const mid = l.path[Math.floor(l.path.length / 2)];
      L.marker(mid, { interactive: false, keyboard: false, icon: L.divIcon({ className: `pin-icon ${l.kind}`, iconSize: [0, 0], html: `<span style="--c:${l.color}">${esc(l.label)}</span>` }) }).addTo(map);
    });
    // boarding / change points
    t.legs.forEach((l, k) => {
      if (l.kind === 'walk' || !l.ll.from) return;
      if (k === 0) return;
      L.circleMarker(l.ll.from, { radius: 7, color: l.color, weight: 4, fillColor: '#fff', fillOpacity: 1 })
        .bindTooltip(`${l.from} (${BW.hhmm(l.depL)})`).addTo(map);
    });
    const first = t.legs[0], last = t.legs[t.legs.length - 1];
    if (first.ll.from) L.circleMarker(first.ll.from, { radius: 9, color: '#fff', weight: 3, fillColor: '#0B2545', fillOpacity: 1 }).bindTooltip(`Start: ${first.from}`).addTo(map);
    if (last.ll.to) L.marker(last.ll.to, { icon: L.divIcon({ className: 'pin-icon end-icon', iconSize: [0, 0], html: '<span></span>' }), keyboard: false }).bindTooltip(`End: ${last.to}`).addTo(map);

    const fit = () => { map.invalidateSize(); map.fitBounds(L.latLngBounds(all), { padding: [30, 30], maxZoom: 17 }); };
    fit(); requestAnimationFrame(fit);

    // On touch screens the map starts locked so it never traps the page scroll.
    if (matchMedia('(pointer: coarse)').matches) {
      map.dragging.disable(); map.touchZoom.disable();
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'maplock'; b.textContent = 'Tap to move the map';
      b.addEventListener('click', () => { map.dragging.enable(); map.touchZoom.enable(); b.remove(); });
      el.parentElement.appendChild(b);
    }
  }

  /* ---------- boot ---------- */
  renderQuick(); syncSave();
  $('#forget').addEventListener('click', () => {
    if (!confirm('Remove saved trips, recent places and settings from this phone?')) return;
    store.clear(); location.reload();
  });
  // A free host may be asleep: poke it now so it is awake by the time the first search is sent.
  if (API === '/api') fetch('/healthz', { cache: 'no-store' }).catch(() => {});
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js').then(r => r.update()).catch(() => {});
    // A new version took over: reload once so the page and its scripts match.
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) return;
      try { if (sessionStorage.getItem('bw.reloaded')) return; sessionStorage.setItem('bw.reloaded', '1'); } catch (e) { return; }
      location.reload();
    });
  }
})();
