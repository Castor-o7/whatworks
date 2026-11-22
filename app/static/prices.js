// Price Check (/prices/): search a procedure, see an estimate. The method is docs/PRICE_CHECK.md.
//
// The data file (prices/data.json, written by scripts/build_site.py from data_sources/procedure-prices.json)
// holds only published Medicare figures; every estimate is computed here, in WWPrices.estimate():
//   each part of the bill = Medicare's amount x what private insurers pay relative to Medicare
// with a low, typical and high multiplier per kind of fee (data.multipliers, each one cited on the page).
(function () {
  "use strict";

  const PLACES = {
    office: { label: "Doctor's office", where: "in a doctor's office" },
    center: { label: "Surgery center", where: "at a surgery center" },
    hospital: { label: "Hospital outpatient", where: "at a hospital outpatient department" },
  };
  const SCAN_OFFICE = { label: "Imaging center or office", where: "at an imaging center or doctor's office" };
  const MIN_SHARE = 0.1;      // a setting is offered when at least this share of Medicare's cases happen there
  const THIN = 5000;          // fewer Medicare services than this a year: say the figures rest on little data

  const share = (p) => {
    const o = p.doctor.office ? p.doctor.office[0] : 0, f = p.doctor.facility ? p.doctor.facility[0] : 0;
    return o + f ? o / (o + f) : 0;
  };

  // Medicare pays a hospital outpatient department more than a surgery center for the same procedure.
  // Where CMS doesn't publish a hospital figure for a code, the hospital fee is estimated from the
  // center rate using the median of that ratio across the procedures that have both.
  function hospitalRatio(data) {
    const r = data.procedures.filter((p) => p.hospital && p.center).map((p) => p.hospital[1] / p.center).sort((a, b) => a - b);
    if (!r.length) return null;
    const m = r.length >> 1;
    return r.length % 2 ? r[m] : (r[m - 1] + r[m]) / 2;
  }

  /** The settings a procedure is priced in, most likely first. */
  function settings(p) {
    const office = p.doctor.office, facility = p.doctor.facility, s = share(p), out = [];
    // An office figure far below the facility one isn't the price of doing the procedure in an office
    // (Medicare always pays the doctor at least as much there); it comes from partial bills, so skip it.
    const officeOk = office && s >= MIN_SHARE && (!facility || office[1] >= 0.6 * facility[1]);
    const facilityOk = facility && 1 - s >= MIN_SHARE;
    if (officeOk) out.push("office");
    if (facilityOk && p.center) out.push("center");
    if (facilityOk && (p.hospital || p.center)) out.push("hospital");
    if (!out.length) {                       // nothing passed the tests: take whatever can be priced at all
      if (facility && p.center) out.push("center");
      if (facility && (p.hospital || p.center)) out.push("hospital");
      if (!out.length && office) out.push("office");
    }
    if (out[0] === "office" && s < 0.5 && out.length > 1) out.push(out.shift());   // mostly done in facilities
    return out;
  }

  function part(key, label, medicare, mult, extra) {
    return Object.assign({ key, label, medicare, low: medicare * mult.low, mid: medicare * mult.mid, high: medicare * mult.high }, extra);
  }

  /** The estimate for one procedure. opts: {state, setting, anesthesia}. */
  function estimate(data, p, opts) {
    opts = opts || {};
    const available = settings(p);
    const setting = available.includes(opts.setting) ? opts.setting : available[0];
    const place = setting === "office" ? "office" : "facility";
    const m = data.multipliers, parts = [], flags = {};
    const local = opts.state && p.states[opts.state] && p.states[opts.state][place];
    const fee = local || p.doctor[place];
    flags.state = local ? opts.state : null;
    flags.stateMissing = Boolean(opts.state && !local);
    parts.push(part("doctor", "Doctor's fee", fee[1], m.doctor, { billed: fee[2], services: fee[0] }));
    if (setting === "center") parts.push(part("center", "Surgery center fee", p.center, m.center, {}));
    if (setting === "hospital") {
      if (p.hospital) parts.push(part("hospital", "Hospital fee", p.hospital[1], m.hospital, { billed: p.hospital[2] }));
      else {
        flags.hospitalEstimated = true;
        parts.push(part("hospital", "Hospital fee", p.center * hospitalRatio(data), m.hospital, { estimated: true }));
      }
    }
    flags.anesthesiaAvailable = Boolean(p.anesthesia && setting !== "office");
    if (flags.anesthesiaAvailable && opts.anesthesia !== false) {
      parts.push(part("anesthesia", "Anesthesia", p.anesthesia.fee[1], m.anesthesia, { billed: p.anesthesia.fee[2] }));
    }
    const total = { medicare: 0, low: 0, mid: 0, high: 0 };
    for (const x of parts) for (const k in total) total[k] += x[k];
    const all = (p.doctor.office ? p.doctor.office[0] : 0) + (p.doctor.facility ? p.doctor.facility[0] : 0);
    flags.thin = all < THIN;
    return { setting, available, parts, total, flags };
  }

  /** Round to a figure that doesn't claim more precision than an estimate has. */
  function round(v) {
    const step = v < 100 ? 5 : v < 1000 ? 10 : v < 10000 ? 50 : 100;
    return Math.max(step, Math.round(v / step) * step);
  }
  const usd = (v) => "$" + round(v).toLocaleString("en-US");
  const exact = (v) => "$" + Math.round(v).toLocaleString("en-US");

  const fold = (s) => s.toLowerCase().normalize("NFD").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();

  /** Procedures matching a search, best first. Every word must appear somewhere in the entry. */
  function search(data, query) {
    const words = fold(query).split(" ").filter(Boolean);
    if (!words.length) return data.procedures.slice();
    const scored = [];
    for (const p of data.procedures) {
      const name = fold(p.name), aka = fold((p.aka || []).join(" ")), rest = fold(`${p.specialty} ${p.code} ${p.about} ${p.medicare_description}`);
      let score = 0, ok = true;
      for (const w of words) {
        const stem = w.length > 4 && w.endsWith("s") ? w.slice(0, -1) : w;   // "cataracts" finds "cataract"
        if (name.split(" ").some((t) => t.startsWith(stem))) score += 4;
        else if (name.includes(stem)) score += 3;
        else if (aka.includes(stem)) score += 2;
        else if (rest.includes(stem)) score += 1;
        else { ok = false; break; }
      }
      if (ok) scored.push([score, p]);
    }
    return scored.sort((a, b) => b[0] - a[0]).map((x) => x[1]);
  }

  const api = { settings, estimate, search, round, hospitalRatio };
  if (typeof module !== "undefined" && module.exports) { module.exports = api; return; }
  window.WWPrices = api;

  // ---------------------------------------------------------------- the page

  const root = document.getElementById("pc");
  if (!root) return;
  const $ = (id) => document.getElementById(id);
  const form = $("pc-form"), q = $("pc-q"), stateSel = $("pc-state"), detail = $("pc-detail"), count = $("pc-count");
  let data = null, byId = {}, current = null, setting = null, anesthesia = true;

  function el(tag, attrs, ...kids) {
    const node = document.createElement(tag);
    for (const k in attrs || {}) {
      if (attrs[k] == null || attrs[k] === false) continue;
      if (k === "class") node.className = attrs[k];
      else if (k === "text") node.textContent = attrs[k];
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), attrs[k]);
      else node.setAttribute(k, attrs[k] === true ? "" : attrs[k]);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) node.append(kid);
    return node;
  }

  const placeText = (p, key) => (key === "office" && p.specialty === "Scans and tests" ? SCAN_OFFICE : PLACES[key]);

  function readUrl() {
    const u = new URLSearchParams(location.search);
    const state = u.get("state");
    stateSel.value = data.states.includes(state) ? state : "";
    setting = u.get("where");
    anesthesia = u.get("anesthesia") !== "no";
    current = byId[u.get("p")] || null;
  }

  function writeUrl(push) {
    const u = new URLSearchParams();
    if (current) u.set("p", current.id);
    if (stateSel.value) u.set("state", stateSel.value);
    if (current && setting && setting !== settings(current)[0]) u.set("where", setting);
    if (!anesthesia) u.set("anesthesia", "no");
    const url = location.pathname + (u.toString() ? "?" + u : "");
    history[push ? "pushState" : "replaceState"](null, "", url);
  }

  function listPrices() {
    for (const span of root.querySelectorAll("[data-item]")) {
      const p = byId[span.dataset.item];
      const price = span.querySelector("[data-price]");
      if (p && price) price.textContent = "about " + usd(estimate(data, p, { state: stateSel.value }).total.mid);
    }
  }

  function filter() {
    const found = new Set(search(data, q.value).map((p) => p.id));
    for (const li of root.querySelectorAll("[data-item]")) li.hidden = !found.has(li.dataset.item);
    for (const g of root.querySelectorAll("[data-group]")) g.hidden = !g.querySelector("[data-item]:not([hidden])");
    $("pc-none").hidden = found.size > 0;
    const n = found.size;
    count.textContent = q.value.trim() ? `${n} ${n === 1 ? "match" : "matches"} for “${q.value.trim()}”` : `${n} procedures`;
  }

  function mark() {
    for (const a of root.querySelectorAll("a[data-id]")) {
      if (current && a.dataset.id === current.id) a.setAttribute("aria-current", "true");
      else a.removeAttribute("aria-current");
    }
  }

  // The range drawn to scale: Medicare's payment, the likely range, the best guess.
  function rangeFigure(t) {
    const max = t.high * 1.08, pct = (v) => (100 * v / max).toFixed(2) + "%";
    const summary = `Scale from $0 to ${usd(max)}. Medicare pays ${usd(t.medicare)}. Likely range ${usd(t.low)} to ${usd(t.high)}. Best guess ${usd(t.mid)}.`;
    return el("figure", { class: "pc-range" },
      el("div", { class: "pc-track", role: "img", "aria-label": summary },
        el("span", { class: "pc-band", style: `left:${pct(t.low)};width:${pct(t.high - t.low)}` }),
        el("span", { class: "pc-medicare", style: `left:${pct(t.medicare)}` }),
        el("span", { class: "pc-guess", style: `left:${pct(t.mid)}` })),
      el("div", { class: "pc-axis", "aria-hidden": "true" }, el("span", { text: "$0" }), el("span", { text: usd(max) })),
      el("figcaption", { class: "pc-legend" },
        el("span", {}, el("i", { class: "pc-key pc-key-medicare" }), `Medicare pays ${usd(t.medicare)}`),
        el("span", {}, el("i", { class: "pc-key pc-key-band" }), `Likely range ${usd(t.low)} – ${usd(t.high)}`),
        el("span", {}, el("i", { class: "pc-key pc-key-guess" }), `Best guess ${usd(t.mid)}`)));
  }

  function breakdown(e) {
    const head = ["Part of the bill", "Medicare pays", "Best guess", "Likely range", "List price"];
    const row = (cells, tag) => el("tr", {}, cells.map((c, i) => el(i ? tag : "th", { class: i ? "num" : null, scope: i ? null : "row", text: c })));
    const body = e.parts.map((x) => row([x.label + (x.estimated ? " (estimated)" : ""), exact(x.medicare), usd(x.mid),
      x.low === x.high ? usd(x.mid) : `${usd(x.low)} – ${usd(x.high)}`, x.billed ? exact(x.billed) : "not published"], "td"));
    const t = e.total;
    return el("div", { class: "pc-table-wrap" },
      el("table", { class: "chart-table pc-table" },
        el("caption", { class: "pc-caption", text: "What makes up the estimate" }),
        el("thead", {}, el("tr", {}, head.map((h, i) => el("th", { class: i ? "num" : null, scope: "col", text: h })))),
        el("tbody", {}, body),
        e.parts.length > 1 && el("tfoot", {}, row(["Total", exact(t.medicare), usd(t.mid), `${usd(t.low)} – ${usd(t.high)}`, ""], "td"))));
  }

  function notes(p, e) {
    const out = [], f = e.flags, state = stateSel.value;
    if (p.note) out.push(p.note);
    if (f.state) out.push(`The doctor's fee is ${state}'s own average. ${e.parts.length > 1 ? "Facility and anesthesia fees are national figures; Medicare adjusts them somewhat for local wages." : ""}`.trim());
    if (f.stateMissing) out.push(`Medicare paid for too few of these in ${state} to publish a reliable figure there, so this is the national average.`);
    if (f.hospitalEstimated) out.push(`Medicare doesn't publish a hospital figure for this procedure, so the hospital fee is estimated from the surgery center rate: across the procedures where both are published, Medicare pays hospitals about ${hospitalRatio(data).toFixed(1)} times as much.`);
    if (f.thin) out.push("Medicare pays for this procedure relatively rarely, so its averages rest on fewer cases than most on this page. Treat the estimate as rougher than usual.");
    if (f.anesthesiaAvailable) out.push("The anesthesia figure assumes an anesthesia provider is present for a short case; it is billed by time. With only local numbing there is no anesthesia bill.");
    out.push("“List price” is the average the providers billed Medicare. Almost no one pays it, but an uninsured patient who doesn't ask for a discount can be billed it.");
    return out;
  }

  function render(focus) {
    mark();
    if (!current) { $("pc-empty").hidden = false; for (const n of detail.querySelectorAll(".pc-card")) n.remove(); return; }
    const p = current, state = stateSel.value;
    const e = estimate(data, p, { state, setting, anesthesia });
    setting = e.setting;
    const t = e.total, place = placeText(p, e.setting);
    const scope = `${state || "U.S. average"}, ${place.where}`;

    const tabs = e.available.length > 1 && el("div", { class: "pc-where" },
      el("p", { class: "pc-label", id: "pc-where-label", text: "Where it's done" }),
      el("div", { class: "pc-seg", role: "group", "aria-labelledby": "pc-where-label" }, e.available.map((key) => {
        const other = estimate(data, p, { state, setting: key, anesthesia });
        return el("button", { type: "button", "aria-pressed": String(key === e.setting), onclick: () => { setting = key; writeUrl(); render(); } },
          el("span", { class: "pc-seg-name", text: placeText(p, key).label }), el("span", { class: "pc-seg-price", text: usd(other.total.mid) }));
      })));

    const toggle = e.flags.anesthesiaAvailable && el("label", { class: "pc-check" },
      el("input", { type: "checkbox", checked: anesthesia, onchange: (ev) => { anesthesia = ev.target.checked; writeUrl(); render(); } }),
      " Include an anesthesia provider");

    const cosmetic = p.cosmetic && el("aside", { class: "pc-cosmetic" },
      el("h3", { text: "If it's cosmetic" }),
      el("p", {}, "Insurance and Medicare pay only when a procedure is medically necessary. Done for appearance, it is priced on a separate, cash market: ",
        el("strong", { text: exact(p.cosmetic.fee) }), ` — ${p.cosmetic.label.charAt(0).toLowerCase() + p.cosmetic.label.slice(1)} (`,
        el("a", { href: p.cosmetic.url, rel: "noopener", text: p.cosmetic.source }), ")."));

    const card = el("article", { class: "pc-card" },
      el("header", { class: "pc-card-head" },
        el("p", { class: "kicker", text: p.specialty }),
        el("h2", { id: "pc-name", text: p.name }),
        el("p", { class: "pc-about", text: p.about }),
        el("p", { class: "pc-code" }, "Billing code ", el("strong", { text: p.code }), ` · Medicare's description: ${p.medicare_description}`)),
      tabs,
      el("div", { class: "pc-hero" },
        el("div", { class: "pc-hero-main" },
          el("p", { class: "pc-label", text: "Best guess, total price" }),
          el("p", { class: "pc-number", text: usd(t.mid) })),
        el("div", { class: "pc-hero-side" },
          el("p", { class: "pc-label", text: "Likely range" }),
          el("p", { class: "pc-number-2", text: `${usd(t.low)} – ${usd(t.high)}` }))),
      el("p", { class: "pc-scope", text: `${scope}. Private insurance or self-pay; Medicare itself pays about ${usd(t.medicare)}.` }),
      rangeFigure(t),
      toggle,
      breakdown(e),
      el("div", { class: "pc-notes" }, el("h3", { text: "Good to know" }), el("ul", {}, notes(p, e).map((n) => el("li", { text: n })))),
      cosmetic,
      el("p", { class: "pc-share" }, el("button", { type: "button", class: "pc-copy", onclick: copyLink, text: "Copy link to this estimate" }),
        el("span", { class: "pc-copied", role: "status", "aria-live": "polite" })));

    $("pc-empty").hidden = true;
    for (const n of detail.querySelectorAll(".pc-card")) n.remove();
    detail.append(card);
    document.title = `${p.name}: about ${usd(t.mid)} — Price Check`;
    if (focus) {
      detail.focus({ preventScroll: true });
      if (matchMedia("(max-width: 900px)").matches) detail.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
    }
  }

  function copyLink(ev) {
    const note = ev.target.parentNode.querySelector(".pc-copied");
    const done = (text) => { note.textContent = text; };
    if (navigator.clipboard) navigator.clipboard.writeText(location.href).then(() => done("Copied."), () => done(location.href));
    else done(location.href);
  }

  function choose(id, push) {
    current = byId[id] || null;
    setting = null;
    writeUrl(push);
    render(true);
  }

  root.addEventListener("click", (ev) => {
    const a = ev.target.closest("a[data-id]");
    if (!a || !data || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button) return;
    ev.preventDefault();
    choose(a.dataset.id, true);
  });
  q.addEventListener("input", () => data && filter());
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    if (!data) return;
    const first = search(data, q.value)[0];
    if (first && q.value.trim()) choose(first.id, true);
  });
  stateSel.addEventListener("change", () => { if (!data) return; writeUrl(); listPrices(); render(); });
  addEventListener("popstate", () => { if (!data) return; readUrl(); listPrices(); render(); });

  fetch(`${window.WW_BASE || ""}/prices/data.json`)
    .then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then((d) => {
      data = d;
      for (const p of d.procedures) byId[p.id] = p;
      readUrl();
      listPrices();
      filter();
      render();
    })
    .catch(() => {
      count.textContent = "The price data couldn't be loaded. Check your connection and reload the page.";
      count.classList.add("error");
    });
})();
