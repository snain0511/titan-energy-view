/*
 * NOVA web view (for the Titan meter display). Receives what the display publishes over MQTT and draws it. Read-only.
 *
 * Topics, with <id> the display ID:
 *   titan/<id>/live    every few seconds, retained: {t, day, hz, v[4], vll[4], a[4], kw[4], kvar[4], kva[4],
 *                      pf[4], thdv[4], thdi[4], unb[2], e{imp, exp, kvah, ind, cap, kvarh}, dmd, ct, fw, rssi}
 *                      Arrays are R, Y, B, total (or average). Negative kW = export. null = not known.
 *                      demo: true = made-up values sent while the meter has not answered since start-up.
 *   titan/<id>/days    hourly, retained: {d: [[day, imp kWh, exp kWh, max kW], ...]}, day = local days since 1970
 *   titan/<id>/status  retained: "online" or "offline" (the broker sends "offline" when the display drops)
 *   titan/<id>/alerts  retained: {t, a: [{k: key, x: text, s: since (Unix s)}]}, the warnings active now
 *   titan/<id>/vapid   retained: the display's public key for phone notifications (base64url)
 *   titan/<id>/push/<key>  written by this page, retained: {e: endpoint, p: p256dh, a: auth} of one phone
 *
 * Phone notifications are sent by the display itself (Web Push). On an iPhone they work once the page
 * has been added to the Home Screen and opened from there.
 *
 * The dashboard is a list of cards the viewer chooses, kept in this browser (localStorage "titan.layout").
 */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const S = {live: null, at: 0, days: [], status: "", conn: "", trend: [], demo: false, edit: false,
             open: new Set(), detail: null, range: 7, drange: 30, pick: -1, alerts: [], vapid: ""};
  const PH = ["R", "Y", "B"];
  let client = null, demoTimer = null, cards = [], layout = [], curId = "";

  // ---------- helpers ----------
  const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);
  const at = (arr, i) => (Array.isArray(arr) ? num(arr[i]) : null);
  function fmt(v, dec) {
    v = num(v);
    return v === null ? "--" : v.toLocaleString("en-IN", {minimumFractionDigits: dec, maximumFractionDigits: dec});
  }
  function kwDec(v) {
    v = Math.abs(v || 0);
    return v < 10 ? 3 : v < 100 ? 2 : 1;
  }
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function svg(tag, attrs, parent) {
    const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }
  function icon(d, size) {
    const s = svg("svg", {viewBox: "0 0 24 24", width: size || 18, height: size || 18, "aria-hidden": "true"});
    svg("path", {d, fill: "none", stroke: "currentColor", "stroke-width": 2.2, "stroke-linecap": "round", "stroke-linejoin": "round"}, s);
    return s;
  }
  function niceCeil(v) {
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
    return 10 * p;
  }
  function dayDate(d) {
    return new Date(d * 86400000).toLocaleDateString("en-IN", {day: "numeric", month: "short", timeZone: "UTC"});
  }
  function ago(ms) {
    const s = Math.round(ms / 1000);
    return s < 60 ? s + " s ago" : s < 3600 ? Math.round(s / 60) + " min ago" : Math.round(s / 3600) + " h ago";
  }
  const todayRow = (L) => S.days.find((d) => d[0] === num(L.day));

  // ---------- card catalogue ----------
  const W = {
    flow: {name: "Power flow", desc: "Live power and its direction", size: "L", wide: true},
    v: {name: "Voltage", desc: "Average, tap for R Y B", unit: "V", dec: 1, arr: "v", sub: "average, line to neutral",
        note: (L) => "Line to line: RY " + fmt(at(L.vll, 0), 1) + "  ·  YB " + fmt(at(L.vll, 1), 1) + "  ·  BR " + fmt(at(L.vll, 2), 1) + " V"},
    a: {name: "Current", desc: "Average, tap for R Y B", unit: "A", dec: 3, arr: "a", sub: "average",
        note: (L) => "Current unbalance " + fmt(at(L.unb, 1), 1) + " %"},
    pf: {name: "Power factor", desc: "Total, tap for R Y B", dec: 3, arr: "pf", sub: "total",
         note: () => "A minus sign means that phase's reactive power is positive, as the meter reports it."},
    hz: {name: "Frequency", desc: "Grid frequency", unit: "Hz", dec: 2, get: (L) => L.hz, sub: "grid"},
    kw: {name: "Active power", desc: "Total, tap for R Y B", unit: "kW", dec: 3, arr: "kw", abs: true,
         sub: (L) => (at(L.kw, 3) || 0) < 0 ? "total, exporting" : "total, importing"},
    kva: {name: "Apparent power", desc: "Total, tap for R Y B", unit: "kVA", dec: 3, arr: "kva", sub: "total"},
    kvar: {name: "Reactive power", desc: "Total, tap for R Y B", unit: "kvar", dec: 3, arr: "kvar", sub: "total"},
    vll: {name: "Line voltage", desc: "Average, tap for RY YB BR", unit: "V", dec: 1, arr: "vll", labels: ["RY", "YB", "BR"], sub: "average, line to line"},
    thdv: {name: "Voltage THD", desc: "Distortion, tap for R Y B", unit: "%", dec: 2, arr: "thdv", sub: "average"},
    thdi: {name: "Current THD", desc: "Distortion, tap for R Y B", unit: "%", dec: 2, arr: "thdi", sub: "average"},
    unb: {name: "Unbalance", desc: "Current unbalance", unit: "%", dec: 1, get: (L) => at(L.unb, 1), sub: (L) => "current · voltage " + fmt(at(L.unb, 0), 1) + " %"},
    exp: {name: "Exported", desc: "Meter total", unit: "kWh", dec: 2, get: (L) => L.e && L.e.exp, sub: "meter total", tone: "dark"},
    imp: {name: "Imported", desc: "Meter total", unit: "kWh", dec: 2, get: (L) => L.e && L.e.imp, sub: "meter total"},
    today: {name: "Today", desc: "Exported and imported today", unit: "kWh", dec: 2, get: (L) => { const t = todayRow(L); return t ? t[2] : null; },
            sub: (L) => { const t = todayRow(L); return "exported · imported " + (t ? fmt(t[1], 2) : "--") + " kWh"; }},
    dmd: {name: "Max demand", desc: "Highest demand", unit: "kVA", dec: 3, get: (L) => L.dmd, sub: "highest so far"},
    kvah: {name: "Apparent energy", desc: "Meter total", unit: "kVAh", dec: 2, get: (L) => L.e && L.e.kvah, sub: "meter total"},
    phases: {name: "Phase share", desc: "How power splits over R Y B", size: "L", wide: true},
    trend: {name: "Last 15 minutes", desc: "Power while this page is open", size: "L", wide: true},
    history: {name: "History", desc: "Daily export and import", size: "L", wide: true},
  };
  const DEFAULT = [["flow", "L"], ["v", "S"], ["a", "S"], ["pf", "S"], ["hz", "S"], ["phases", "L"], ["exp", "S"], ["imp", "S"], ["history", "L"]];

  function loadLayout() {
    let l = null;
    try {
      l = JSON.parse(localStorage.getItem("titan.layout") || "null");
    } catch (e) { /* use the default */ }
    const seen = new Set();
    const ok = Array.isArray(l) ? l.filter((c) => c && W[c.id] && /^[SML]$/.test(c.size) && !seen.has(c.id) && seen.add(c.id)) : [];
    layout = ok.length || Array.isArray(l) ? ok : DEFAULT.map(([id, size]) => ({id, size}));
  }
  function saveLayout() {
    try {
      localStorage.setItem("titan.layout", JSON.stringify(layout));
    } catch (e) { /* storage blocked: the layout lasts until the page is closed */ }
  }

  // ---------- cards and their placement ----------
  // Cards are placed by script into packed columns (no holes), and every change (a card opening, moving,
  // resizing, coming or going) slides the others to their new places with the same timing.
  const dash = $("dash");
  const addTile = el("button", "addtile", "+  Add cards");
  addTile.type = "button";
  addTile.onclick = () => openAdd();
  const EASE_MS = 360;
  const ro = new ResizeObserver(() => schedule());
  let raf = 0, cols = 0;

  function schedule() {
    if (!raf) raf = requestAnimationFrame(() => {
      raf = 0;
      place();
    });
  }
  window.addEventListener("resize", schedule);

  function still(ms) {
    dash.classList.add("still");
    clearTimeout(still.t);
    still.t = setTimeout(() => dash.classList.remove("still"), ms);
  }

  function renderDash() {
    for (const c of cards) {
      ro.unobserve(c.el);
      c.el.remove();
    }
    cards = layout.map((item) => makeCard(item));
    for (const c of cards) {
      dash.insertBefore(c.el, addTile.parentNode ? addTile : null);
      ro.observe(c.el);
    }
    dash.appendChild(addTile);
    refreshCtl();
    if (S.live) cards.forEach((c) => c.update(S.live));
    still(700);  // first placement (and web fonts arriving) without sliding
    place();
  }

  function makeCard(item) {
    const w = W[item.id];
    const c = el("section", "card w-" + item.id + " size-" + item.size + (w.tone ? " tone-" + w.tone : "") + (S.open.has(item.id) ? " open" : ""));
    c.setAttribute("aria-label", w.name);
    const ctl = el("div", "ctl");
    const btn = (label, d, fn, cls) => {
      const b = el("button", cls || "");
      b.type = "button";
      b.setAttribute("aria-label", label + ": " + w.name);
      b.appendChild(icon(d));
      b.onclick = fn;
      ctl.appendChild(b);
      return b;
    };
    const up = btn("Move up", "M12 19V5M6 11l6-6 6 6", () => move(item, -1));
    const down = btn("Move down", "M12 5v14M6 13l6 6 6-6", () => move(item, 1));
    btn("Change size", "M4 10V4h6M20 14v6h-6M4 4l7 7M20 20l-7-7", () => resize(item));
    btn("Remove", "M6 6l12 12M18 6 6 18", () => remove(item), "rm");
    c.appendChild(ctl);
    const update = item.id === "flow" ? flowCard(c) : item.id === "phases" ? shareCard(c)
      : item.id === "trend" ? trendCard(c) : item.id === "history" ? histCard(c) : metricCard(c, w, item.id);
    return {el: c, item, update, up, down};
  }

  function refreshCtl() {
    cards.forEach((c, i) => {
      c.up.disabled = i === 0;
      c.down.disabled = i === cards.length - 1;
    });
  }

  // Columns: 2 on a phone, 4 on a tablet, 6 on a wide screen. Small = 1 column, wide = 2, full = the row
  // (half of a wide screen). An opened small card takes 2 columns so its R Y B bars have room.
  function spanOf(c) {
    const s = c.item.size, open = c.el.classList.contains("open");
    if (cols === 2) return s === "S" && !open ? 1 : 2;
    if (s === "L") return cols === 4 ? 4 : 3;
    return s === "M" || open ? 2 : 1;
  }

  // Height a card will have at width w once its own animation has finished.
  function measure(node, w) {
    const k = node.cloneNode(true);
    k.classList.add("measure");
    k.style.width = w + "px";
    k.style.transform = "none";
    k.style.visibility = "hidden";
    dash.appendChild(k);
    const h = k.offsetHeight;
    k.remove();
    return h;
  }

  function place() {
    const cs = getComputedStyle(dash);
    const pl = parseFloat(cs.paddingLeft), pt = parseFloat(cs.paddingTop), pb = parseFloat(cs.paddingBottom);
    const inner = dash.clientWidth - pl - parseFloat(cs.paddingRight);
    const n = inner >= 1080 ? 6 : inner >= 680 ? 4 : 2;
    if (n !== cols) {
      if (cols) still(60);
      cols = n;
    }
    const gap = cols === 2 ? 10 : 16;
    const cw = (inner - gap * (cols - 1)) / cols;
    // First fit: each card, in order, goes to the highest free spot it fits (leftmost on a tie), so a
    // small card fills a hole left beside a tall one. The add tile always goes last, under everything.
    const placed = [];
    const free = (c0, span, top, h) => placed.every((r) =>
      c0 >= r.c1 || r.c0 >= c0 + span || top >= r.bottom + gap - 0.5 || r.top >= top + h + gap - 0.5);
    let bottom = 0;
    const list = cards.slice();
    if (S.edit) list.push({el: addTile, add: true});
    for (const c of list) {
      const span = c.add ? cols : Math.min(cols, spanOf(c));
      const w = span * cw + (span - 1) * gap;
      const settled = Math.abs(c.el.offsetWidth - w) < 0.5 && !c.el.classList.contains("anim");
      c.el.style.width = w + "px";
      const h = settled ? c.el.offsetHeight : measure(c.el, w);
      let at = null;
      const tops = c.add ? [bottom ? bottom + gap : 0] : [0, ...placed.map((r) => r.bottom + gap)].sort((x, y) => x - y);
      for (const top of tops) {
        for (let c0 = 0; c0 + span <= cols && !at; c0++) if (free(c0, span, top, h)) at = [c0, top];
        if (at) break;
      }
      placed.push({c0: at[0], c1: at[0] + span, top: at[1], bottom: at[1] + h});
      bottom = Math.max(bottom, at[1] + h);
      c.el.style.transform = "translate(" + (pl + at[0] * (cw + gap)).toFixed(1) + "px," + (pt + at[1]).toFixed(1) + "px)";
    }
    dash.style.height = pt + bottom + pb + "px";
  }

  function animate(node) {
    node.classList.add("anim");
    clearTimeout(node._t);
    node._t = setTimeout(() => {
      node.classList.remove("anim");
      schedule();
    }, EASE_MS + 40);
  }

  function move(item, d) {
    const i = layout.indexOf(item), j = i + d;
    if (i < 0 || j < 0 || j >= layout.length) return;
    [layout[i], layout[j]] = [layout[j], layout[i]];
    [cards[i], cards[j]] = [cards[j], cards[i]];
    saveLayout();
    refreshCtl();
    place();
  }
  function resize(item) {
    const c = cards.find((x) => x.item === item);
    const order = W[item.id].wide ? ["M", "L"] : ["S", "M", "L"];
    c.el.classList.remove("size-" + item.size);
    item.size = order[(order.indexOf(item.size) + 1) % order.length];
    c.el.classList.add("size-" + item.size);
    animate(c.el);
    saveLayout();
    place();
  }
  function remove(item) {
    const i = layout.indexOf(item);
    if (i < 0) return;
    const c = cards[i];
    layout.splice(i, 1);
    cards.splice(i, 1);
    ro.unobserve(c.el);
    c.el.classList.add("leaving");
    setTimeout(() => c.el.remove(), 300);
    saveLayout();
    refreshCtl();
    place();
  }
  function addCard(id) {
    const item = {id, size: W[id].size || "S"};
    layout.push(item);
    const c = makeCard(item);
    cards.push(c);
    c.el.style.transform = addTile.style.transform;
    dash.insertBefore(c.el, addTile);
    ro.observe(c.el);
    if (S.live) c.update(S.live);
    c.el.classList.add("entering");
    saveLayout();
    refreshCtl();
    place();
  }

  function metricCard(c, w, id) {
    const tap = el(w.arr ? "button" : "div", "tap");
    const top = el("div", "top2");
    top.appendChild(el("span", "name", w.name));
    tap.appendChild(top);
    const val = el("div", "val");
    const b = el("b");
    val.appendChild(b);
    if (w.unit) val.appendChild(el("small", "", w.unit));
    tap.appendChild(val);
    const sub = el("div", "sub");
    tap.appendChild(sub);
    c.appendChild(tap);
    const rows = [];
    let note = null;
    if (w.arr) {
      tap.type = "button";
      tap.setAttribute("aria-expanded", String(c.classList.contains("open")));
      const ch = el("span", "chev");
      ch.appendChild(icon("M6 9l6 6 6-6", 14));
      top.appendChild(ch);
      tap.onclick = () => {
        if (S.edit) return;
        const o = c.classList.toggle("open");
        tap.setAttribute("aria-expanded", String(o));
        if (o) S.open.add(id); else S.open.delete(id);
        animate(c);
        place();
      };
      const ph = el("div", "ph"), inner = el("div", "in"), list = el("div", "rows");
      ph.appendChild(inner);
      inner.appendChild(list);
      (w.labels || PH).forEach((lab, k) => {
        const r = el("div", "row p" + k);
        r.appendChild(el("span", "lab", lab));
        const bar = el("div", "bar"), f = el("i");
        bar.appendChild(f);
        r.appendChild(bar);
        const n = el("span", "num");
        r.appendChild(n);
        list.appendChild(r);
        rows.push([f, n]);
      });
      if (w.note) {
        note = el("div", "note");
        inner.appendChild(note);
      }
      c.appendChild(ph);
    }
    return (L) => {
      let v = w.arr ? at(L[w.arr], 3) : num(w.get(L));
      if (w.abs && v !== null) v = Math.abs(v);
      b.textContent = fmt(v, w.dec);
      sub.textContent = typeof w.sub === "function" ? w.sub(L) : w.sub || "";
      if (!w.arr) return;
      const vals = [0, 1, 2].map((k) => {
        const x = at(L[w.arr], k);
        return w.abs && x !== null ? Math.abs(x) : x;
      });
      const mx = Math.max(...vals.map((x) => Math.abs(x || 0))) || 1;
      rows.forEach(([f, n], k) => {
        f.style.width = (Math.abs(vals[k] || 0) / mx) * 100 + "%";
        n.textContent = fmt(vals[k], w.dec) + (w.unit ? " " + w.unit : "");
      });
      if (note) note.textContent = w.note(L);
    };
  }

  // Static markup only: values are filled in with textContent.
  const FLOW_HTML =
    '<div class="flowwrap"><div class="flowin"><div class="flowtop"><div><span class="fdir">Waiting for data</span><div class="big"><b class="fkw">--</b><small>kW</small></div></div>' +
    '<span class="chip">PF <b class="fpf">--</b><br><span class="fhz">--</span></span></div>' +
    '<svg class="flowsvg" viewBox="0 10 350 160" role="img" aria-label="Power flow between the solar plant, the meter and the building">' +
    '<path d="M86 48 C176 48 174 132 264 132" fill="none" stroke="#E3EBF7" stroke-width="12" stroke-linecap="round"/>' +
    '<path class="fl" d="M86 48 C176 48 174 132 264 132" fill="none" stroke-width="5" stroke-linecap="round"/>' +
    '<circle class="gnode" cx="50" cy="48" r="36" fill="#DBE7FE"/>' +
    '<circle cx="62" cy="29" r="5" fill="#F59E0B"/>' +
    '<path d="M33 60 L39 44 H67 L61 60 Z M36 52 H64 M48.3 44 L42.3 60 M57.7 44 L51.7 60 M47 60 V67 M42 67 H52" stroke="#1D4ED8" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<rect x="148" y="70" width="54" height="40" rx="14" fill="#FFFFFF" stroke="#C9D7EE" stroke-width="1.5"/>' +
    '<rect x="161" y="79" width="28" height="12" rx="3" fill="none" stroke="#0B1B33" stroke-width="1.6"/>' +
    '<path d="M163 100 H187" stroke="#0B1B33" stroke-width="1.6" stroke-linecap="round"/>' +
    '<circle cx="300" cy="132" r="36" fill="#EEF3FA"/>' +
    '<path d="M287 150 V116 H313 V150 M281 150 H319 M293 123 H296 M304 123 H307 M293 131 H296 M304 131 H307 M297 150 V141 H303 V150" stroke="#0B1B33" stroke-width="2.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<text x="50" y="102" text-anchor="middle">Solar</text><text x="175" y="128" text-anchor="middle">Meter</text><text x="300" y="84" text-anchor="middle">Building</text></svg></div></div>';

  function flowCard(c) {
    c.insertAdjacentHTML("beforeend", FLOW_HTML);
    const q = (s) => c.querySelector(s);
    return (L) => {
      const kw = at(L.kw, 3);
      const dir = kw === null ? "none" : Math.abs(kw) < 0.005 ? "idle" : kw < 0 ? "exp" : "imp";
      c.dataset.dir = dir;
      q(".fdir").textContent = (L.demo === true ? "Demo · " : "") +
        {none: "No reading", idle: "No power flow", exp: "Building to solar side", imp: "Solar to building"}[dir];
      q(".fkw").textContent = kw === null ? "--" : fmt(Math.abs(kw), kwDec(kw));
      q(".fpf").textContent = fmt(at(L.pf, 3), 3);
      q(".fhz").textContent = fmt(num(L.hz), 2) + " Hz";
    };
  }

  function shareCard(c) {
    const h = el("h3");
    h.appendChild(el("span", "", "Phase share"));
    h.appendChild(el("span", "", "active power, kW"));
    c.appendChild(h);
    const bar = el("div", "share"), segs = [el("i"), el("i"), el("i")];
    segs.forEach((s) => bar.appendChild(s));
    c.appendChild(bar);
    const lab = el("div", "sharel"), labs = PH.map((p) => {
      const s = el("span");
      s.appendChild(el("b", "", p));
      const t = document.createTextNode(" --");
      s.appendChild(t);
      lab.appendChild(s);
      return t;
    });
    c.appendChild(lab);
    return (L) => {
      PH.forEach((_, k) => {
        const v = at(L.kw, k);
        segs[k].style.flexGrow = String(Math.max(1, Math.round(Math.abs(v || 0) * 10000)));
        labs[k].textContent = " " + fmt(v === null ? null : Math.abs(v), 3);
      });
    };
  }

  function trendCard(c) {
    const h = el("h3");
    h.appendChild(el("span", "", "Last 15 minutes"));
    h.appendChild(el("span", "", "kW"));
    c.appendChild(h);
    const g = svg("svg", {class: "chart", viewBox: "0 0 600 150", preserveAspectRatio: "none"}, c);
    const note = el("div", "cnote");
    c.appendChild(note);
    return () => drawTrend(g, note);
  }

  function drawTrend(g, note) {
    g.textContent = "";
    const now = Date.now();
    const pts = S.trend.filter((p) => now - p[0] < 15 * 60000);
    if (pts.length < 2) {
      note.textContent = "Builds up while this page is open.";
      return;
    }
    const vals = pts.map((p) => Math.abs(p[1]));
    const top = niceCeil(Math.max(...vals) * 1.1 || 1);
    const x = (t) => 600 - ((now - t) / (15 * 60000)) * 600;
    const y = (v) => 142 - (v / top) * 134;
    for (let k = 0; k <= 2; k++) svg("line", {class: "axis", x1: 0, x2: 600, y1: y((top * k) / 2), y2: y((top * k) / 2)}, g);
    svg("polyline", {class: "line", points: pts.map((p, i) => x(p[0]).toFixed(1) + "," + y(vals[i]).toFixed(1)).join(" ")}, g);
    const lo = Math.min(...vals), hi = Math.max(...vals);
    note.textContent = "Low " + fmt(lo, kwDec(lo)) + "  ·  high " + fmt(hi, kwDec(hi)) + "  ·  scale " + top + " kW";
  }

  function histCard(c) {
    const h = el("h3");
    h.appendChild(el("span", "", "History"));
    const seg = el("div", "seg");
    for (const d of [7, 30]) {
      const b = el("button", d === S.range ? "on" : "", d + " days");
      b.type = "button";
      b.onclick = () => {
        S.range = d;
        for (const x of seg.children) x.classList.toggle("on", x === b);
        draw();
      };
      seg.appendChild(b);
    }
    h.appendChild(seg);
    c.appendChild(h);
    const box = el("div");
    c.appendChild(box);
    const draw = () => drawHist(box, S.range, false);
    return draw;
  }

  function drawHist(box, n, detail) {
    box.textContent = "";
    if (!S.days.length) {
      box.appendChild(el("div", "cnote", "No history yet. The display sends it once an hour."));
      return;
    }
    const last = S.days[S.days.length - 1][0];
    const byDay = new Map(S.days.map((d) => [d[0], d]));
    const list = [];
    for (let k = n - 1; k >= 0; k--) list.push(byDay.get(last - k) || [last - k, 0, 0, 0]);
    const mE = Math.max(...list.map((d) => num(d[2]) || 0)), mI = Math.max(...list.map((d) => num(d[1]) || 0));
    const span = mE + mI || 1, axis = 8 + 154 * (mE / span || 0.5), w = 600 / n;
    const g = svg("svg", {class: "chart h", viewBox: "0 0 600 170", preserveAspectRatio: "none"}, box);
    const pick = detail ? S.pick : -1;
    if (pick >= 0 && pick < n) svg("rect", {class: "sel", x: pick * w, y: 0, width: w, height: 170}, g);
    list.forEach((d, i) => {
      const e = ((num(d[2]) || 0) / span) * 154, im = ((num(d[1]) || 0) / span) * 154;
      const bw = Math.max(1, w * 0.64), bx = i * w + (w - bw) / 2, rx = Math.min(4, bw / 3);
      if (e > 0) svg("rect", {class: "exp", x: bx, y: axis - e, width: bw, height: e, rx}, g);
      if (im > 0) svg("rect", {class: "imp", x: bx, y: axis, width: bw, height: im, rx}, g);
    });
    svg("line", {class: "axis", x1: 0, x2: 600, y1: axis, y2: axis}, g);
    const dates = el("div", "dates");
    for (const i of [0, Math.floor(n / 2), n - 1]) dates.appendChild(el("span", "", dayDate(list[i][0])));
    box.appendChild(dates);
    const lg = el("div", "legend");
    for (const [t, col] of [["Exported", "var(--blue)"], ["Imported", "var(--amber)"]]) {
      const s = el("span");
      const i = el("i");
      i.style.background = col;
      s.appendChild(i);
      s.appendChild(document.createTextNode(t));
      lg.appendChild(s);
    }
    box.appendChild(lg);
    const tE = list.reduce((a, d) => a + (num(d[2]) || 0), 0), tI = list.reduce((a, d) => a + (num(d[1]) || 0), 0);
    if (detail) {
      g.onclick = (ev) => {
        const r = g.getBoundingClientRect();
        S.pick = Math.max(0, Math.min(n - 1, Math.floor(((ev.clientX - r.left) / r.width) * n)));
        drawHist(box, n, true);
      };
      const d = pick >= 0 && pick < n ? list[pick] : null;
      box.appendChild(el("div", "pick", d ? dayDate(d[0]) + ":  exported " + fmt(d[2], 2) + " kWh  ·  imported " + fmt(d[1], 2) + " kWh  ·  peak " + fmt(d[3], 2) + " kW" : "Tap a day for details."));
    }
    box.appendChild(el("div", "sum", "Last " + n + " days:  exported " + fmt(tE, 1) + " kWh  ·  imported " + fmt(tI, 1) + " kWh"));
  }

  // ---------- edit mode ----------
  function setEdit(on) {
    S.edit = on;
    document.body.classList.toggle("editing", on);
    $("edit-btn").setAttribute("aria-pressed", String(on));
    place();
  }
  $("edit-btn").onclick = () => setEdit(!S.edit);
  $("edit-done").onclick = () => setEdit(false);

  function openAdd() {
    const body = openSheet("Add cards", null);
    const have = new Set(layout.map((c) => c.id));
    const list = el("div", "addlist");
    const free = Object.keys(W).filter((id) => !have.has(id));
    if (!free.length) list.appendChild(el("div", "dnote", "Every card is already on the dashboard."));
    for (const id of free) {
      const b = el("button");
      b.type = "button";
      const t = el("div");
      t.appendChild(el("b", "", W[id].name));
      t.appendChild(el("span", "", W[id].desc));
      b.appendChild(t);
      const p = el("span", "plus");
      p.appendChild(icon("M12 5v14M5 12h14", 16));
      b.appendChild(p);
      b.onclick = () => {
        addCard(id);
        openAdd();
      };
      list.appendChild(b);
    }
    body.appendChild(list);
    const r = el("button", "reset", "Reset dashboard to default");
    r.type = "button";
    r.onclick = () => {
      layout = DEFAULT.map(([id, size]) => ({id, size}));
      saveLayout();
      renderDash();
      closeAll();
    };
    body.appendChild(r);
  }

  // ---------- menu and detail sheets ----------
  const DETAILS = {
    phases: {name: "Phases", desc: "V, A, kW, PF for R Y B", icon: "M2 12c2-6 4-6 6 0s4 6 6 0 4-6 6 0"},
    power: {name: "Power", desc: "Active, reactive, apparent", icon: "M4 20 20 4M4 20V9M4 20h11"},
    energy: {name: "Energy", desc: "kWh, kVAh, kvarh totals", icon: "M7 4h10v17H7zM10 2h4M10 9h4"},
    history: {name: "History", desc: "Daily export and import", icon: "M5 20V10M12 20V4M19 20v-7"},
    quality: {name: "Quality", desc: "Distortion and balance", icon: "M3 12h4l3-8 4 16 3-8h4"},
    demand: {name: "Demand", desc: "Maximum demand", icon: "M4 18a8 8 0 1 1 16 0M12 18l4-6"},
  };

  function buildMenu() {
    const box = $("menu-tiles");
    for (const id in DETAILS) {
      const d = DETAILS[id];
      const b = el("button");
      b.type = "button";
      b.appendChild(icon(d.icon, 22));
      b.appendChild(el("b", "", d.name));
      b.appendChild(el("span", "", d.desc));
      b.onclick = () => openDetail(id);
      box.appendChild(b);
    }
  }

  function table(head, rows) {
    const wrap = el("div", "scroll"), t = el("table", "tbl"), hr = el("tr");
    head.forEach((h, i) => hr.appendChild(el("th", ["", "r", "y", "b", ""][i], h)));
    t.appendChild(hr);
    for (const [name, arr, dec, unit, abs] of rows) {
      const tr = el("tr"), n = el("td", "", name);
      if (unit) n.appendChild(el("small", "", unit));
      tr.appendChild(n);
      for (let k = 0; k < 4; k++) {
        let v = at(arr, k);
        if (abs && v !== null) v = Math.abs(v);
        tr.appendChild(el("td", k === 3 ? "tot" : "", fmt(v, dec)));
      }
      t.appendChild(tr);
    }
    wrap.appendChild(t);
    return wrap;
  }
  function tiles(list) {
    const g = el("div", "grid2");
    for (const [lab, v, dec, unit] of list) {
      const d = el("div");
      d.appendChild(el("label", "", lab));
      d.appendChild(el("b", "", fmt(v, dec)));
      d.appendChild(el("span", "", unit));
      g.appendChild(d);
    }
    return g;
  }

  function fillDetail(id, body) {
    body.textContent = "";
    const L = S.live || {};
    const E = L.e || {};
    if (id === "phases") {
      body.appendChild(table(["", "R", "Y", "B", "Avg / total"], [
        ["Voltage", L.v, 1, "V"], ["Line voltage", L.vll, 1, "V"], ["Current", L.a, 3, "A"],
        ["Active", L.kw, 3, "kW", true], ["Power factor", L.pf, 3, ""]]));
      body.appendChild(el("p", "dnote", "Line voltage columns are RY, YB and BR. Unbalance: voltage " + fmt(at(L.unb, 0), 1) + " %, current " + fmt(at(L.unb, 1), 1) + " %."));
    } else if (id === "power") {
      body.appendChild(table(["", "R", "Y", "B", "Total"], [
        ["Active", L.kw, 3, "kW", true], ["Reactive", L.kvar, 3, "kvar"], ["Apparent", L.kva, 3, "kVA"], ["Power factor", L.pf, 3, ""]]));
      body.appendChild(el("p", "dnote", "Active power is shown without sign; the overview says whether it flows to or from the grid. A minus on power factor means that phase's reactive power is positive, as the meter reports it."));
    } else if (id === "energy") {
      body.appendChild(tiles([["Active import", E.imp, 2, "kWh"], ["Active export", E.exp, 2, "kWh"], ["Apparent", E.kvah, 2, "kVAh"],
        ["Reactive, inductive", E.ind, 3, "kvarh"], ["Reactive, capacitive", E.cap, 3, "kvarh"], ["Reactive, total", E.kvarh, 3, "kvarh"]]));
      body.appendChild(el("p", "dnote", "Totals counted by the meter since it was installed or last reset."));
    } else if (id === "history") {
      const seg = el("div", "seg");
      const box = el("div");
      for (const d of [7, 30, 62]) {
        const b = el("button", d === S.drange ? "on" : "", d + " days");
        b.type = "button";
        b.onclick = () => {
          S.drange = d;
          S.pick = -1;
          for (const x of seg.children) x.classList.toggle("on", x === b);
          drawHist(box, d, true);
        };
        seg.appendChild(b);
      }
      body.appendChild(seg);
      body.appendChild(box);
      drawHist(box, S.drange, true);
    } else if (id === "quality") {
      body.appendChild(table(["", "R", "Y", "B", "Avg"], [["Voltage THD", L.thdv, 2, "%"], ["Current THD", L.thdi, 2, "%"]]));
      body.appendChild(tiles([["Voltage unbalance", at(L.unb, 0), 1, "%"], ["Current unbalance", at(L.unb, 1), 1, "%"], ["Frequency", L.hz, 2, "Hz"]]));
    } else if (id === "demand") {
      body.appendChild(tiles([["Maximum demand", L.dmd, 3, "kVA"], ["CT primary", L.ct, 0, "A"]]));
      body.appendChild(el("p", "dnote", "Last month's demand: the meter's register for it has not been found yet."));
    }
  }

  function openSheet(title, detail) {
    $("menu").classList.remove("on");
    S.detail = detail;
    $("sheet-title").textContent = title;
    const body = $("sheet-body");
    body.textContent = "";
    $("sheet").classList.add("on");
    $("sheet").setAttribute("aria-hidden", "false");
    document.body.classList.add("lock");
    return body;
  }
  function openDetail(id) {
    S.pick = -1;
    fillDetail(id, openSheet(DETAILS[id].name, id));
  }
  function closeAll() {
    for (const id of ["menu", "sheet"]) {
      $(id).classList.remove("on");
      $(id).setAttribute("aria-hidden", "true");
    }
    S.detail = null;
    document.body.classList.remove("lock");
  }
  $("menu-btn").onclick = () => {
    $("menu").classList.add("on");
    $("menu").setAttribute("aria-hidden", "false");
    document.body.classList.add("lock");
  };
  document.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-close]")) closeAll();
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && document.body.classList.contains("lock")) closeAll();
  });
  $("m-edit").onclick = () => {
    closeAll();
    setEdit(true);
  };
  $("m-conn").onclick = () => {
    closeAll();
    openSetup();
  };

  function renderDevice() {
    const L = S.live || {};
    $("dv-state").textContent = S.demo ? "Demo" : S.status === "offline" ? "Offline" : S.at ? "Online" : "--";
    $("dv-wifi").textContent = num(L.rssi) !== null ? L.rssi + " dBm" : "--";
    $("dv-ct").textContent = num(L.ct) !== null ? L.ct + " / 5 A" : "--";
    $("dv-clock").textContent = num(L.t) !== null ? new Date(L.t * 1000).toLocaleTimeString("en-IN") : "--";
    $("dv-fw").textContent = typeof L.fw === "string" ? L.fw.slice(0, 12) : "--";
  }

  // ---------- status ----------
  function renderStatus() {
    const age = Date.now() - S.at;
    let cls = "", txt = "Not connected";
    if (S.demo) {
      cls = "demo"; txt = "Demo data · updated " + (S.at ? ago(age) : "--");
    } else if (S.conn === "connecting") {
      txt = "Connecting…";
    } else if (S.conn === "refused") {
      cls = "off"; txt = "Login refused";
    } else if (S.conn === "closed") {
      cls = "off"; txt = "Reconnecting…";
    } else if (S.conn === "connected") {
      if (S.status === "offline") {
        cls = "off"; txt = S.at ? "Display offline · last data " + ago(age) : "Display offline";
      } else if (!S.at) {
        txt = "Waiting for the display";
      } else if (age < 30000 && S.live && S.live.demo === true) {
        cls = "demo"; txt = "Demo from display, meter not connected · updated " + ago(age);
      } else if (age < 30000) {
        cls = "live"; txt = "Live · updated " + ago(age);
      } else {
        cls = "stale"; txt = "Last data " + ago(age);
      }
    }
    $("st").className = "st " + cls;
    $("st-text").textContent = txt;
  }
  setInterval(renderStatus, 1000);

  // ---------- data in ----------
  function onLive(L) {
    S.live = L;
    S.at = Date.now();
    const kw = at(L.kw, 3);
    if (kw !== null) {
      S.trend.push([S.at, kw]);
      S.trend = S.trend.filter((p) => S.at - p[0] < 15 * 60000);
    }
    cards.forEach((c) => c.update(L));
    if (S.detail && S.detail !== "history") fillDetail(S.detail, $("sheet-body"));
    renderDevice();
    renderStatus();
  }
  function onDays(D) {
    if (!D || !Array.isArray(D.d)) return;
    S.days = D.d.filter((r) => Array.isArray(r) && num(r[0]) !== null).sort((a, b) => a[0] - b[0]);
    if (S.live) cards.forEach((c) => c.update(S.live));
  }
  function onMessage(topic, text) {
    const kind = topic.split("/").pop();
    if (kind === "status") {
      S.status = text.trim();
      renderStatus();
      renderDevice();
      return;
    }
    if (kind === "vapid") {
      S.vapid = text.trim();
      return;
    }
    let j;
    try {
      j = JSON.parse(text);
    } catch (e) {
      return;
    }
    if (kind === "live") onLive(j);
    else if (kind === "days") onDays(j);
    else if (kind === "alerts") onAlerts(j);
  }

  // ---------- warnings ----------
  function onAlerts(j) {
    S.alerts = j && Array.isArray(j.a) ? j.a.filter((a) => a && typeof a.x === "string") : [];
    renderAlerts();
  }
  function renderAlerts() {
    const box = $("alerts");
    box.replaceChildren();
    box.hidden = S.alerts.length === 0;
    for (const a of S.alerts) {
      const row = el("div", "alert");
      row.appendChild(el("b", "", a.x));
      const since = num(a.s) ? new Date(a.s * 1000).toLocaleTimeString("en-IN", {hour: "2-digit", minute: "2-digit"}) : "";
      if (since) row.appendChild(el("span", "", "since " + since));
      box.appendChild(row);
    }
    schedule();
  }

  // ---------- phone notifications ----------
  const TEST_VAPID = "";  // set only in the test copy: a laptop key that stands in for the display
  const pushMsg = (t) => { $("push-msg").textContent = t; };
  const b64bytes = (s) => {
    const b = atob((s + "===".slice((s.length + 3) % 4)).replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(b, (c) => c.charCodeAt(0));
  };
  async function pushTopic(endpoint) {
    const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint)));
    return "titan/" + curId + "/push/" + Array.from(h.slice(0, 16), (x) => x.toString(16).padStart(2, "0")).join("");
  }
  async function currentSub() {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) return null;
    const reg = await navigator.serviceWorker.getRegistration();
    return reg ? reg.pushManager.getSubscription() : null;
  }
  async function refreshPush() {
    const sub = await currentSub().catch(() => null);
    $("m-push").textContent = sub ? "Turn off phone alerts" : "Turn on phone alerts";
  }
  $("m-push").onclick = async () => {
    try {
      if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
        const ios = /iPhone|iPad/.test(navigator.userAgent);
        pushMsg(ios ? "On iPhone: tap Share, then Add to Home Screen. Open NOVA from the Home Screen and turn alerts on there."
                    : "This browser cannot show notifications.");
        return;
      }
      if (!client || !client.up) {
        pushMsg("Not connected to the display yet. Try again in a moment.");
        return;
      }
      const key = TEST_VAPID || S.vapid;
      const old = await currentSub();
      const oldKey = old && old.options && old.options.applicationServerKey;
      const sameKey = oldKey && key && b64bytes(key).join() === new Uint8Array(oldKey).join();
      if (old) {  // turning off, or signed up with a key the display no longer uses: start again with the right one
        client.publish(await pushTopic(old.endpoint), "", true);
        await old.unsubscribe();
        if (sameKey) {
          pushMsg("Phone alerts are off on this device.");
          return refreshPush();
        }
      }
      if (!key) {
        pushMsg("The display has not shared its notification key yet. It needs the new firmware.");
        return;
      }
      if ((await Notification.requestPermission()) !== "granted") {
        pushMsg("Notifications are blocked. Allow them for NOVA in Settings, then try again.");
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: b64bytes(key)});
      const j = sub.toJSON();
      const ok = client.publish(await pushTopic(j.endpoint), JSON.stringify({e: j.endpoint, p: j.keys.p256dh, a: j.keys.auth}), true);
      pushMsg(ok ? "Phone alerts are on. The display will notify this device when a warning starts or clears."
                 : "Could not reach the display. Try again.");
      refreshPush();
    } catch (e) {
      pushMsg("Could not turn alerts on: " + (e && e.message ? e.message : e));
    }
  };
  // Demo: this page shows three made-up warnings as notifications itself. Needs no display or broker.
  $("m-demo").onclick = async () => {
    const msg = (t) => { $("demo-msg").textContent = t; };
    try {
      const ios = /iPhone|iPad/.test(navigator.userAgent);
      if (!("Notification" in window) || !("serviceWorker" in navigator) || (ios && !navigator.standalone)) {
        msg(ios ? "On iPhone: tap Share, then Add to Home Screen. Open NOVA from the Home Screen and tap this again."
                : "This browser cannot show notifications.");
        return;
      }
      if ((await Notification.requestPermission()) !== "granted") {
        msg("Notifications are blocked. Allow them for NOVA in Settings > Notifications, then try again.");
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      const now = Math.floor(Date.now() / 1000);
      const demo = [
        ["low_pf", "Demo: Low power factor", "Low power factor 0.78 at 12.4 kVA"],
        ["v_high", "Demo: Voltage high", "Voltage high: R 258 V"],
        ["unbalance", "Demo: Load unbalance", "Load unbalance 31 % (R 38, Y 22, B 21 A)"],
      ];
      const real = S.alerts;
      onAlerts({a: demo.map(([k, , x]) => ({k, x: x + " (demo)", s: now}))});
      setTimeout(() => onAlerts({a: real}), 60000);
      demo.forEach(([tag, title, body], i) =>
        setTimeout(() => reg.showNotification(title, {body, tag, icon: "icon-192.png", badge: "icon-192.png"}), i * 3000));
      msg("Sending 3 demo notifications, 3 s apart. Keep the app open until the third one arrives.");
    } catch (e) {
      msg("Could not show notifications: " + (e && e.message ? e.message : e));
    }
  };
  if ("serviceWorker" in navigator && location.protocol === "https:") {
    navigator.serviceWorker.register("sw.js").then(refreshPush, () => {});
  }

  // ---------- connection settings ----------
  function loadCfg() {
    try {
      const c = JSON.parse(localStorage.getItem("titan.cfg") || "null");
      if (c) c.pass = c.pass || sessionStorage.getItem("titan.pass") || "";
      return c;
    } catch (e) {
      return null;
    }
  }
  function saveCfg(c) {
    const keep = {url: c.url, user: c.user, id: c.id, remember: c.remember};
    if (c.remember) keep.pass = c.pass;
    try {
      localStorage.setItem("titan.cfg", JSON.stringify(keep));
      if (!c.remember) sessionStorage.setItem("titan.pass", c.pass);
    } catch (e) { /* storage blocked: asked again next time */ }
  }
  function stopAll() {
    if (client) client.stop();
    client = null;
    clearInterval(demoTimer);
    Object.assign(S, {demo: false, conn: "", status: "", at: 0, trend: [], days: [], live: null, alerts: [], vapid: ""});
    renderAlerts();
  }
  function connect(c) {
    stopAll();
    const id = c.id.trim();
    curId = id;
    client = new window.MqttLite(c.url.trim(), {
      username: c.user,
      password: c.pass,
      topics: ["titan/" + id + "/live", "titan/" + id + "/days", "titan/" + id + "/status",
               "titan/" + id + "/alerts", "titan/" + id + "/vapid"],
      onMessage,
      onState: (st, why) => {
        S.conn = st;
        if (st === "refused") {
          $("setup-err").textContent = why || "Refused";
          openSetup();
        }
        renderStatus();
      },
    });
    renderDash();
  }

  const dlg = $("setup"), form = $("setup-form");
  function openSetup() {
    const c = loadCfg() || {};
    form.url.value = c.url || "";
    form.user.value = c.user || "";
    form.pass.value = c.pass || "";
    form.id.value = c.id || "";
    form.remember.checked = !!c.remember;
    if (!dlg.open) dlg.showModal();
  }
  form.addEventListener("submit", (ev) => {
    const c = {url: form.url.value, user: form.user.value, pass: form.pass.value, id: form.id.value, remember: form.remember.checked};
    if (!/^wss:\/\//i.test(c.url.trim())) {
      ev.preventDefault();
      $("setup-err").textContent = "Address must start with wss:// (encrypted).";
      return;
    }
    $("setup-err").textContent = "";
    saveCfg(c);
    connect(c);
  });
  $("demo").addEventListener("click", () => {
    dlg.close();
    startDemo();
  });

  // ---------- demo data, shaped like the real 5-minute log of 1 Dec 2026 ----------
  function startDemo() {
    stopAll();
    S.demo = true;
    const today = Math.floor((Date.now() + 330 * 60000) / 86400000);
    const d = [];
    for (let k = 61; k >= 0; k--) {
      const day = today - k;
      const cloud = 0.45 + 0.55 * Math.abs(Math.sin(day * 1.7));
      d.push([day, k % 9 === 3 ? 0.4 : 0, +(2.6 * cloud).toFixed(2), +(0.48 * cloud).toFixed(3)]);
    }
    onDays({d});
    onAlerts({a: [{k: "low_pf", x: "Low power factor 0.82 at 3.1 kVA (demo)", s: Math.floor(Date.now() / 1000) - 840}]});
    let e = d.reduce((s, r) => s + r[2], 0) + 151.6, kvah = e * 1.04, t = 0;
    const tick = () => {
      t++;
      const kwp = [0.105, 0.163, 0.1].map((b) => b * (1 + 0.12 * Math.sin(t / 9) + 0.03 * Math.random()));
      const tot = kwp[0] + kwp[1] + kwp[2];
      const v = [236.1, 235.6, 235.9].map((x) => x + Math.random() * 0.8);
      const pf = [0.972, Math.random() < 0.5 ? -0.976 : 0.975, 0.971];
      const kva = kwp.map((p, k) => p / Math.abs(pf[k]));
      const a = kva.map((s, k) => (s * 1000) / v[k]);
      const kvar = kva.map((s, k) => Math.sign(pf[k]) * -Math.sqrt(Math.max(0, s * s - kwp[k] * kwp[k])));
      e += tot / 720;
      kvah += (kva[0] + kva[1] + kva[2]) / 720;
      const sum = (x) => x[0] + x[1] + x[2];
      onLive({
        t: Math.floor(Date.now() / 1000), day: today, hz: 49.95 + Math.random() * 0.02,
        v: [...v, sum(v) / 3], vll: v.map((x) => x * Math.sqrt(3)).concat(sum(v) / Math.sqrt(3)),
        a: [...a, sum(a) / 3], kw: [...kwp.map((x) => -x), -tot], kvar: [...kvar, sum(kvar)],
        kva: [...kva, sum(kva)], pf: [...pf, tot / sum(kva)], thdv: [3.05, 2.94, 2.76, 2.92], thdi: [19.98, 22.21, 20.06, 20.75],
        unb: [0.2, 23.5], e: {imp: 3.6, exp: e, kvah, ind: 0.91, cap: 35.2, kvarh: -34.3}, dmd: 0.398, ct: 5,
        fw: "demo", rssi: -67,
      });
    };
    renderDash();
    tick();
    demoTimer = setInterval(tick, 5000);
    renderStatus();
  }

  // A shared link carries a read-only login, so whoever has the link sees the readings without typing:
  //   #id=titan-xxxx&u=<user>&p=<password>[&url=wss://...]   (after #, so it is never sent to the web server)
  function linkCfg() {
    const h = new URLSearchParams(location.hash.slice(1));
    if (!h.get("id") || !h.get("p")) return null;
    return {url: h.get("url") || "wss://k91e6c19.ala.asia-southeast1.emqxsl.com:8084/mqtt",
            user: h.get("u") || "", pass: h.get("p"), id: h.get("id")};
  }

  // Built-in public viewer: anyone who opens the page sees the readings, no login.
  // This password is public on purpose. In EMQX, "titan-viewer" may ONLY subscribe to titan/titan-e9a8/#.
  const VIEWER = {url: "wss://k91e6c19.ala.asia-southeast1.emqxsl.com:8084/mqtt",
                  user: "titan-viewer", pass: "DmwAmvyUqPk7zezzNBkn", id: "titan-e9a8"};

  // ---------- start ----------
  loadLayout();
  buildMenu();
  renderDash();
  const link = linkCfg();
  if (new URLSearchParams(location.search).has("demo")) startDemo();
  else connect(link || VIEWER);
})();
