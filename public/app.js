/* ============================================================
   MLCare - Application logic (รองรับฐานข้อมูลจริง + ออฟไลน์)
   ============================================================ */
(function () {
  "use strict";

  var LS_RECORDS = "mlcare_records";
  var LS_SESSION = "mlcare_session";
  var LS_QUEUE = "mlcare_queue";
  var LS_TAB = "mlcare_tab";          // จำแท็บล่าสุด — F5 แล้วกลับหน้าเดิม
  var LS_VISITORS = "mlcare_visitors"; // รายชื่อผู้เคยใช้บริการ (ไม่มีข้อมูลการรักษา) — ล้างตอน logout
  var LS_ADMIN = "mlcare_admin";      // ข้อมูลแอดมินชุดล่าสุด — เปิดแล้วเห็นทันที (ล้างตอน logout)

  var USE_API = (typeof API_URL !== "undefined" && API_URL && ("" + API_URL).trim() !== "");
  var API = USE_API ? ("" + API_URL).trim() : "";

  /* คลังข้อมูล (เริ่มจากไฟล์ในเครื่องเป็น fallback แล้วทับด้วยข้อมูลจากชีต) */
  var DB = {
    nurses:    (typeof NURSES    !== "undefined") ? NURSES.slice()    : [],
    employees: (typeof EMPLOYEES !== "undefined") ? EMPLOYEES.slice() : [],
    medicines: (typeof MEDICINES !== "undefined") ? sortMeds(MEDICINES.slice()) : [],
    symptoms:  (typeof SYMPTOMS  !== "undefined") ? SYMPTOMS.slice()  : []
  };
  /* map ยา -> อาการ (จาก data.js) ใช้ตรวจ "ยาตรงกับอาการ" กับยาที่ดึงจากชีต */
  var SYMPTOM_MAP = {};
  if (typeof MEDICINES !== "undefined") MEDICINES.forEach(function (m) { SYMPTOM_MAP[m.name] = m.symptoms || []; });
  function attachSymptoms(list) {
    return list.map(function (m) {
      return { name: m.name, unit: m.unit, treats: m.treats, symptoms: m.symptoms || SYMPTOM_MAP[m.name] || [], min: m.min };
    });
  }

  var currentNurse = null, currentEmp = null, lastRecords = [], submitting = false, empMode = "emp";

  /* ---------- helpers ---------- */
  function $(id) { return document.getElementById(id); }
  function show(el) { el.classList.remove("hidden"); }
  function hide(el) { el.classList.add("hidden"); }
  /* ไอคอนเส้นจากชุดใน index.html */
  function ic(n) { return '<svg class="ic" aria-hidden="true"><use href="#i-' + n + '"/></svg>'; }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }
  function toast(msg) {
    var t = $("toast"); t.textContent = msg; t.classList.add("show");
    clearTimeout(t._h); t._h = setTimeout(function () { t.classList.remove("show"); }, 2600);
  }
  function loadRecords() { try { return JSON.parse(localStorage.getItem(LS_RECORDS)) || []; } catch (e) { return []; } }
  function saveRecords(l) { localStorage.setItem(LS_RECORDS, JSON.stringify(l)); }

  /* ---------- API ---------- */
  /* ตัวคั่น (Vercel) เร็วแต่บางเครือข่ายตัดการเชื่อมต่อ ปล่อยไว้จะค้าง ~20 วิ
     → ถ้าเงียบเกินกำหนดหรือต่อไม่ติด ให้ไปทางตรง (Apps Script) แทน */
  var SHEET = (typeof SHEET_URL !== "undefined" && SHEET_URL) ? ("" + SHEET_URL).trim() : API;
  var HAS_PROXY = USE_API && SHEET !== API;
  var READ_WAIT = 3500, PING_WAIT = 3000;
  var freshUntil = 0;               // เพิ่งเขียนทางตรง ตัวคั่นยังไม่รู้ → ช่วงนี้ขอของสดจากชีต
  /* ทุกคำขอเป็น POST และแนบบัตรผ่านใน body (ไม่ใส่ใน URL เดี๋ยวค้างในประวัติ/log) */
  function callApi(base, action, payload) {
    return fetch(base, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action: action, s: currentNurse ? currentNurse.s : undefined, payload: payload || {} })
    }).then(function (r) { return r.json(); });
  }
  /* บัตรหมดอายุ/ถูกยกเลิก → พากลับหน้า login */
  function guardSession(sent, res) {
    if (res && res.auth) {
      if (currentNurse && currentNurse.s === sent) { logout(); $("login-error").textContent = res.error || "กรุณาเข้าสู่ระบบใหม่"; }
      throw new Error(res.error || "กรุณาเข้าสู่ระบบใหม่");
    }
    return res;
  }
  function apiGet(action, params) {
    var sent = currentNurse && currentNurse.s;
    if (!sent) return Promise.reject(new Error("กรุณาเข้าสู่ระบบ"));
    var p;
    if (!HAS_PROXY) p = callApi(API, action, params);
    else {
      var viaParams = {}; for (var k in (params || {})) viaParams[k] = params[k];
      if (Date.now() < freshUntil) viaParams.fresh = 1;
      p = new Promise(function (resolve, reject) {
        var failed = 0, direct = false;
        function lose(e) { if (++failed === 2) reject(e); }
        function goDirect() {
          if (direct) return; direct = true;
          callApi(SHEET, action, params).then(resolve, lose);
        }
        var timer = setTimeout(goDirect, READ_WAIT);
        callApi(API, action, viaParams).then(function (res) { clearTimeout(timer); resolve(res); },
          function (e) { clearTimeout(timer); goDirect(); lose(e); });
      });
    }
    return p.then(function (res) {
      if (res && res.stale) staleSeen = true;
      return guardSession(sent, res);
    });
  }
  var staleSeen = false;            // ตัวคั่นตอบของเก่ามาก่อน และกำลังดึงของใหม่อยู่
  var RECHECK_MS = 7000;
  function apiPost(action, payload) {
    var sent = currentNurse && currentNurse.s;
    if (!sent && action !== "login") return Promise.reject(new Error("กรุณาเข้าสู่ระบบ"));
    /* เลือกทางให้จบก่อนส่ง แล้วส่งครั้งเดียว — ห้ามส่งซ้ำสองทาง เดี๋ยวบันทึกเบิ้ล */
    var road = !HAS_PROXY ? Promise.resolve(API) : proxyReachable().then(function (ok) {
      if (!ok && action !== "login") freshUntil = Date.now() + 120000;
      return ok ? API : SHEET;
    });
    return road.then(function (base) { return callApi(base, action, payload); }).then(function (res) {
      guardSession(sent, res);
      if (res && res.s && action !== "login" && currentNurse) keepSession(res);   // บัญชีตัวเองเปลี่ยน ได้บัตรใบใหม่
      return res;
    });
  }
  function proxyReachable() {
    return new Promise(function (resolve) {
      var t = setTimeout(function () { resolve(false); }, PING_WAIT);
      fetch(API + "?action=ping").then(function (r) { return r.json(); }).then(function (r) { clearTimeout(t); resolve(!!(r && r.ok)); },
        function () { clearTimeout(t); resolve(false); });
    });
  }

  /* ---------- data store (API หรือ localStorage) ---------- */
  var LS_BOOT = "mlcare_boot2";
  /* เรียงชื่อยาตามตัวอักษร: อังกฤษ A→Z ก่อน แล้วตามด้วยไทย ก→ฮ */
  function sortMeds(list) {
    return list.sort(function (a, b) {
      var ta = /^[฀-๿]/.test(a.name || ""), tb = /^[฀-๿]/.test(b.name || "");
      if (ta !== tb) return ta ? 1 : -1;
      return (a.name || "").localeCompare(b.name || "", ta ? "th" : "en", { sensitivity: "base", numeric: true });
    });
  }
  function applyBoot(res) {
    if (res.employees && res.employees.length) { DB.employees = res.employees; deptsFilled = false; }
    if (res.medicines && res.medicines.length) DB.medicines = sortMeds(attachSymptoms(res.medicines).filter(function (m) { return !/ไม่จ่าย|ไม่ได้จ่าย/.test(m.name); }));
    if (res.symptoms && res.symptoms.length)   DB.symptoms = res.symptoms;
  }
  /* ใช้ cache เดิมทันที (ไม่ต้องรอเน็ต) */
  function loadBootCache() {
    try { var c = JSON.parse(localStorage.getItem(LS_BOOT)); if (c && c.data) { applyBoot(c.data); return true; } } catch (e) {}
    return false;
  }
  function bootstrapData() {
    if (!USE_API) return Promise.resolve();
    var who = currentNurse;
    return apiGet("bootstrap").then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || "bootstrap failed");
      if (!currentNurse || !who || currentNurse.badge !== who.badge) return;   // ออกจากระบบไประหว่างรอ
      applyBoot(res);
      try { localStorage.setItem(LS_BOOT, JSON.stringify({ t: Date.now(), data: res })); } catch (e) {}
    });
  }
  function storeAddRecord(rec) {
    if (USE_API) {
      if (!rec.code) rec.code = genCode().code;   // สร้างโค้ดล่วงหน้า (ให้ตรงกันแม้ออฟไลน์)
      return apiPost("addRecord", rec).then(function (res) {
        if (res && res.ok) return res;
        throw new Error((res && res.error) || "save failed");   // error ทางธุรกิจ (สต๊อกไม่พอ) → ไม่เข้าคิว
      }, function () {
        queueRecord(rec);                                        // เน็ตหลุด → เก็บเข้าคิว
        return { ok: true, code: rec.code, offline: true };
      });
    }
    var gen = genCode();
    rec.code = gen.code; rec.nurseCode = currentNurse.code;
    rec.datetime = new Date().toISOString();
    var recs = loadRecords(); recs.push(rec); saveRecords(recs);
    return Promise.resolve({ ok: true, code: gen.code });
  }

  /* ---------- คิวออฟไลน์ (#7) ---------- */
  function loadQueue() { try { return JSON.parse(localStorage.getItem(LS_QUEUE)) || []; } catch (e) { return []; } }
  function saveQueue(q) { localStorage.setItem(LS_QUEUE, JSON.stringify(q)); }
  function queueRecord(rec) { var q = loadQueue(); q.push(rec); saveQueue(q); updateQueueBadge(); }
  function updateQueueBadge() {
    var el = $("queue-badge"); if (!el) return;
    var n = loadQueue().length;
    if (n > 0) { el.textContent = "⏳ รอส่ง " + n; show(el); } else hide(el);
  }
  var syncing = false;
  function syncQueue() {
    if (!USE_API || syncing || !currentNurse) return;      // ยังไม่ login = เก็บไว้ก่อน
    var q = loadQueue(); if (!q.length) return;
    var rec = q[0]; syncing = true;
    apiPost("addRecord", rec).then(function (res) {
      syncing = false;
      var qq = loadQueue(); qq.shift(); saveQueue(qq); updateQueueBadge();
      toast(res && res.ok ? "ซิงค์บันทึก " + rec.code + " แล้ว" : "ข้ามรายการซิงค์ไม่ได้: " + ((res && res.error) || ""));
      syncQueue();
    }, function () { syncing = false; /* ยังออฟไลน์ — เก็บไว้ก่อน */ });
  }
  function storeListRecords() {
    if (USE_API) return apiGet("records").then(function (res) {
      var list = (res && res.records) || [];
      if (res && res.ok) learnVisitors(list);
      return list;
    });
    learnVisitors(loadRecords());
    return Promise.resolve(loadRecords());
  }

  /* ---------- ผู้เคยใช้บริการ (แนะนำชื่อตอนพิมพ์) ----------
     ดึงจากบันทึกในชีต จึงเห็นเหมือนกันทุกเครื่อง — เก็บเฉพาะชื่อ/อายุ/บริษัท ไม่เก็บอาการหรือยา */
  var CONTRACTOR_ID = "รับเหมา";
  var visitors = { emp: [], con: [] };          // เรียงจากมาล่าสุดก่อน
  function toVisitor(r) {
    var name = ("" + (r.empName || "")).trim().replace(/\s+/g, " ");
    if (r.empId === CONTRACTOR_ID) {
      if (!name) return null;
      var sp = name.indexOf(" ");
      return { type: "con", key: norm(name) + "|" + norm(r.department), name: name,
        first: sp < 0 ? name : name.slice(0, sp), last: sp < 0 ? "" : name.slice(sp + 1),
        age: r.age || "", company: r.department || "", t: r.datetime || "" };
    }
    return r.empId ? { type: "emp", key: "" + r.empId, name: name, t: r.datetime || "" } : null;
  }
  function saveVisitors() { try { localStorage.setItem(LS_VISITORS, JSON.stringify(visitors)); } catch (e) {} }
  function learnVisitors(records) {
    if (!currentNurse) return;                  // ออกจากระบบไปแล้วระหว่างรอเน็ต
    var out = { emp: [], con: [] }, seen = {};
    records.map(toVisitor).filter(Boolean)
      .sort(function (a, b) { return a.t < b.t ? 1 : a.t > b.t ? -1 : 0; })
      .forEach(function (v) {
        var k = v.type + ":" + v.key; if (seen[k]) return;
        seen[k] = true; out[v.type].push(v);
      });
    visitors = out; saveVisitors();
  }
  function rememberVisitor(rec) {
    var v = toVisitor(rec); if (!v) return;
    visitors[v.type] = [v].concat(visitors[v.type].filter(function (x) { return x.key !== v.key; }));
    saveVisitors();
  }
  function loadVisitors() {
    try { var c = JSON.parse(localStorage.getItem(LS_VISITORS)); if (c && c.emp && c.con) visitors = c; } catch (e) {}
    storeListRecords().catch(function () {});   // อัปเดตเบื้องหลัง
  }
  /* กล่องรายชื่อใต้ช่องกรอก: คลิก/พิมพ์ = เปิด, ลูกศร+Enter = เลือก, Esc = ปิด */
  function attachSuggest(input, opts) {
    var box = document.createElement("div"), items = [], active = -1;
    box.className = "suggest hidden"; box.id = input.id + "-suggest"; box.setAttribute("role", "listbox");
    opts.host.classList.add("suggest-host"); opts.host.appendChild(box);
    input.setAttribute("role", "combobox"); input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-controls", box.id); input.setAttribute("aria-expanded", "false");
    input.setAttribute("autocomplete", "off");
    function close() { hide(box); items = []; active = -1; input.setAttribute("aria-expanded", "false"); input.removeAttribute("aria-activedescendant"); }
    function mark() {
      var els = box.querySelectorAll(".suggest-item");
      for (var i = 0; i < els.length; i++) { els[i].classList.toggle("active", i === active); els[i].setAttribute("aria-selected", i === active ? "true" : "false"); }
      if (active >= 0) { input.setAttribute("aria-activedescendant", els[active].id); els[active].scrollIntoView({ block: "nearest" }); }
      else input.removeAttribute("aria-activedescendant");
    }
    function open() {
      var q = norm(input.value);
      items = opts.find(q).slice(0, 8);
      if (!items.length) { close(); return; }
      box.innerHTML = '<div class="suggest-head">' + ic("clock") + 'เคยใช้บริการ</div>' + items.map(function (v, i) {
        return '<div class="suggest-item" role="option" id="' + box.id + "-" + i + '" data-i="' + i + '"><b>' + esc(v.label) + "</b><small>" + esc(v.sub) + "</small></div>";
      }).join("");
      active = q && opts.autoFirst && opts.autoFirst(q) ? 0 : -1;
      show(box); input.setAttribute("aria-expanded", "true"); mark();
    }
    function pick(i) { var v = items[i]; close(); if (v) opts.pick(v); }
    input.addEventListener("input", open);
    input.addEventListener("click", open);
    input.addEventListener("blur", close);
    input.addEventListener("keydown", function (e) {
      if (e.isComposing) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (!items.length) { open(); return; }
        active = e.key === "ArrowDown" ? (active + 1) % items.length : (active <= 0 ? items.length : active) - 1;
        mark();
      } else if (e.key === "Enter" && active >= 0) { e.preventDefault(); e.stopImmediatePropagation(); pick(active); }
      else if (e.key === "Enter") close();
      else if (e.key === "Escape" && items.length) { e.stopPropagation(); close(); }
    });
    box.addEventListener("mousedown", function (e) { e.preventDefault(); });   // ไม่ให้ช่องกรอกเสีย focus ก่อนคลิก
    box.addEventListener("click", function (e) { var el = e.target.closest(".suggest-item"); if (el) pick(+el.dataset.i); });
  }
  function findPastEmployees(q) {
    var out = [];
    visitors.emp.forEach(function (v) {
      var e = findEmpById(v.key); if (!e) return;   // ไม่อยู่ในทะเบียนพนักงานแล้ว
      var name = ((e.firstName || "") + " " + (e.lastName || "")).trim();
      if (q && norm(e.id + " " + name).indexOf(q) < 0) return;
      out.push({ id: e.id, label: name, sub: e.id + (e.department ? " · " + e.department : "") });
    });
    return out;
  }
  function findPastContractors() {
    var f = norm($("c-first").value), l = norm($("c-last").value);
    return visitors.con.filter(function (v) {
      return (!f || norm(v.name).indexOf(f) >= 0) && (!l || norm(v.last).indexOf(l) >= 0);
    }).map(function (v) {
      return { v: v, label: v.name, sub: [v.age ? v.age + " ปี" : "", v.company].filter(Boolean).join(" · ") };
    });
  }
  function pickContractor(s) {
    $("c-first").value = s.v.first; $("c-last").value = s.v.last; $("c-age").value = s.v.age; $("c-company").value = s.v.company;
    currentEmp = null; hide($("contractor-box"));
    toast("เติมข้อมูลให้แล้ว — ตรวจสอบอายุ/บริษัท แล้วกด “ยืนยัน”");
    $("c-confirm").focus();
  }
  function setupSuggest() {
    attachSuggest($("emp-search"), { host: $("emp-search").parentNode, find: findPastEmployees,
      autoFirst: function (q) { return /\D/.test(q); },          // พิมพ์เป็นชื่อ → Enter เลือกคนแรกได้เลย
      pick: function (s) { $("emp-search").value = s.id; selectEmployee(); } });
    ["c-first", "c-last"].forEach(function (id) {
      attachSuggest($(id), { host: $(id).parentNode, find: findPastContractors, pick: pickContractor });
    });
  }
  /* สต๊อก (ใช้ร่วม: พยาบาลเช็กก่อนจ่าย + หน้าดูสต๊อก) */
  var stockData = [];
  function loadStockShared() {
    if (!USE_API) return Promise.resolve([]);
    return apiGet("stock").then(function (r) { stockData = (r && r.stock) || []; return stockData; }).catch(function () { return stockData; });
  }
  function stockQtyOf(name) {
    for (var i = 0; i < stockData.length; i++) if (stockData[i].name === name) return stockData[i].qty;
    return null;  // ไม่มีในคลัง = ไม่ track = ไม่บล็อก
  }

  /* เกณฑ์ "ใกล้หมด" ของยาแต่ละตัว — แอดมินตั้งเองได้ ไม่ตั้ง = 5 */
  var MIN_DEFAULT = 5;
  function medByName(name) {
    for (var i = 0; i < DB.medicines.length; i++) if (DB.medicines[i].name === name) return DB.medicines[i];
    return null;
  }
  function medMin(name) { var m = medByName(name); return m && typeof m.min === "number" ? m.min : MIN_DEFAULT; }
  function isLow(s) { return s.qty <= medMin(s.name); }

  /* รวมแคตตาล็อก + สต๊อก (ใช้ทั้งหน้าแอดมินและหน้าดูของพยาบาล) */
  function buildStockMeds() {
    var noD = function (n) { return !/ไม่จ่าย|ไม่ได้จ่าย/.test(n); };
    var smap = {}; stockData.forEach(function (s) { if (noD(s.name)) smap[s.name] = s; });
    var meds = DB.medicines.filter(function (m) { return noD(m.name); }).map(function (m) {
      var s = smap[m.name]; return { name: m.name, unit: m.unit, qty: s ? s.qty : 0, lots: s ? (s.lots || []) : [] };
    });
    stockData.forEach(function (s) {
      if (noD(s.name) && !DB.medicines.some(function (m) { return m.name === s.name; })) meds.push({ name: s.name, unit: s.unit, qty: s.qty, lots: s.lots || [] });
    });
    return meds;
  }
  function lotsCellHtml(s) {
    return (s.lots && s.lots.length)
      ? s.lots.map(function (l) {
          var e = expiryInfo(l.expiry);
          var exp = e.has
            ? "<span class='exp-badge " + e.cls + "'>" + e.date + (e.days < 0 ? " · หมดอายุ" : e.days <= 60 ? " · อีก " + e.days + "ว" : "") + "</span>"
            : "<span class='exp-none'>ไม่มีวันหมดอายุ</span>";
          return "<div class='lot-row'><b>" + l.qty + "</b> " + esc(s.unit) + " " + exp + "</div>";
        }).join('')
      : "<span class='exp-none'>—</span>";
  }
  function renderNurseStock() {
    if (!USE_API) { $("nstock-body").innerHTML = "<tr><td colspan='4' class='empty'>ต้องเชื่อมฐานข้อมูล</td></tr>"; return; }
    $("nstock-body").innerHTML = "<tr><td colspan='4' class='empty'>กำลังโหลด…</td></tr>";
    loadStockShared().then(function () {
      var meds = buildStockMeds();
      $("nstock-body").innerHTML = meds.map(function (s) {
        return "<tr><td>" + esc(s.name) + "</td><td>" + esc(s.unit) + "</td>" +
          "<td><span class='stock-badge " + stockClass(s) + "'>" + s.qty + "</span></td>" +
          "<td class='lots-cell'>" + lotsCellHtml(s) + "</td></tr>";
      }).join('') || "<tr><td colspan='4' class='empty'>ไม่มีรายการยา</td></tr>";
    });
  }

  /* ---------- Alert popup (บล็อก) ---------- */
  function showAlert(title, msg) {
    $("alert-title").textContent = title || "แจ้งเตือน";
    $("alert-msg").textContent = msg || "";
    show($("alert-modal"));
  }
  function storeDeleteRecord(code, pin) {
    if (USE_API) return apiPost("deleteRecord", { code: code, pin: pin }).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || "ลบไม่สำเร็จ"); return res;
    });
    if (!currentNurse || String(currentNurse.pin) !== String(pin)) return Promise.reject(new Error("PIN ไม่ถูกต้อง"));
    saveRecords(loadRecords().filter(function (r) { return r.code !== code; }));
    return Promise.resolve({ ok: true });
  }
  function storeUpdateRecord(code, data) {
    var by = currentNurse ? currentNurse.name : "admin";
    if (USE_API) return apiPost("updateRecord", { code: code, symptom: data.symptom, note: data.note, meds: data.meds, pin: data.pin, by: by }).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || "แก้ไขไม่สำเร็จ"); return res;
    });
    if (!currentNurse || String(currentNurse.pin) !== String(data.pin)) return Promise.reject(new Error("PIN ไม่ถูกต้อง"));
    saveRecords(loadRecords().map(function (r) {
      if (r.code === code) {
        r.symptom = data.symptom; r.note = data.note; r.status = "✎ แก้ไข";
        if (data.meds) { r.meds = data.meds; r.medsText = data.meds.map(function (m) { return m.name + " x" + (m.qty || "-") + " " + (m.unit || ""); }).join(" | "); }
      }
      return r;
    }));
    return Promise.resolve({ ok: true });
  }
  function storeChangePin(currentPin, newPin) {
    if (USE_API) return apiPost("changePin", { badge: currentNurse.badge, currentPin: currentPin, newPin: newPin }).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || "เปลี่ยน PIN ไม่สำเร็จ"); return res;
    });
    if (String(currentNurse.pin) !== String(currentPin)) return Promise.reject(new Error("PIN ปัจจุบันไม่ถูกต้อง"));
    return Promise.resolve({ ok: true });   // ออฟไลน์: อัปเดตเฉพาะ session
  }
  function openSettings() {
    if (!currentNurse) return;
    $("pinchg-who").textContent = currentNurse.name + " • Badge " + currentNurse.badge;
    $("pinchg-cur").value = ""; $("pinchg-new").value = ""; $("pinchg-new2").value = ""; $("pinchg-err").textContent = "";
    show($("pinchg-modal")); setTimeout(function () { $("pinchg-cur").focus(); }, 50);
  }
  function savePinChange() {
    var cur = $("pinchg-cur").value.trim(), n1 = $("pinchg-new").value.trim(), n2 = $("pinchg-new2").value.trim();
    if (!cur) { $("pinchg-err").textContent = "กรุณากรอก PIN ปัจจุบัน"; return; }
    if (!/^\d{4,}$/.test(n1)) { $("pinchg-err").textContent = "PIN ใหม่ต้องเป็นตัวเลขอย่างน้อย 4 หลัก"; return; }
    if (n1 !== n2) { $("pinchg-err").textContent = "ยืนยัน PIN ใหม่ไม่ตรงกัน"; return; }
    if (n1 === cur) { $("pinchg-err").textContent = "PIN ใหม่ต้องต่างจากเดิม"; return; }
    var btn = $("pinchg-ok"); btn.disabled = true; $("pinchg-err").textContent = "กำลังบันทึก…";
    storeChangePin(cur, n1).then(function () {
      if (!USE_API) currentNurse.pin = n1;
      btn.disabled = false; hide($("pinchg-modal")); toast("เปลี่ยน PIN เรียบร้อยแล้ว");
    }).catch(function (e) { btn.disabled = false; $("pinchg-err").textContent = e.message || "เปลี่ยน PIN ไม่สำเร็จ"; });
  }

  function storeClearRecords(pin) {
    if (USE_API) return apiPost("clearRecords", { pin: pin }).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || "ล้างไม่สำเร็จ"); return res;
    });
    if (!currentNurse || String(currentNurse.pin) !== String(pin)) return Promise.reject(new Error("PIN ไม่ถูกต้อง"));
    var n = loadRecords().length; saveRecords([]);
    return Promise.resolve({ ok: true, cleared: n });
  }

  /* ---------- LOGIN ---------- */
  function norm(s) { return ("" + (s || "")).trim().toLowerCase().replace(/\s+/g, " "); }
  /* เข้าระบบด้วย Badge + Pin — เฉพาะโหมดออฟไลน์ (ไม่ได้ตั้ง API_URL) ปกติเซิร์ฟเวอร์เป็นคนตรวจ */
  function findNurse(badge, pin) {
    var b = norm(badge), p = norm(pin);
    for (var i = 0; i < DB.nurses.length; i++) {
      var u = DB.nurses[i];
      if (norm(u.badge) === b && norm(u.pin) === p) return u;
    }
    return null;
  }
  function doLogin(e) {
    e.preventDefault();
    var badge = $("login-name").value, pin = $("login-badge").value;
    if (!badge.trim() || !pin.trim()) { $("login-error").textContent = "กรุณากรอก Badge ID และ Pin"; return; }
    if (!USE_API) {
      var nurse = findNurse(badge, pin);
      if (!nurse) { $("login-error").textContent = "Badge ID หรือ Pin ไม่ถูกต้อง"; return; }
      $("login-error").textContent = ""; startSession(nurse); return;
    }
    var btn = $("login-form").querySelector("button[type=submit]");
    if (btn.disabled) return;
    btn.disabled = true; $("login-error").textContent = "กำลังตรวจสอบ…";
    apiPost("login", { badge: badge.trim(), pin: pin.trim() }).then(function (res) {
      btn.disabled = false;
      if (!res || !res.ok || !res.s) { $("login-error").textContent = (res && res.error) || "เข้าสู่ระบบไม่สำเร็จ"; return; }
      $("login-error").textContent = ""; $("login-badge").value = "";
      startSession({ name: res.user.name, badge: res.user.badge, role: res.user.role, code: res.user.code, s: res.s });
      loadData();
    }, function () { btn.disabled = false; $("login-error").textContent = "ต่อเน็ตไม่ได้ กรุณาลองใหม่"; });
  }
  /* อัปเดตบัตร/ข้อมูลตัวเองหลังแก้บัญชี */
  function keepSession(res) {
    var u = res.user || currentNurse;
    currentNurse = { name: u.name, badge: u.badge, role: u.role, code: u.code, s: res.s };
    localStorage.setItem(LS_SESSION, JSON.stringify(currentNurse));
    $("who-name").textContent = currentNurse.name; $("nurse-locked").value = currentNurse.name;
  }
  function startSession(nurse) {
    currentNurse = nurse;
    localStorage.setItem(LS_SESSION, JSON.stringify(nurse));
    $("who-name").textContent = nurse.name;
    $("nurse-locked").value = nurse.name;
    hide($("view-login")); show($("view-app"));
    resetForm();
    setupRole(isAdminRole(nurse.role));
    loadStockShared();
    if (!isAdminRole(nurse.role)) { loadVisitors(); loadAllergies(); }
    resetIdle();
  }
  /* แสดง/ซ่อนแท็บตามบทบาท: admin = แดชบอร์ด/ประวัติ/วิเคราะห์/สต๊อก (ไม่มีหน้าบันทึก) */
  function setupRole(admin) {
    var tabs = document.querySelectorAll(".tab[data-role]");
    for (var i = 0; i < tabs.length; i++) {
      var forAdmin = tabs[i].dataset.role === "admin";
      tabs[i].classList.toggle("hidden", forAdmin !== admin);
    }
    var small = document.querySelector(".topbar-right .who small");
    if (small) small.innerHTML = admin ? "ผู้ดูแลระบบ • Admin" : ("พยาบาลผู้ให้บริการ • รหัส " + esc(currentNurse.code));
    document.body.classList.toggle("is-admin", admin);
    adminData.loaded = false;
    /* กู้แท็บล่าสุด (ถ้ามีและตรงบทบาท) — รีเฟรชแล้วอยู่หน้าเดิม */
    var saved = "";
    try { saved = localStorage.getItem(LS_TAB) || ""; } catch (e) {}
    var ok = saved && $("tab-" + saved);
    if (ok) {
      var btn = document.querySelector('.tab[data-tab="' + saved + '"], .menu-item[data-tab="' + saved + '"]');
      if (btn && btn.dataset.role) { ok = (btn.dataset.role === "admin") === admin; }   // แท็บผูกบทบาทต้องตรงกัน
    }
    switchTab(ok ? saved : (admin ? "dashboard" : "record"));
  }
  function logout() {
    localStorage.removeItem(LS_SESSION); currentNurse = null;
    try { localStorage.removeItem(LS_ADMIN); localStorage.removeItem(LS_VISITORS); localStorage.removeItem(LS_BOOT); } catch (e) {}
    visitors = { emp: [], con: [] }; allergies = {}; allergyReady = false;   // ประวัติการรักษา ไม่ทิ้งค้างในเครื่องที่ใช้ร่วมกัน
    adminData = { records: [], stock: [], movements: [], loaded: false }; empHistCache = {};
    if (USE_API) { DB.employees = []; DB.nurses = []; deptsFilled = false; }
    var open = document.querySelectorAll(".modal-overlay:not(.hidden):not(#code-modal)");
    for (var i = 0; i < open.length; i++) hide(open[i]);
    $("login-form").reset(); $("login-error").textContent = "";
    hide($("view-app")); show($("view-login"));
  }

  /* ---------- โหมด พนักงาน / ผู้รับเหมา ---------- */
  function setEmpMode(mode) {
    empMode = mode;
    var isC = mode === "contractor";
    var btns = document.querySelectorAll(".emode-btn");
    for (var i = 0; i < btns.length; i++) btns[i].classList.toggle("active", btns[i].dataset.mode === mode);
    $("emp-card-title").textContent = isC ? "ข้อมูลผู้รับเหมา" : "ข้อมูลพนักงาน";
    $("emp-desc").textContent = isC
      ? "พิมพ์ชื่อ — ถ้าเคยมาแล้วเลือกจากรายการได้เลย ถ้ายังไม่เคยมาให้กรอกเอง"
      : "กรอกรหัสพนักงาน หรือพิมพ์ชื่อคนที่เคยมาแล้วเลือกจากรายการ ระบบจะดึงข้อมูลขึ้นมาอัตโนมัติ (หรือกด “ค้นหา” เพื่อหาตามชื่อ/หน่วยงาน)";
    $("emp-lookup").classList.toggle("hidden", isC);
    $("contractor-fields").classList.toggle("hidden", !isC);
    $("emp-search-more").classList.toggle("hidden", isC);
    currentEmp = null; hide($("emp-box")); hide($("history-card")); hide($("contractor-box")); $("emp-error").textContent = "";
    showAllergy();
  }
  function confirmContractor() {
    var cf = { first: $("c-first").value.trim(), last: $("c-last").value.trim(), age: $("c-age").value.trim(), company: $("c-company").value.trim() };
    if (!cf.first || !cf.last) { toast("กรุณากรอกชื่อ-นามสกุล"); $("c-first").focus(); return; }
    if (!cf.age) { toast("กรุณากรอกอายุ"); $("c-age").focus(); return; }
    if (!cf.company) { toast("กรุณากรอกบริษัทผู้รับเหมา"); $("c-company").focus(); return; }
    currentEmp = { id: "รับเหมา", firstName: cf.first, lastName: cf.last, age: cf.age, gender: "-", prefix: "", engName: "",
      position: "ผู้รับเหมา", sector: "-", division: "-", department: cf.company, group: "ผู้รับเหมา" };
    $("cb-name").textContent = cf.first + " " + cf.last;
    $("cb-age").textContent = cf.age + " ปี";
    $("cb-company").textContent = cf.company;
    show($("contractor-box"));
    loadEmpHistory(currentEmp);
    showAllergy(); loadAllergies();
    toast("ยืนยันข้อมูลผู้รับเหมาแล้ว");
  }
  function clearContractor() {
    $("c-first").value = ""; $("c-last").value = ""; $("c-age").value = ""; $("c-company").value = "";
    currentEmp = null; hide($("contractor-box")); hide($("history-card")); showAllergy(); $("c-first").focus();
  }

  /* ---------- ค้นหาพนักงาน (ด้วยรหัส) ---------- */
  function findEmpById(id) {
    for (var i = 0; i < DB.employees.length; i++) if (DB.employees[i].id === id) return DB.employees[i];
    return null;
  }
  function renderEmployee(emp) {
    currentEmp = emp;
    $("e-id").textContent = emp.id;
    $("e-prefix").textContent = emp.prefix || "-";
    $("e-name").textContent = (emp.firstName || "") + " " + (emp.lastName || "");
    $("e-eng").textContent = emp.engName || "-";
    $("e-gender").innerHTML = '<span class="badge-gender ' + (emp.gender === "ชาย" ? "g-male" : emp.gender === "หญิง" ? "g-female" : "") + '">' + esc(emp.gender || "-") + "</span>";
    $("e-age").textContent = emp.age ? emp.age + " ปี" : "-";
    $("e-dept").textContent = emp.department || "-";
    show($("emp-box"));
    loadEmpHistory(emp);
    showAllergy(); loadAllergies();
  }

  /* ---------- ประวัติรายบุคคล ---------- */
  var empHistCache = {};   // empId -> ประวัติ (ค้นคนเดิมซ้ำ เห็นทันที) — ล้างเมื่อบันทึก/ออกจากระบบ
  /* key ประจำตัว: พนักงาน = รหัส, ผู้รับเหมา = ชื่อ + บริษัท (ไม่มีรหัส) */
  function personKey(emp) {
    if (emp.id !== CONTRACTOR_ID) return "" + emp.id;
    return "C:" + norm((emp.firstName || "") + " " + (emp.lastName || "")) + "|" + norm(emp.department);
  }
  function loadEmpHistory(emp, again) {
    var key = personKey(emp), same = function () { return currentEmp && personKey(currentEmp) === key; };
    show($("history-card"));
    var box = $("emp-history");
    $("history-sub").textContent = "ประวัติการเข้าห้องพยาบาลของคนนี้";
    if (empHistCache[key]) renderEmpHistory(empHistCache[key]);   // แสดงของเดิมก่อน
    else box.innerHTML = '<div class="empty">กำลังโหลด…</div>';
    var p = USE_API
      ? apiGet("history", { empId: emp.id, name: (emp.firstName || "") + " " + (emp.lastName || ""), company: emp.id === CONTRACTOR_ID ? emp.department : "" }).then(function (res) {
          if (res && res.stale && !again) setTimeout(function () {
            if (same()) loadEmpHistory(emp, true);
          }, RECHECK_MS);
          return (res && res.records) || [];
        })
      : Promise.resolve(loadRecords().filter(function (r) {
          return r.empId === emp.id && (emp.id !== CONTRACTOR_ID || personKey({ id: r.empId, firstName: r.empName, department: r.department }) === key);
        }));
    p.then(function (list) {
      empHistCache[key] = list;
      if (same()) renderEmpHistory(list);   // กันแสดงผิดคนถ้าเปลี่ยนคนระหว่างรอ
    }).catch(function () {
      if (!empHistCache[key] && same()) box.innerHTML = '<div class="empty">โหลดประวัติไม่สำเร็จ</div>';
    });
  }
  /* ---------- แพ้ยา ----------
     มีแถวแต่ไม่มียา/รายละเอียด = ถามแล้วไม่แพ้, ไม่มีแถว = ยังไม่เคยถาม */
  var allergies = {}, allergyReady = false;    // key -> { meds, note }
  function loadAllergies() {
    if (!USE_API) return Promise.resolve();
    return apiGet("allergies").then(function (res) {
      if (!res || !res.ok) throw new Error("allergies");
      allergyReady = true; allergies = {}; res.allergies.forEach(function (a) { allergies[a.key] = a; });
      showAllergy(); showEditAllergy();
    }).catch(function () { /* โหลดไม่ได้ = คงของเดิม (ถ้าไม่เคยได้เลย แถบจะเตือนให้ถามเอง) */ });
  }
  function currentAllergy() { return currentEmp ? allergies[personKey(currentEmp)] || null : null; }
  function hasAllergy(a) { return !!a && (a.meds.length > 0 || !!a.note); }
  function allergyText(a) { return [a.meds.join(", "), a.note].filter(Boolean).join(" · "); }
  function showAllergy() {
    var box = $("allergy-box"), a = currentAllergy();
    if (!currentEmp || !USE_API) { hide(box); refreshMedHints(); return; }
    box.className = "allergy-box " + (hasAllergy(a) ? "has" : a ? "none" : "unknown");
    $("allergy-text").innerHTML = hasAllergy(a) ? "<b>แพ้ยา:</b> " + esc(allergyText(a)) : a ? "ไม่แพ้ยา (สอบถามแล้ว)"
      : allergyReady ? "ยังไม่มีข้อมูลแพ้ยา — ควรสอบถาม" : "กำลังโหลดข้อมูลแพ้ยา… สอบถามคนไข้ก่อนจ่าย";
    $("allergy-edit").disabled = !allergyReady;
    $("allergy-edit").textContent = a ? "แก้ไข" : "บันทึก";
    refreshMedHints();
  }
  function refreshMedHints() {
    var l = $("med-list").querySelectorAll(".med-line");
    for (var i = 0; i < l.length; i++) updateMedLine(l[i]);
  }
  function openAllergy() {
    if (!currentEmp) return;
    var a = currentAllergy() || { meds: [], note: "" };
    $("al-who").textContent = ((currentEmp.firstName || "") + " " + (currentEmp.lastName || "")).trim();
    var names = DB.medicines.map(function (m) { return m.name; });
    a.meds.forEach(function (n) { if (names.indexOf(n) < 0) names.push(n); });   // ยาที่ถูกลบจากรายการแล้ว
    $("al-meds").innerHTML = pickList(names, a.meds);
    $("al-note").value = a.note || ""; $("al-err").textContent = "";
    show($("allergy-modal"));
  }
  function saveAllergy(none) {
    if (!currentEmp) return;
    var key = personKey(currentEmp), name = $("al-who").textContent;
    var meds = none ? [] : pickedOf($("al-meds")), note = none ? "" : $("al-note").value.trim();
    if (!none && !meds.length && !note) { $("al-err").textContent = "เลือกยาที่แพ้ หรือกด “ไม่แพ้ยา”"; return; }
    if (none && hasAllergy(allergies[key]) && !window.confirm("เดิมบันทึกว่าแพ้: " + allergyText(allergies[key]) + "\nเปลี่ยนเป็นไม่แพ้ยา?")) return;
    var btns = [$("al-save"), $("al-none")]; btns.forEach(function (b) { b.disabled = true; });
    $("al-err").textContent = "กำลังบันทึก…";
    apiPost("setAllergy", { key: key, name: name, meds: meds, note: note }).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || "บันทึกไม่สำเร็จ");
      allergies[key] = { key: key, meds: meds, note: note };
      hide($("allergy-modal")); showAllergy(); toast("บันทึกข้อมูลแพ้ยาแล้ว");
    }).catch(function (e) { $("al-err").textContent = e.message; })
      .then(function () { btns.forEach(function (b) { b.disabled = false; }); });
  }
  /* รายการติ๊กเลือกหลายอัน (ใช้ร่วม: ยาที่แพ้ / อาการที่ใช้ได้) */
  function pickList(names, picked) {
    return names.map(function (n) {
      return '<label class="pick"><input type="checkbox" value="' + esc(n) + '"' + (picked.indexOf(n) >= 0 ? " checked" : "") + "><span>" + esc(n) + "</span></label>";
    }).join("");
  }
  function pickedOf(box) { return Array.prototype.map.call(box.querySelectorAll("input:checked"), function (x) { return x.value; }); }

  function renderEmpHistory(list) {
    var box = $("emp-history");
    $("history-sub").textContent = "เข้าใช้บริการทั้งหมด " + list.length + " ครั้ง";
    if (!list.length) { box.innerHTML = '<div class="empty">— ยังไม่มีประวัติการใช้บริการ —</div>'; return; }
    box.innerHTML = list.slice().reverse().map(function (r) {
      return '<div class="hist-item">' +
        '<div class="hist-top"><span class="hist-date">' + esc(fmtDate(r.datetime)) + '</span></div>' +
        '<div class="hist-sym">' + esc(r.symptom) + '</div>' +
        '<div class="hist-med">' + ic("pill") + esc(medsToText(r)) + '</div>' +
        '</div>';
    }).join("");
  }
  function selectEmployee() {
    var q = $("emp-search").value.trim(), err = $("emp-error");
    if (!q) { err.textContent = "กรุณากรอกรหัสพนักงาน"; return; }
    if (!DB.employees.length) { err.textContent = "กำลังโหลดรายชื่อพนักงาน รอสักครู่แล้วลองใหม่"; return; }
    var emp = findEmpById(q);
    if (!emp) {
      err.textContent = "❌ ไม่พบพนักงานรหัส “" + q + "” กรุณาตรวจสอบรหัสให้ถูกต้อง";
      hide($("emp-box")); currentEmp = null; showAllergy();
      toast("ไม่พบพนักงานรหัส " + q);
      $("emp-search").focus(); $("emp-search").select();
      hide($("history-card"));
      return;
    }
    err.textContent = ""; renderEmployee(emp);
  }
  /* เลือกพนักงานจากผลค้นหา -> ดึงเข้าหน้าบันทึก */
  function pickEmployee(id) {
    var emp = findEmpById(id); if (!emp) return;
    $("emp-search").value = emp.id; $("emp-error").textContent = "";
    renderEmployee(emp);
    switchTab("record");
    window.scrollTo({ top: 0, behavior: "smooth" });
    toast("เลือกพนักงาน " + emp.id + " แล้ว");
  }

  /* ---------- ค้นหารายชื่อ / หน่วยงาน ---------- */
  function resultRow(emp, cols) {
    var tds = cols.map(function (c) { return "<td>" + esc(c) + "</td>"; }).join("");
    return "<tr>" + tds + '<td class="pick-cell"><button type="button" class="btn-pick" data-id="' + esc(emp.id) + '">เลือก</button></td></tr>';
  }
  function searchByName() {
    var q = norm($("search-name-input").value), body = $("search-name-results"), empty = $("search-name-empty");
    body.innerHTML = "";
    if (!q) { empty.textContent = "พิมพ์ชื่อเพื่อค้นหา…"; show(empty); return; }
    var matches = DB.employees.filter(function (e) {
      return norm((e.firstName || "") + " " + (e.lastName || "")).indexOf(q) >= 0;
    });
    if (!matches.length) { empty.textContent = "ไม่พบชื่อที่ตรงกับ “" + $("search-name-input").value.trim() + "”"; show(empty); return; }
    hide(empty);
    var lim = matches.slice(0, 200);
    body.innerHTML = lim.map(function (e) {
      return resultRow(e, [e.id, (e.firstName || "") + " " + (e.lastName || ""), e.department || "-", e.position || "-"]);
    }).join("");
    if (matches.length > 200) { show(empty); empty.textContent = "แสดง 200 จาก " + matches.length + " รายการ — พิมพ์ให้เฉพาะเจาะจงขึ้น"; }
  }
  var deptsFilled = false;
  function populateDepts() {
    if (deptsFilled) return;
    var set = {}; DB.employees.forEach(function (e) { if (e.department) set[e.department] = true; });
    var depts = Object.keys(set).sort();
    var sel = $("search-dept-select");
    depts.forEach(function (d) { var o = document.createElement("option"); o.value = d; o.textContent = d; sel.appendChild(o); });
    deptsFilled = true;
  }
  function searchByDept() {
    var d = $("search-dept-select").value, body = $("search-dept-results"), empty = $("search-dept-empty");
    body.innerHTML = "";
    if (!d) { empty.textContent = "เลือกแผนกเพื่อแสดงรายชื่อ…"; show(empty); return; }
    var matches = DB.employees.filter(function (e) { return e.department === d; });
    if (!matches.length) { empty.textContent = "ไม่มีพนักงานในแผนกนี้"; show(empty); return; }
    hide(empty);
    body.innerHTML = matches.map(function (e) {
      return resultRow(e, [e.id, (e.firstName || "") + " " + (e.lastName || ""), e.position || "-", e.division || "-"]);
    }).join("");
  }

  /* ---------- อาการ dropdown ---------- */
  function isOther(v) { return /อื่น/.test(v || ""); }
  function isAccidentSymptom(s) { return /อุบัติเหตุ|ทำแผล/.test(s || ""); }
  var symptomMode = "illness";
  /* สร้าง options อาการ — กรองตามโหมด (illness/accident); ไม่ระบุ mode = ทุกอย่าง; "อื่น ๆ" ล่างสุด */
  function buildSymptomOptions(sel, mode) {
    if (!sel) return;
    var keep = sel.value;
    sel.innerHTML = '<option value="">— เลือก —</option>';
    var otherLabel = null;
    DB.symptoms.forEach(function (s) {
      if (isOther(s)) { if (!otherLabel) otherLabel = s; return; }
      if (mode === "illness" && isAccidentSymptom(s)) return;
      if (mode === "accident" && !isAccidentSymptom(s)) return;
      var o = document.createElement("option"); o.value = s; o.textContent = s; sel.appendChild(o);
    });
    var ol = otherLabel || "อื่น ๆ";
    var oo = document.createElement("option"); oo.value = ol; oo.textContent = ol; sel.appendChild(oo);
    if (keep) sel.value = keep;
  }
  function populateSymptoms() { buildSymptomOptions($("symptom"), symptomMode); }
  function setSymptomMode(mode) {
    symptomMode = mode;
    var btns = document.querySelectorAll(".smode-btn");
    for (var i = 0; i < btns.length; i++) btns[i].classList.toggle("active", btns[i].dataset.smode === mode);
    $("symptom-label").textContent = mode === "accident" ? "ประเภทอุบัติเหตุ" : "อาการป่วย";
    buildSymptomOptions($("symptom"), mode);
    $("symptom").value = ""; hide($("symptom-other")); $("symptom-other").value = "";
    refreshMedHints();
  }
  function onSymptomChange() {
    var sel = $("symptom");
    if (isOther(sel.value)) show($("symptom-other"));
    else { hide($("symptom-other")); $("symptom-other").value = ""; }
    refreshMedHints();
  }
  function baseSymptom() { return $("symptom").value; }
  function resolvedSymptom() {
    var s = $("symptom").value;
    if (isOther(s)) {
      var o = $("symptom-other").value.trim();
      if (symptomMode === "accident") return o ? "อุบัติเหตุ: " + o : "อุบัติเหตุ (อื่น ๆ)";
      return o ? s + ": " + o : s;
    }
    return s;
  }

  /* ---------- รายการยา ---------- */
  function medOptionsHTML() {
    var h = '<option value="">— เลือกยา —</option><option value="none">🚫 ไม่จ่ายยา</option>';
    DB.medicines.forEach(function (m, i) { h += '<option value="' + i + '">' + esc(m.name) + " (" + esc(m.unit) + ")</option>"; });
    return h;
  }
  function addMedLine(idx, qty) {
    var wrap = document.createElement("div");
    wrap.className = "med-line";
    wrap.innerHTML =
      '<div class="m-name"><select class="inp med-name">' + medOptionsHTML() + '</select></div>' +
      '<div class="m-qty"><input class="inp med-qty" type="number" min="1" placeholder="จำนวน"><span class="unit-chip med-unit">หน่วย</span></div>' +
      '<button type="button" class="m-del" title="ลบ" aria-label="ลบรายการยา">✕</button>' +
      '<div class="med-hint"></div>';
    var sel = wrap.querySelector(".med-name");
    if (idx != null) sel.value = idx;
    wrap.querySelector(".med-qty").value = qty || "";
    sel.addEventListener("change", function () { updateMedLine(wrap); });
    wrap.querySelector(".m-del").addEventListener("click", function () {
      wrap.remove();
      if ($("med-list").children.length === 0) addMedLine();
      updateAddBtn();
    });
    $("med-list").appendChild(wrap);
    updateMedLine(wrap);
  }
  function updateMedLine(wrap) {
    var sel = wrap.querySelector(".med-name"),
        unitEl = wrap.querySelector(".med-unit"),
        qtyEl = wrap.querySelector(".med-qty"),
        hint = wrap.querySelector(".med-hint"),
        idx = sel.value;
    if (idx === "") {
      unitEl.textContent = "หน่วย"; qtyEl.disabled = false; qtyEl.placeholder = "จำนวน";
      hint.textContent = ""; hint.className = "med-hint"; updateAddBtn(); return;
    }
    if (idx === "none") {   // ไม่จ่ายยา → ล็อกหน่วย/จำนวนทันที
      unitEl.textContent = "-"; qtyEl.value = ""; qtyEl.disabled = true; qtyEl.placeholder = "—";
      hint.className = "med-hint ok"; hint.textContent = "ไม่จ่ายยา (ไม่ต้องกรอกจำนวน)"; updateAddBtn(); return;
    }
    var med = DB.medicines[+idx];
    unitEl.textContent = med.unit; qtyEl.disabled = false; qtyEl.placeholder = "จำนวน";
    var al = currentAllergy();
    if (al && al.meds.indexOf(med.name) >= 0) {
      hint.className = "med-hint danger";
      hint.innerHTML = ic("warn") + "คนนี้แพ้ยานี้ — ห้ามจ่าย";
      updateAddBtn(); return;
    }
    var avail = stockQtyOf(med.name);
    if (avail !== null && avail <= 0) {   // หมดสต๊อก
      hint.className = "med-hint warn";
      hint.innerHTML = "⛔ ยานี้หมดสต๊อก — จ่ายไม่ได้";
      updateAddBtn(); return;
    }
    var bs = baseSymptom();
    if (bs && !isOther(bs) && (med.symptoms || []).indexOf(bs) < 0 && (med.symptoms || []).length) {
      hint.className = "med-hint warn";
      hint.innerHTML = "⚠ ยานี้อาจไม่ตรงกับอาการ “" + esc(bs) + "” — ใช้สำหรับ: " + esc(med.treats);
    } else {
      hint.className = "med-hint ok";
      hint.innerHTML = (avail !== null ? "คงเหลือ " + avail + " " + esc(med.unit) + " · " : "") + (med.treats ? "ใช้สำหรับ: " + esc(med.treats) : "");
    }
    updateAddBtn();
  }
  function refreshMedHints() {
    var lines = $("med-list").querySelectorAll(".med-line");
    for (var i = 0; i < lines.length; i++) updateMedLine(lines[i]);
  }
  /* ถ้ามีแถวใดเลือก "ไม่จ่ายยา" → ล็อกปุ่มเพิ่มรายการยา */
  function updateAddBtn() {
    var sels = $("med-list").querySelectorAll(".med-name"), hasNone = false;
    for (var i = 0; i < sels.length; i++) if (sels[i].value === "none") { hasNone = true; break; }
    var btn = $("btn-add-med");
    btn.disabled = hasNone;
    btn.classList.toggle("disabled", hasNone);
    btn.title = hasNone ? "ยกเลิก “ไม่จ่ายยา” ก่อนจึงจะเพิ่มรายการได้" : "";
  }
  function collectMeds() {
    var lines = $("med-list").querySelectorAll(".med-line"), meds = [];
    for (var i = 0; i < lines.length; i++) {
      var idx = lines[i].querySelector(".med-name").value; if (idx === "") continue;
      if (idx === "none") { meds.push({ name: "ไม่จ่ายยา", unit: "-", qty: "-", none: true, symptoms: [] }); continue; }
      var med = DB.medicines[+idx], qty = lines[i].querySelector(".med-qty").value.trim();
      meds.push({ name: med.name, unit: med.unit, qty: qty, treats: med.treats, symptoms: med.symptoms || [], none: false });
    }
    return meds;
  }

  /* ---------- โค้ด 6 หลักสุ่ม (ออฟไลน์) ---------- */
  function genCode() {
    var recs = loadRecords(), used = {};
    for (var i = 0; i < recs.length; i++) used[recs[i].code] = true;
    var code;
    do { code = "" + Math.floor(100000 + Math.random() * 900000); } while (used[code]);
    return { code: code };
  }

  /* ---------- Submit ---------- */
  function submitRecord(e) {
    e.preventDefault();
    if (submitting) return;
    if (!currentEmp) {
      if (empMode === "contractor") toast("กรุณากรอกและกด “ยืนยัน” ข้อมูลผู้รับเหมาก่อน");
      else { toast("กรุณาเลือกพนักงานก่อน"); $("emp-search").focus(); }
      return;
    }
    var emp = currentEmp;
    var bs = baseSymptom();
    if (!bs) { toast(symptomMode === "accident" ? "กรุณาเลือกประเภทอุบัติเหตุ" : "กรุณาเลือกอาการป่วย"); $("symptom").focus(); return; }
    if (isOther(bs) && !$("symptom-other").value.trim()) { toast("กรุณาระบุอาการ (ช่องโปรดระบุ)"); $("symptom-other").focus(); return; }

    var meds = collectMeds();
    if (meds.length === 0) { toast("กรุณาเลือกยาที่เบิก หรือเลือก “ไม่จ่ายยา”"); return; }
    var noQty = meds.filter(function (m) { return !m.none && !m.qty; });
    if (noQty.length) { toast("กรุณากรอกจำนวนยาให้ครบทุกรายการ"); return; }

    // แพ้ยา → บล็อกเด็ดขาด
    var al = currentAllergy(), clash = al ? meds.filter(function (m) { return !m.none && al.meds.indexOf(m.name) >= 0; }) : [];
    if (clash.length) {
      showAlert("หยุด! คนนี้แพ้ยาที่เลือก", "• " + clash.map(function (m) { return m.name; }).join("\n• ") + (al.note ? "\n\nรายละเอียด: " + al.note : "") +
        "\n\nกรุณาเลือกยาตัวอื่น หรือถ้าข้อมูลแพ้ยาไม่ถูกต้อง ให้กด “แก้ไข” ที่แถบแพ้ยาก่อน");
      return;
    }

    // ยาหมด/ไม่พอ → บล็อก + popup
    if (USE_API) {
      var problems = [];
      meds.forEach(function (m) {
        if (m.none) return;
        var avail = stockQtyOf(m.name); if (avail === null) return;   // ไม่ track = ข้าม
        var q = parseInt(m.qty, 10) || 0;
        if (avail <= 0) problems.push("• " + m.name + " — หมดสต๊อก");
        else if (q > avail) problems.push("• " + m.name + " — เหลือ " + avail + " " + m.unit + " (ขอเบิก " + q + ")");
      });
      if (problems.length) {
        showAlert("จ่ายยาไม่ได้ — สต๊อกไม่พอ", "ยาต่อไปนี้จ่ายไม่ได้:\n\n" + problems.join("\n") + "\n\nกรุณาแจ้งผู้ดูแลให้เติมสต๊อก");
        return;
      }
    }

    var rec = {
      datetime: new Date().toISOString(),
      nurseCode: currentNurse.code, nurseName: currentNurse.name,
      empId: emp.id,
      empName: (emp.firstName || "") + " " + (emp.lastName || ""),
      prefix: emp.prefix, engName: emp.engName,
      age: emp.age, gender: emp.gender,
      position: emp.position, sector: emp.sector,
      division: emp.division, department: emp.department, group: emp.group,
      symptom: resolvedSymptom(),
      meds: meds.map(function (m) { return { name: m.name, unit: m.unit, qty: m.qty }; }),
      note: (function () { var n = $("note").value.trim(); return $("referral").checked ? ("🏥 ส่งต่อโรงพยาบาล" + (n ? " · " + n : "")) : n; })()
    };

    var bad = (bs && !isOther(bs))
      ? meds.filter(function (m) { return (m.symptoms || []).length && m.symptoms.indexOf(bs) < 0; })
      : [];
    if (bad.length) {
      showWarnModal(bs, bad, function (ok) { if (ok) doSave(rec); });
      return;
    }
    doSave(rec);
  }

  function doSave(rec) {
    if (submitting) return;
    submitting = true;
    var btn = document.querySelector(".btn-submit"); if (btn) { btn.disabled = true; btn.style.opacity = ".6"; }
    storeAddRecord(rec).then(function (res) {
      if (!rec.datetime) rec.datetime = new Date().toISOString();
      lastSlip = { rec: rec, code: res.code };
      rememberVisitor(rec);                                     // รอบหน้าพิมพ์แล้วขึ้นชื่อให้เลือก
      empHistCache = {};            // ประวัติคนนี้เปลี่ยนแล้ว
      adminData.loaded = false;                                 // แอดมินเปิดครั้งหน้าดึงใหม่
      showCodeModal(res); refreshLog(); loadStockShared();
    }).catch(function (err) {
      toast("บันทึกไม่สำเร็จ: " + err.message);
    }).then(function () {
      submitting = false; if (btn) { btn.disabled = false; btn.style.opacity = ""; }
    });
  }

  /* popup เตือน: ยาไม่ตรงกับอาการ */
  var warnCb = null;
  function showWarnModal(symptom, bad, cb) {
    warnCb = cb;
    $("warn-text").innerHTML = 'ยาที่เบิกอาจไม่ตรงกับอาการ “<b>' + esc(symptom) + '</b>” ต้องการบันทึกต่อหรือไม่?';
    $("warn-list").innerHTML = bad.map(function (m) {
      return '<div class="warn-item"><b>' + esc(m.name) + '</b><span>ใช้สำหรับ: ' + esc(m.treats || "-") + '</span></div>';
    }).join("");
    show($("warn-modal"));
  }
  function closeWarn(ok) {
    hide($("warn-modal"));
    var cb = warnCb; warnCb = null;
    if (cb) cb(ok);
  }

  function showCodeModal(g) {
    var out = $("code-out");
    out.textContent = g.code;
    out.dataset.code = g.code;
    var p = $("code-modal").querySelector("p");
    if (p) p.textContent = g.offline ? "⚠ บันทึกออฟไลน์ — จะซิงค์เข้าระบบเมื่อออนไลน์ (นำโค้ดไปลง Log Book ได้เลย)" : "กรุณานำโค้ดนี้ไปบันทึกใน Log Book";
    show($("code-modal"));
  }
  function closeModal() { hide($("code-modal")); resetForm(); $("emp-search").focus(); }
  function copyCode() {
    var code = $("code-out").dataset.code || "";
    if (navigator.clipboard && navigator.clipboard.writeText)
      navigator.clipboard.writeText(code).then(function () { toast("คัดลอกโค้ด " + code + " แล้ว"); }, function () { toast("โค้ด: " + code); });
    else toast("โค้ด: " + code);
  }
  function resetForm() {
    currentEmp = null;
    $("emp-search").value = ""; $("emp-error").textContent = ""; hide($("emp-box"));
    hide($("history-card")); hide($("allergy-box"));
    $("c-first").value = ""; $("c-last").value = ""; $("c-age").value = ""; $("c-company").value = "";
    setEmpMode("emp");
    setSymptomMode("illness");
    $("symptom").value = ""; hide($("symptom-other")); $("symptom-other").value = "";
    $("note").value = ""; $("referral").checked = false;
    $("med-list").innerHTML = ""; addMedLine();
    if (currentNurse) $("nurse-locked").value = currentNurse.name;
  }

  /* ---------- ประวัติ / log ---------- */
  function fmtDate(iso) {
    if (!iso) return "-";
    var d = new Date(iso); if (isNaN(d.getTime())) return "-";
    var pad = function (n) { return String(n).padStart(2, "0"); };
    return pad(d.getDate()) + "/" + pad(d.getMonth() + 1) + "/" + d.getFullYear() +
      " " + pad(d.getHours()) + ":" + pad(d.getMinutes());   // ค.ศ.
  }
  function medsToText(r) {
    if (r.medsText) return r.medsText;
    return (r.meds || []).map(function (m) { return m.name + " (" + m.qty + " " + m.unit + ")"; }).join(", ") || "-";
  }
  /* แยกชื่อยา กับ จำนวน ออกจากกัน */
  function medsParts(r) {
    var arr = recMeds(r);
    return {
      names: arr.map(function (m) { return m.name; }).join(", ") || "-",
      qtys: arr.map(function (m) { return ((m.qty || "-") + (m.unit ? " " + m.unit : "")).trim(); }).join(", ") || "-"
    };
  }
  function refreshLog() {
    return storeListRecords().then(function (list) {
      lastRecords = list; renderLogList($("log-search") ? $("log-search").value : "");
    }).catch(function (e) { toast("โหลดประวัติไม่สำเร็จ: " + e.message); });
  }
  /* ประวัติ: แสดงทีละ 20 แถว แล้วโหลดเพิ่มเมื่อเลื่อนลง */
  var LOG_PAGE = 20;
  var logRows = [], logShown = 0;
  function logRowHTML(r) {
    return '<td class="code-cell">' + esc(r.code) + "</td>" +
      "<td>" + esc(fmtDate(r.datetime)) + "</td>" +
      "<td>" + esc(r.empId) + "</td>" +
      "<td>" + esc(r.empName) + "</td>" +
      "<td>" + esc(r.symptom) + "</td>" +
      "<td>" + esc(medsToText(r)) + "</td>" +
      "<td>" + esc(r.nurseName) + "</td>";
  }
  function logCount() {
    var el = $("log-count"); if (!el) return;
    el.textContent = logRows.length ? ("แสดง " + logShown + " จาก " + logRows.length + " รายการ" + (logShown < logRows.length ? " · เลื่อนลงเพื่อดูเพิ่ม" : "")) : "";
  }
  function logAppend() {
    if (logShown >= logRows.length) return;
    var body = $("log-body"), frag = document.createDocumentFragment();
    var end = Math.min(logShown + LOG_PAGE, logRows.length);
    for (var i = logShown; i < end; i++) {
      var tr = document.createElement("tr");
      tr.innerHTML = logRowHTML(logRows[i]);
      frag.appendChild(tr);
    }
    body.appendChild(frag);
    logShown = end;
    logCount();
  }
  function renderLogList(filter) {
    var recs = lastRecords.slice().reverse();
    var q = (filter || "").trim().toLowerCase();
    if (q) recs = recs.filter(function (r) {
      return ((r.code || "") + " " + (r.empId || "") + " " + (r.empName || "") + " " + (r.nurseName || "")).toLowerCase().indexOf(q) >= 0;
    });
    logRows = recs; logShown = 0;
    $("log-body").innerHTML = "";
    var sc = $("log-scroll"); if (sc) sc.scrollTop = 0;
    if (recs.length === 0) show($("log-empty")); else hide($("log-empty"));
    logAppend();
  }
  /* พิมพ์ผ่านหน้าต่างใหม่ (#8 สลิป, #11 รายงาน) */
  function printHTML(title, bodyHtml) {
    var w = window.open("", "_blank", "width=520,height=680");
    if (!w) { toast("เบราว์เซอร์บล็อกป๊อปอัป — อนุญาตก่อนพิมพ์"); return; }
    w.document.write('<html><head><meta charset="utf-8"><title>' + title + '</title><style>' +
      'body{font-family:"Sarabun","Segoe UI",sans-serif;padding:20px;color:#14284b}' +
      'h1{color:#0b3f94;font-size:20px;margin:0 0 2px}h2{color:#0b3f94;font-size:15px;margin:16px 0 6px;border-bottom:2px solid #d3deec;padding-bottom:3px}' +
      '.muted{color:#50617d;font-size:13px}.code{font-size:32px;font-weight:800;letter-spacing:6px;text-align:center;border:2px dashed #1b66c9;border-radius:12px;padding:12px;margin:12px 0;color:#0b3f94}' +
      'table{width:100%;border-collapse:collapse;font-size:13.5px;margin-top:4px}td,th{padding:5px 6px;text-align:left;border-bottom:1px solid #dfe8f3}th{color:#0b3f94}td.l{color:#50617d;width:36%}' +
      '.tot{font-weight:800;color:#0b3f94}@media print{.noprint{display:none}}' +
      '</style></head><body>' + bodyHtml +
      '<div class="noprint" style="margin-top:18px;text-align:center"><button onclick="window.print()" style="padding:10px 24px;border:0;border-radius:8px;background:#0b3f94;color:#fff;font-size:15px;cursor:pointer">🖨 พิมพ์</button></div>' +
      '</body></html>');
    w.document.close();
    setTimeout(function () { try { w.print(); } catch (e) {} }, 400);
  }
  var lastSlip = null;
  function printSlip() {
    if (!lastSlip) { toast("ไม่มีข้อมูลสลิป"); return; }
    var r = lastSlip.rec, mp = medsParts(r);
    var html = '<h1>MLCare — สลิปการใช้บริการห้องพยาบาล</h1>' +
      '<div class="code">' + esc(lastSlip.code) + '</div>' +
      '<table>' +
      '<tr><td class="l">วันที่-เวลา</td><td>' + esc(fmtDate(r.datetime)) + '</td></tr>' +
      '<tr><td class="l">รหัสพนักงาน</td><td>' + esc(r.empId) + '</td></tr>' +
      '<tr><td class="l">ชื่อ-สกุล</td><td>' + esc(r.empName) + '</td></tr>' +
      '<tr><td class="l">แผนก</td><td>' + esc(r.department || "-") + '</td></tr>' +
      '<tr><td class="l">อาการ</td><td>' + esc(r.symptom) + '</td></tr>' +
      '<tr><td class="l">ยาที่เบิก</td><td>' + esc(mp.names) + '</td></tr>' +
      '<tr><td class="l">จำนวน</td><td>' + esc(mp.qtys) + '</td></tr>' +
      '<tr><td class="l">หมายเหตุ</td><td>' + esc(r.note || "-") + '</td></tr>' +
      '<tr><td class="l">พยาบาลผู้ให้บริการ</td><td>' + esc(r.nurseName) + '</td></tr>' +
      '</table>';
    printHTML("สลิป " + lastSlip.code, html);
  }
  function printReport() {
    var now = new Date();
    var recs = adminData.records.filter(function (r) { var x = new Date(r.datetime); return x.getFullYear() === now.getFullYear() && x.getMonth() === now.getMonth(); });
    var monthName = now.toLocaleDateString("th-TH", { month: "long" }) + " " + now.getFullYear();   // ค.ศ.
    function tbl(title, items) {
      if (!items.length) return '<h2>' + title + '</h2><div class="muted">— ไม่มีข้อมูล —</div>';
      return '<h2>' + title + '</h2><table>' + items.map(function (i, k) { return '<tr><td>' + (k + 1) + '. ' + esc(i.label) + '</td><td style="text-align:right" class="tot">' + i.value + '</td></tr>'; }).join('') + '</table>';
    }
    var medCount = {}; recs.forEach(function (r) { recMeds(r).forEach(function (m) { if (m.name && !/ไม่จ่าย/.test(m.name)) medCount[m.name] = (medCount[m.name] || 0) + 1; }); });
    var html = '<h1>รายงานการให้บริการห้องพยาบาล</h1><div class="muted">ประจำเดือน ' + monthName + ' • พิมพ์เมื่อ ' + fmtDate(now.toISOString()) + '</div>' +
      '<h2>สรุป</h2><table>' +
      '<tr><td>จำนวนการให้บริการ</td><td style="text-align:right" class="tot">' + recs.length + ' ครั้ง</td></tr>' +
      '<tr><td>จำนวนคนที่ใช้บริการ (พนักงานและผู้รับเหมา)</td><td style="text-align:right" class="tot">' + countUniq(recs) + ' คน</td></tr>' +
      '</table>' +
      tbl("อาการที่พบบ่อย (Top 10)", toItems(grpCount(recs, function (r) { return (r.symptom || "").split(":")[0].trim(); })).slice(0, 10)) +
      tbl("ยาที่จ่ายบ่อย (Top 10)", toItems(medCount).slice(0, 10)) +
      tbl("แผนกที่ใช้บริการ (Top 10)", toItems(grpCount(recs, function (r) { return r.department; })).slice(0, 10));
    printHTML("รายงาน " + monthName, html);
  }

  function downloadCSV(filename, headers, rows) {
    var csv = [headers].concat(rows).map(function (row) {
      return row.map(function (c) { return '"' + String(c == null ? "" : c).replace(/"/g, '""') + '"'; }).join(",");
    }).join("\r\n");
    var blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8;" });
    var url = URL.createObjectURL(blob), a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url);
  }
  function exportCSV(recsArg) {
    var recs = recsArg && recsArg.length ? recsArg : lastRecords;
    if (!recs.length) { toast("ยังไม่มีข้อมูลให้ส่งออก"); return; }
    var headers = ["โค้ด", "วันที่เวลา", "รหัสพนักงาน", "ชื่อ-สกุล", "อายุ", "เพศ",
      "ตำแหน่ง", "ด้าน", "ฝ่าย", "แผนก", "กลุ่ม", "อาการ", "ยาที่เบิก", "หมายเหตุ", "พยาบาล"];
    var rows = recs.map(function (r) {
      return [r.code, fmtDate(r.datetime), r.empId, r.empName, r.age, r.gender,
        r.position, r.sector, r.division, r.department, r.group, r.symptom, medsToText(r), r.note, r.nurseName];
    });
    var csv = [headers].concat(rows).map(function (row) {
      return row.map(function (c) { return '"' + String(c == null ? "" : c).replace(/"/g, '""') + '"'; }).join(",");
    }).join("\r\n");
    var blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8;" });
    var url = URL.createObjectURL(blob), a = document.createElement("a");
    a.href = url; a.download = "mlcare_records.csv";
    document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url);
  }

  /* ============================================================
     ADMIN
     ============================================================ */
  var adminData = { records: [], stock: [], movements: [], loaded: false };
  function isAdminRole(role) { return /admin/i.test(role || ""); }

  var adminRecheck = 0;
  function adminLoad(force) {
    if (adminData.loaded && !force) { renderCurrentAdmin(); return; }
    /* เปิดครั้งแรก: แสดงข้อมูลชุดล่าสุดที่เคยโหลดทันที ไม่ต้องรอเน็ต
       แล้วดึงของใหม่มาทับเบื้องหลัง (stale-while-revalidate) */
    if (!adminData.loaded && USE_API) {
      try {
        var c = JSON.parse(localStorage.getItem(LS_ADMIN));
        if (c && c.records) {
          adminData.records = c.records; adminData.stock = c.stock || []; adminData.movements = c.movements || [];
          adminData.loaded = true; renderCurrentAdmin();
        }
      } catch (e) {}
    }
    staleSeen = false; clearTimeout(adminRecheck);
    var recP = storeListRecords();
    var stkP = USE_API ? apiGet("stock").then(function (r) { return (r && r.stock) || []; }) : Promise.resolve([]);
    var movP = USE_API ? apiGet("movements").then(function (r) { return (r && r.movements) || []; }) : Promise.resolve([]);
    Promise.all([recP, stkP, movP]).then(function (res) {
      adminData.records = res[0] || []; adminData.stock = res[1] || []; adminData.movements = res[2] || [];
      adminData.loaded = true; renderCurrentAdmin();
      if (USE_API) try {
        localStorage.setItem(LS_ADMIN, JSON.stringify({ records: adminData.records, stock: adminData.stock, movements: adminData.movements }));
      } catch (e) {}
      if (staleSeen && force !== "recheck") adminRecheck = setTimeout(function () {
        var f = document.activeElement;                       // กำลังกรอกอยู่ → ไม่วาดหน้าทับ
        if (currentNurse && !(f && f.closest("#tab-stock") && f.tagName === "INPUT")) adminLoad("recheck");
      }, RECHECK_MS);
    }).catch(function (e) { toast("โหลดข้อมูลแอดมินไม่สำเร็จ: " + e.message); });
  }
  function renderCurrentAdmin() {
    var a = document.querySelector(".tab.active"), name = a ? a.dataset.tab : "dashboard";
    if (name === "dashboard") renderDashboard();
    else if (name === "ahistory") renderAdminHistory($("ah-search") ? $("ah-search").value : "");
    else if (name === "analytics") renderAnalytics();
    else if (name === "stock") renderStock();
  }
  /* aggregation & charts */
  function grpCount(arr, keyFn) { var m = {}; arr.forEach(function (x) { var k = keyFn(x); if (k == null || k === "") k = "(ไม่ระบุ)"; m[k] = (m[k] || 0) + 1; }); return m; }
  function toItems(mapObj) { return Object.keys(mapObj).map(function (k) { return { label: k, value: mapObj[k] }; }).sort(function (a, b) { return b.value - a.value; }); }
  function barChart(items, limit) {
    var arr = limit ? items.slice(0, limit) : items;
    if (!arr.length) return '<div class="empty">— ไม่มีข้อมูล —</div>';
    var max = Math.max.apply(null, arr.map(function (i) { return i.value; }).concat([1]));
    return '<div class="bars">' + arr.map(function (i) {
      var w = Math.round(i.value / max * 100);
      return '<div class="bar-row"><span class="bar-label" title="' + esc(i.label) + '">' + esc(i.label) + '</span>' +
        '<span class="bar-track"><span class="bar-fill" style="width:' + w + '%"></span></span>' +
        '<span class="bar-val">' + i.value + '</span></div>';
    }).join('') + '</div>';
  }
  function recMeds(r) {
    if (r.meds && r.meds.length) return r.meds;
    if (!r.medsText) return [];
    return r.medsText.split("|").map(function (s) {
      s = s.trim(); var mm = s.match(/^(.*?) x(\S+)\s*(.*)$/);
      if (mm) return { name: mm[1].trim(), qty: mm[2], unit: mm[3] };
      return { name: s, qty: "", unit: "" };
    });
  }
  function sameDay(iso, d) { var x = new Date(iso); return x.getFullYear() === d.getFullYear() && x.getMonth() === d.getMonth() && x.getDate() === d.getDate(); }
  function isAccidentRec(r) { return /อุบัติเหตุ|ทำแผล/.test(r.symptom || ""); }
  function accidentSeverity(sym) {
    if (/รุนแรง/.test(sym)) return "รุนแรง";
    if (/ปานกลาง/.test(sym)) return "ปานกลาง";
    if (/เล็กน้อย/.test(sym)) return "เล็กน้อย";
    if (/ทำแผล/.test(sym)) return "ทำแผล";
    return "อื่น ๆ";
  }
  function isReferred(r) { return /ส่งต่อโรงพยาบาล/.test(r.note || ""); }
  function ageBucket(age) {
    var a = parseInt(age, 10);
    if (isNaN(a) || a <= 0) return "ไม่ระบุ";
    if (a < 20) return "ต่ำกว่า 20";
    if (a < 30) return "20–29";
    if (a < 40) return "30–39";
    if (a < 50) return "40–49";
    if (a < 60) return "50–59";
    return "60 ขึ้นไป";
  }

  /* ============================================================
     แดชบอร์ด — ตัวกรองแถวเดียวคุมทุกกราฟ ยกเว้นส่วนคลังยา
     ============================================================ */
  var dashF = { period: "30", dept: "", type: "" };
  var DAY = 864e5, WD = ["อา", "จ", "อ", "พ", "พฤ", "ศ", "ส"], WD_FULL = ["อาทิตย์", "จันทร์", "อังคาร", "พุธ", "พฤหัสบดี", "ศุกร์", "เสาร์"];
  var HEAT = ["#a0c2ee", "#7aa8e4", "#4f88d6", "#1b66c9", "#0b3f94"];
  function dayStart(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }
  function addDays(d, n) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours(), d.getMinutes(), d.getSeconds()); }
  function dm(d) { return d.getDate() + "/" + (d.getMonth() + 1); }
  function symptomKey(r) { return (r.symptom || "").split(":")[0].trim(); }
  function recPerson(r) { return personKey({ id: r.empId || r.empName || "?", firstName: r.empName, department: r.department }); }
  function isDispensed(m) { return !!m.name && !/ไม่จ่าย|ไม่ได้จ่าย/.test(m.name); }
  function personItems(recs) {        // จัดอันดับรายคน: ชื่อซ้ำกันแต่คนละคนไม่รวมกัน
    var m = {};
    recs.forEach(function (r) { var k = recPerson(r); (m[k] = m[k] || { label: (r.empName || r.empId || "(ไม่ระบุ)").trim(), value: 0 }).value++; });
    return Object.keys(m).map(function (k) { return m[k]; }).sort(function (a, b) { return b.value - a.value; });
  }
  function countUniq(recs) { var u = {}; recs.forEach(function (r) { u[recPerson(r)] = 1; }); return Object.keys(u).length; }

  /* ช่วงที่เลือก + ช่วงก่อนหน้าที่ยาวเท่ากัน (ตัดที่เวลาเดียวกัน วันนี้ที่ยังไม่จบวันจึงเทียบกันได้) */
  function dashRange(first, now) {
    var p = dashF.period, from, pf = null, pt = null;
    if (p === "all") from = first ? dayStart(first) : dayStart(now);
    else if (p === "month") {
      from = new Date(now.getFullYear(), now.getMonth(), 1);
      pf = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      pt = new Date(Math.min(pf.getTime() + (now - from), from.getTime() - 1));
    } else {
      from = addDays(dayStart(now), 1 - (+p));
      pf = addDays(from, -(+p)); pt = addDays(now, -(+p));
    }
    if (pf && (!first || dayStart(first) > pf)) pf = pt = null;       // ข้อมูลไม่ครอบคลุมช่วงก่อน = ไม่เทียบ
    return { from: from, to: now, pf: pf, pt: pt };
  }
  function between(recs, a, b) { return recs.filter(function (r) { return r._t >= a && r._t <= b; }); }

  function dashDelta(cur, prev, badUp) {
    if (prev === null) return '<span class="dl flat">ยังไม่มีช่วงก่อนให้เทียบ</span>';
    var d = Math.round((cur - prev) * 10) / 10;
    if (!d) return '<span class="dl flat">เท่ากับช่วงก่อน</span>';
    var pct = prev >= 10 ? " (" + Math.round(Math.abs(d) / prev * 100) + "%)" : "";
    return '<span class="dl ' + (badUp ? (d > 0 ? "bad" : "good") : "flat") + '">' + (d > 0 ? "▲ เพิ่มขึ้น " : "▼ ลดลง ") + Math.abs(d) + pct + "</span>";
  }

  /* แท่งแนวตั้งซ้อน: เจ็บป่วย + อุบัติเหตุ */
  function dashBuckets(recs, from, to) {
    var days = Math.round((dayStart(to) - from) / DAY) + 1, unit = days <= 31 ? "day" : days <= 190 ? "week" : "month", out = [], s = from;
    while (s <= to) {
      var e = unit === "day" ? addDays(s, 1) : unit === "week" ? addDays(s, 7) : new Date(s.getFullYear(), s.getMonth() + 1, 1);
      var last = addDays(e, -1); if (last > to) last = to;
      out.push({ s: s, e: e, ill: 0, acc: 0, label: unit === "month" ? (s.getMonth() + 1) + "/" + s.getFullYear() : dm(s),
        name: unit === "day" ? "วัน" + WD_FULL[s.getDay()] + " " + dm(s) : dm(s) + " – " + dm(last) });
      s = e;
    }
    recs.forEach(function (r) {
      for (var i = 0; i < out.length; i++) if (r._t >= out[i].s && r._t < out[i].e) { out[i][isAccidentRec(r) ? "acc" : "ill"]++; break; }
    });
    return { unit: unit, list: out };
  }
  function niceMax(v) {
    var steps = [4, 8, 12, 20, 40, 60, 80, 100, 200, 400, 600, 800, 1000, 2000, 4000, 8000];
    for (var i = 0; i < steps.length; i++) if (v <= steps[i]) return steps[i];
    return Math.ceil(v / 4000) * 4000;
  }
  function trendSvg(b, avg, W) {
    var H = 236, L = 34, R = 10, T = 14, B = 26, n = b.list.length, ph = H - T - B, band = (W - L - R) / n;
    var max = niceMax(Math.max.apply(null, b.list.map(function (x) { return x.ill + x.acc; }).concat([1])));
    var Y = function (v) { return T + ph * (1 - v / max); }, bw = Math.max(3, Math.min(24, band * 0.66)), out = "";
    for (var g = 0; g <= 4; g++) {
      var gv = max / 4 * g, gy = Y(gv).toFixed(1);
      out += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + gy + '" y2="' + gy + '" stroke="' + (g ? "#e6edf6" : "#b9c8dc") + '"/>' +
        '<text x="' + (L - 7) + '" y="' + (+gy + 4) + '" text-anchor="end">' + gv + "</text>";
    }
    function bar(x, y, h, top, col) {          // ปลายบนมน ฐานเหลี่ยม
      var r = top ? Math.min(4, h, bw / 2) : 0;
      return '<path fill="' + col + '" d="M' + x + " " + (y + h) + "V" + (y + r) + (r ? "q0 " + -r + " " + r + " " + -r : "") + "h" + (bw - 2 * r) + (r ? "q" + r + " 0 " + r + " " + r : "") + "V" + (y + h) + 'z"/>';
    }
    var step = Math.max(1, Math.ceil(n / Math.max(1, Math.floor((W - L - R) / 46))));
    b.list.forEach(function (x, i) {
      var cx = L + band * (i + .5), x0 = +(cx - bw / 2).toFixed(1), tot = x.ill + x.acc, y1 = Y(x.ill), y2 = Y(tot);
      var tip = x.name + "\n" + "รวม " + tot + " ครั้ง\nเจ็บป่วย " + x.ill + "\nอุบัติเหตุ " + x.acc;
      out += '<g class="tcol" tabindex="0" role="img" aria-label="' + esc(tip.replace(/\n/g, ", ")) + '" data-tip="' + esc(tip) + '">' +
        '<rect class="hit" x="' + (L + band * i).toFixed(1) + '" y="' + T + '" width="' + band.toFixed(1) + '" height="' + ph + '"/>' +
        (x.ill ? bar(x0, +y1.toFixed(1), +(Y(0) - y1).toFixed(1), !x.acc, "#1b66c9") : "") +
        (x.acc ? bar(x0, +y2.toFixed(1), +Math.max(1, y1 - y2 - (x.ill ? 2 : 0)).toFixed(1), true, "#d96f10") : "") + "</g>";
      if ((n - 1 - i) % step === 0) out += '<text x="' + cx.toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle">' + x.label + "</text>";
    });
    if (b.unit === "day" && avg > 0) {
      var ay = Y(avg).toFixed(1);
      out += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + ay + '" y2="' + ay + '" stroke="#50617d" stroke-width="1.5" stroke-dasharray="6 4" pointer-events="none"/>';
    }
    return '<svg class="dash-svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">' + out + "</svg>";
  }

  /* วัน × ช่วงเวลา 3 ชม. */
  function heatHtml(recs) {
    var m = [], max = 0, best = null, i, s;
    for (i = 0; i < 7; i++) m.push([0, 0, 0, 0, 0, 0, 0, 0]);
    recs.forEach(function (r) { m[r._t.getDay()][Math.floor(r._t.getHours() / 3)]++; });
    var slot = function (k) { return String(k * 3).padStart(2, "0") + "–" + String(k * 3 + 3).padStart(2, "0"); };
    for (i = 0; i < 7; i++) for (s = 0; s < 8; s++) if (m[i][s] > max) { max = m[i][s]; best = { day: WD_FULL[i], slot: slot(s) + " น.", n: max }; }
    var h = '<table class="heat"><thead><tr><th></th>';
    for (s = 0; s < 8; s++) h += "<th>" + slot(s) + "</th>";
    h += "</tr></thead><tbody>";
    [1, 2, 3, 4, 5, 6, 0].forEach(function (d) {
      h += "<tr><th>" + WD[d] + "</th>" + m[d].map(function (v, k) {
        var lv = v ? Math.min(4, Math.ceil(v / max * 5) - 1) : -1;
        return '<td style="' + (v ? "background:" + HEAT[lv] + ";color:" + (lv > 2 ? "#fff" : "#14284b") : "") + '" data-tip="วัน' + WD_FULL[d] + " " + slot(k) + " น.\n" + v + ' ครั้ง">' + (v || "") + "</td>";
      }).join("") + "</tr>";
    });
    return { html: h + "</tbody></table>", best: best };
  }

  /* แถบแนวนอน กดแล้วไปดูรายการในประวัติ */
  function dashBars(items, prevMap) {
    if (!items.length) return '<div class="empty">— ไม่มีข้อมูลในช่วงนี้ —</div>';
    var max = items[0].value;
    return items.map(function (i) {
      var tip = i.label + "\n" + i.value + " ครั้ง" + (i.acc !== undefined ? "\nเจ็บป่วย " + (i.value - i.acc) + " · อุบัติเหตุ " + i.acc : "") + (prevMap ? "\nช่วงก่อน " + (prevMap[i.label] || 0) + " ครั้ง" : "");
      var acc = i.acc || 0, w = function (v) { return (v / max * 100).toFixed(1) + "%"; };
      return '<button type="button" class="dbar" data-q="' + esc(i.label) + '" data-tip="' + esc(tip) + '"><span class="dbar-l">' + esc(i.label) + '</span><span class="dbar-t">' +
        (i.value - acc ? '<i style="width:' + w(i.value - acc) + '"></i>' : "") + (acc ? '<i class="acc" style="width:' + w(acc) + '"></i>' : "") +
        '</span><b>' + i.value + "</b></button>";
    }).join("");
  }

  /* ยาพอใช้อีกกี่วัน: คงเหลือ ÷ อัตราจ่ายเฉลี่ย 30 วันล่าสุด */
  function medForecast(all, first, now) {
    var from = addDays(dayStart(now), -29), days = 30, used = {};
    if (first && dayStart(first) > from) days = Math.max(1, Math.round((dayStart(now) - dayStart(first)) / DAY) + 1);
    between(all, from, now).forEach(function (r) { recMeds(r).forEach(function (m) { if (isDispensed(m)) used[m.name] = (used[m.name] || 0) + (parseInt(m.qty, 10) || 0); }); });
    return { days: days, list: adminData.stock.filter(isDispensed).map(function (s) {
      var rate = (used[s.name] || 0) / days;
      return { name: s.name, unit: s.unit, qty: s.qty, rate: rate, left: s.qty <= 0 ? 0 : rate ? Math.floor(s.qty / rate) : Infinity, low: isLow(s) };
    }).sort(function (a, b) { return a.left - b.left || (b.low - a.low) || a.qty - b.qty; }) };
  }

  function renderDashboard() {
    var now = new Date(), bad = 0, all = [];
    adminData.records.forEach(function (r) {
      var t = new Date(r.datetime); if (!r.datetime || isNaN(t.getTime())) { bad++; return; }
      var c = Object.create(r); c._t = t; all.push(c);
    });
    var first = all.reduce(function (m, r) { return !m || r._t < m ? r._t : m; }, null);

    // ตัวเลือกหน่วยงาน (คงค่าที่เลือกไว้)
    var depts = toItems(grpCount(all, function (r) { return r.department; })).map(function (i) { return i.label; }).sort(function (a, b) { return a.localeCompare(b, "th"); });
    if (dashF.dept && depts.indexOf(dashF.dept) < 0) dashF.dept = "";
    $("dash-dept").innerHTML = '<option value="">ทุกแผนก / บริษัท</option>' + depts.map(function (d) { return '<option value="' + esc(d) + '"' + (d === dashF.dept ? " selected" : "") + ">" + esc(d) + "</option>"; }).join("");
    $("dash-type").value = dashF.type;
    Array.prototype.forEach.call(document.querySelectorAll("#dash-period button"), function (b) { b.setAttribute("aria-pressed", b.dataset.p === dashF.period); });

    var scoped = all.filter(function (r) {
      if (dashF.dept && (r.department || "(ไม่ระบุ)") !== dashF.dept) return false;
      if (dashF.type) return (r.empId === CONTRACTOR_ID) === (dashF.type === "con");
      return true;
    });
    var R = dashRange(first, now), cur = between(scoped, R.from, R.to), prev = R.pf ? between(scoped, R.pf, R.pt) : null;
    var start = first && dayStart(first) > R.from ? dayStart(first) : R.from, nDays = Math.round((dayStart(now) - start) / DAY) + 1;
    var avg = cur.length / nDays, acc = cur.filter(isAccidentRec), ref = cur.filter(isReferred);
    var pv = function (f) { return prev ? f(prev) : null; };
    var stockLow = adminData.stock.filter(isDispensed).filter(isLow).length;

    $("dash-updated").textContent = fmtDate(now.toISOString()) + " น.";
    $("dash-range").textContent = "ข้อมูล " + fmtDay(R.from.toISOString()) + " – " + fmtDay(now.toISOString()) +
      (R.pf ? " · เทียบกับ " + fmtDay(R.pf.toISOString()) + " – " + fmtDay(R.pt.toISOString()) : "") + (bad ? " · ไม่รวม " + bad + " รายการที่ไม่มีวันที่" : "");

    // ---- ตัวเลขหลัก ----
    var kpi = function (l, v, u, d, go) {
      var tag = go ? "button" : "div";
      return "<" + tag + (go ? ' type="button" data-go="' + go + '"' : "") + ' class="dk"><small>' + l + "</small><b>" + v + "<span>" + u + "</span></b>" + d + "</" + tag + ">";
    };
    $("kpi-row").innerHTML =
      kpi("มาใช้บริการ", cur.length, "ครั้ง", dashDelta(cur.length, pv(function (p) { return p.length; }))) +
      kpi("จำนวนคน", countUniq(cur), "คน", dashDelta(countUniq(cur), pv(countUniq))) +
      kpi("เฉลี่ยต่อวัน", avg.toFixed(1), "ครั้ง", '<span class="dl flat">วันนี้ ' + scoped.filter(function (r) { return sameDay(r.datetime, now); }).length + " ครั้ง</span>") +
      kpi("อุบัติเหตุ", acc.length, "ครั้ง", dashDelta(acc.length, pv(function (p) { return p.filter(isAccidentRec).length; }), true)) +
      kpi("ส่งต่อโรงพยาบาล", ref.length, "ครั้ง", dashDelta(ref.length, pv(function (p) { return p.filter(isReferred).length; }), true)) +
      kpi("ยาใกล้หมด", stockLow, "รายการ", '<span class="dl flat">ทั้งคลัง · ดูสต๊อก ›</span>', "stock");

    // ---- กราฟ ----
    var b = dashBuckets(cur, R.from, R.to), box = $("dash-trend");
    $("dash-trend-t").textContent = "จำนวนผู้มาใช้บริการ" + (b.unit === "day" ? "รายวัน" : b.unit === "week" ? "รายสัปดาห์" : "รายเดือน");
    $("dash-avg").textContent = b.unit === "day" ? "เฉลี่ย " + avg.toFixed(1) + " ครั้ง/วัน" : ""; $("dash-avg").classList.toggle("hidden", b.unit !== "day");
    box.innerHTML = trendSvg(b, avg, Math.max(320, box.clientWidth || 800));
    $("dash-trend-table").innerHTML = "<table class='dtable'><thead><tr><th>ช่วง</th><th>เจ็บป่วย</th><th>อุบัติเหตุ</th><th>รวม</th></tr></thead><tbody>" +
      b.list.map(function (x) { return "<tr><td>" + x.name + "</td><td>" + x.ill + "</td><td>" + x.acc + "</td><td>" + (x.ill + x.acc) + "</td></tr>"; }).join("") + "</tbody></table>";
    var heat = heatHtml(cur); $("dash-heat").innerHTML = heat.html;

    var sym = toItems(grpCount(cur, symptomKey)), prevSym = prev ? grpCount(prev, symptomKey) : null;
    var symAcc = grpCount(acc, symptomKey); sym.forEach(function (s) { if (symAcc[s.label]) s.acc = symAcc[s.label]; });   // สีเดียวกับกราฟอื่น
    $("dash-symptoms").innerHTML = dashBars(sym.slice(0, 7), prevSym);
    var accDept = grpCount(acc, function (r) { return r.department; });
    var dep = toItems(grpCount(cur, function (r) { return r.department; })); dep.forEach(function (d) { d.acc = accDept[d.label] || 0; });
    $("dash-depts").innerHTML = dashBars(dep.slice(0, 7), prev ? grpCount(prev, function (r) { return r.department; }) : null);

    // ---- ยา ----
    var fc = medForecast(all, first, now);
    $("dash-meds-sub").textContent = "คำนวณจากการจ่ายจริง " + fc.days + " วันล่าสุด ของทุกแผนก";
    $("dash-meds").innerHTML = fc.list.length ? "<table class='dtable'><thead><tr><th>ยา</th><th>คงเหลือ</th><th>จ่าย/วัน</th><th>พอใช้อีก</th></tr></thead><tbody>" +
      fc.list.slice(0, 7).map(function (m) {
        var c = m.left <= 7 ? "bad" : m.left <= 30 || m.low ? "warn" : "ok";
        var t = m.left === 0 && m.qty <= 0 ? "หมดแล้ว" : m.left === Infinity ? (m.low ? "ใกล้หมด" : "ไม่มีการจ่าย") : m.left === 0 ? "ไม่ถึง 1 วัน" : m.left > 365 ? "เกิน 1 ปี" : m.left + " วัน";
        return "<tr><td>" + esc(m.name) + "</td><td>" + m.qty + " " + esc(m.unit) + "</td><td>" + (m.rate ? (m.rate < .1 ? "น้อยกว่า 0.1" : m.rate.toFixed(1)) : "–") + "</td><td><span class='pill " + c + "'>" + t + "</span></td></tr>";
      }).join("") + "</tbody></table>" : '<div class="empty">— ไม่มีข้อมูลสต๊อก —</div>';

    // ---- มาบ่อย ----
    var ppl = {}; cur.forEach(function (r) { var k = recPerson(r); (ppl[k] = ppl[k] || []).push(r); });
    var rep = Object.keys(ppl).map(function (k) { return ppl[k]; }).filter(function (l) { return l.length >= 3; }).sort(function (a, c) { return c.length - a.length; });
    $("dash-repeat").innerHTML = rep.length ? "<table class='dtable'><thead><tr><th>ชื่อ</th><th>แผนก</th><th>อาการที่พบบ่อย</th><th>ครั้ง</th></tr></thead><tbody>" +
      rep.slice(0, 7).map(function (l) {
        var s = toItems(grpCount(l, symptomKey))[0];
        return "<tr><td><button type='button' class='dlink' data-q='" + esc(l[0].empName) + "'>" + esc(l[0].empName) + "</button></td><td>" + esc(l[0].department) + "</td><td>" + esc(s.label) + " (" + s.value + ")</td><td><b>" + l.length + "</b></td></tr>";
      }).join("") + "</tbody></table>" + (rep.length > 7 ? "<p class='dnote'>และอีก " + (rep.length - 7) + " คน</p>" : "") : '<div class="empty">— ไม่มีใครมาตั้งแต่ 3 ครั้งขึ้นไปในช่วงนี้ —</div>';

    // ---- สรุปสำคัญ: เรื่องที่ต้องทำก่อน แล้วจึงข้อสังเกต ----
    var ins = [], add = function (c, i, html, go) { ins.push({ c: c, i: i, h: html, go: go }); };
    var names = function (l) { return l.slice(0, 3).map(function (x) { return esc(x.name); }).join(", ") + (l.length > 3 ? " และอีก " + (l.length - 3) + " รายการ" : ""); };
    toItems(grpCount(scoped.filter(function (r) { return sameDay(r.datetime, now); }), symptomKey)).forEach(function (s) {
      if (s.value >= 3 && !isOther(s.label) && s.label !== "(ไม่ระบุ)") add("bad", "warn", "วันนี้มีอาการ <b>" + esc(s.label) + "</b> ถึง " + s.value + " ครั้ง ควรตรวจสอบว่าเป็นการระบาดหรืออาหารเป็นพิษหรือไม่");
    });
    var out = fc.list.filter(function (m) { return m.qty <= 0; }), soon = fc.list.filter(function (m) { return m.qty > 0 && m.left <= 14; });
    if (out.length) add("bad", "box", "ยาหมดคลัง " + out.length + " รายการ: <b>" + names(out) + "</b>", "stock");
    if (soon.length) add("warn", "box", "ยาจะหมดภายใน 14 วัน: <b>" + names(soon) + "</b>", "stock");
    var exp = [], expd = [];
    adminData.stock.forEach(function (s) { (s.lots || []).forEach(function (l) { var e = expiryInfo(l.expiry); if (e.has && e.days < 0) expd.push(s); else if (e.has && e.days <= 60) exp.push(s); }); });
    if (expd.length) add("bad", "clock", "มียาหมดอายุแล้วในคลัง " + expd.length + " ล็อต: <b>" + names(expd) + "</b>", "stock");
    if (exp.length) add("warn", "clock", "ยาจะหมดอายุภายใน 60 วัน " + exp.length + " ล็อต: <b>" + names(exp) + "</b>", "stock");
    if (prevSym) {
      var up = sym.map(function (s) { return { l: s.label, v: s.value, p: prevSym[s.label] || 0 }; }).filter(function (s) { return s.v - s.p >= 3 && s.v >= s.p * 1.5 && !isOther(s.l) && s.l !== "(ไม่ระบุ)"; }).sort(function (a, c) { return (c.v - c.p) - (a.v - a.p); })[0];
      if (up) add("warn", "trend", "อาการที่เพิ่มขึ้นมากสุดคือ <b>" + esc(up.l) + "</b> จาก " + up.p + " เป็น " + up.v + " ครั้ง");
    }
    var ad = toItems(accDept)[0];
    if (ad && ad.value >= 2 && !dashF.dept) add("warn", "bandage", "อุบัติเหตุเกิดที่ <b>" + esc(ad.label) + "</b> มากที่สุด " + ad.value + " จาก " + acc.length + " ครั้ง");
    if (cur.length >= 10 && heat.best && heat.best.n >= 3) add("info", "clock", "ช่วงที่คนมามากที่สุดคือ <b>วัน" + heat.best.day + " " + heat.best.slot + "</b> (" + heat.best.n + " ครั้ง)");
    if (sym.length && cur.length) add("info", "thermo", "อาการที่พบมากที่สุดคือ <b>" + esc(sym[0].label) + "</b> คิดเป็น " + Math.round(sym[0].value / cur.length * 100) + "% ของการมาใช้บริการ");
    $("dash-insights").innerHTML = ins.length ? ins.slice(0, 6).map(function (x) {
      return '<li class="' + x.c + '">' + ic(x.i) + "<span>" + x.h + "</span>" + (x.go ? '<button type="button" class="dlink" data-go="' + x.go + '">ดูสต๊อก</button>' : "") + "</li>";
    }).join("") : '<li class="info">' + ic("clip") + "<span>ยังไม่มีข้อมูลในช่วงที่เลือก</span></li>";
  }
  /* เปิดหน้าประวัติพร้อมคำค้นและช่วงวันที่เดียวกับแดชบอร์ด */
  function dashDrill(q) {
    if (q === "(ไม่ระบุ)") return;
    var iso = function (d) { return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
    var first = null; adminData.records.forEach(function (r) { var t = new Date(r.datetime); if (!isNaN(t.getTime()) && (!first || t < first)) first = t; });
    var R = dashRange(first, new Date());
    $("ah-search").value = q; $("ah-from").value = iso(R.from); $("ah-to").value = iso(R.to);
    switchTab("ahistory");
  }
  function initDashboard() {
    var root = $("tab-dashboard"), tip = $("dash-tip"), timer;
    $("dash-period").addEventListener("click", function (e) { var b = e.target.closest("button"); if (b) { dashF.period = b.dataset.p; renderDashboard(); } });
    $("dash-dept").addEventListener("change", function () { dashF.dept = this.value; renderDashboard(); });
    $("dash-type").addEventListener("change", function () { dashF.type = this.value; renderDashboard(); });
    root.addEventListener("click", function (e) {
      var g = e.target.closest("[data-go]"); if (g) { switchTab(g.dataset.go); return; }
      var q = e.target.closest("[data-q]"); if (q) { hide(tip); dashDrill(q.dataset.q); }
    });
    function showTip(el, x, y) {
      var t = el.getAttribute("data-tip").split("\n"); tip.textContent = "";
      t.forEach(function (line, i) { var d = document.createElement(i ? "div" : "b"); d.textContent = line; tip.appendChild(d); });
      show(tip);
      tip.style.left = Math.max(8, Math.min(x + 14, innerWidth - tip.offsetWidth - 8)) + "px";
      tip.style.top = (y + 18 + tip.offsetHeight > innerHeight ? y - tip.offsetHeight - 12 : y + 18) + "px";
    }
    root.addEventListener("pointermove", function (e) { var el = e.target.closest("[data-tip]"); if (el) showTip(el, e.clientX, e.clientY); else hide(tip); });
    root.addEventListener("pointerleave", function () { hide(tip); });
    root.addEventListener("focusin", function (e) { var el = e.target.closest("[data-tip]"); if (el && el.matches(":focus-visible")) { var r = el.getBoundingClientRect(); showTip(el, r.left + r.width / 2, r.top + 20); } });
    root.addEventListener("focusout", function () { hide(tip); });
    window.addEventListener("resize", function () { clearTimeout(timer); timer = setTimeout(function () { if (adminData.loaded && !root.classList.contains("hidden") && root.offsetWidth) renderDashboard(); }, 200); });
  }
  function renderAdminHistory(filter) {
    var recs = adminData.records.slice().reverse();
    var q = (filter || "").trim().toLowerCase();
    if (q) recs = recs.filter(function (r) {
      return ((r.code || "") + " " + (r.empId || "") + " " + (r.empName || "") + " " + (r.department || "") + " " + (r.symptom || "") + " " + (r.nurseName || "")).toLowerCase().indexOf(q) >= 0;
    });
    var from = $("ah-from") && $("ah-from").value ? new Date($("ah-from").value + "T00:00:00") : null;
    var to = $("ah-to") && $("ah-to").value ? new Date($("ah-to").value + "T23:59:59") : null;
    if (from || to) recs = recs.filter(function (r) {
      var d = new Date(r.datetime); if (isNaN(d.getTime())) return false;
      if (from && d < from) return false; if (to && d > to) return false; return true;
    });
    var body = $("ah-body");
    if (!recs.length) { body.innerHTML = ""; show($("ah-empty")); return; }
    hide($("ah-empty"));
    body.innerHTML = recs.map(function (r) {
      var mp = medsParts(r);
      var edited = r.status ? " <span class='edited-tag' title='" + esc(r.status) + "'>✎</span>" : "";
      return "<tr><td class='code-cell'>" + esc(r.code) + edited + "</td><td>" + esc(fmtDate(r.datetime)) + "</td><td>" + esc(r.empId) +
        "</td><td>" + esc(r.empName) + "</td><td>" + esc(r.gender) + "</td><td>" + esc(r.age) + "</td><td>" + esc(r.department) +
        "</td><td>" + esc(r.symptom) + "</td><td>" + esc(mp.names) + "</td><td>" + esc(mp.qtys) + "</td><td>" + esc(r.nurseName) +
        "</td><td class='row-actions'><button class='btn-edit-row' data-code='" + esc(r.code) + "' title='แก้ไข' aria-label='แก้ไขรายการ " + esc(r.code) + "'>" + ic("edit") + "</button>" +
        "<button class='btn-del-row' data-code='" + esc(r.code) + "' title='ลบรายการนี้' aria-label='ลบรายการ " + esc(r.code) + "'>" + ic("trash") + "</button></td></tr>";
    }).join('');
  }
  var AN_COLORS = ['#1b66c9', '#e88f1c', '#8a5cd0', '#1f9d74', '#d64545', '#3f74d0', '#c05fa0'];
  /* กราฟเส้น + พื้นที่ (SVG) */
  function svgLine(data) {
    if (!data.length) return '<div class="empty">— ไม่มีข้อมูล —</div>';
    var W = 660, H = 200, pl = 30, pr = 14, pt = 16, pb = 26, n = data.length;
    var max = Math.max.apply(null, data.map(function (d) { return d.value; }).concat([1]));
    var X = function (i) { return pl + (n <= 1 ? (W - pl - pr) / 2 : i * (W - pl - pr) / (n - 1)); };
    var Y = function (v) { return pt + (H - pt - pb) * (1 - v / max); };
    var pts = data.map(function (d, i) { return [X(i), Y(d.value)]; });
    var line = pts.map(function (p, i) { return (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1); }).join(' ');
    var area = line + ' L' + X(n - 1).toFixed(1) + ' ' + (H - pb) + ' L' + X(0).toFixed(1) + ' ' + (H - pb) + ' Z';
    var step = Math.max(1, Math.ceil(n / 8));
    var dots = '', labels = '';
    pts.forEach(function (p, i) {
      dots += '<circle cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r="3.2" fill="#0b3f94"><title>' + esc(data[i].label) + ': ' + data[i].value + '</title></circle>';
      if (i % step === 0 || i === n - 1) labels += '<text x="' + p[0].toFixed(1) + '" y="' + (H - 8) + '" font-size="10" text-anchor="middle" fill="#50617d">' + esc(data[i].label) + '</text>';
    });
    var gy = pt + (H - pt - pb) * 0.5;
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" class="an-svg" style="width:100%;height:auto;display:block">' +
      '<defs><linearGradient id="ag" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1b66c9" stop-opacity="0.35"/><stop offset="1" stop-color="#1b66c9" stop-opacity="0.02"/></linearGradient></defs>' +
      '<line x1="' + pl + '" y1="' + gy.toFixed(1) + '" x2="' + (W - pr) + '" y2="' + gy.toFixed(1) + '" stroke="#dfe8f3" stroke-width="1"/>' +
      '<line x1="' + pl + '" y1="' + (H - pb) + '" x2="' + (W - pr) + '" y2="' + (H - pb) + '" stroke="#d3deec" stroke-width="1"/>' +
      '<text x="' + (pl - 6) + '" y="' + (pt + 4) + '" font-size="10" text-anchor="end" fill="#50617d">' + max + '</text>' +
      '<path d="' + area + '" fill="url(#ag)"/>' +
      '<path d="' + line + '" fill="none" stroke="#1b66c9" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>' +
      dots + labels + '</svg>';
  }
  /* โดนัท (SVG) */
  function donut(items) {
    items = items.filter(function (i) { return i.value > 0; });
    var total = items.reduce(function (a, i) { return a + i.value; }, 0);
    if (!total) return '<div class="empty">— ไม่มีข้อมูล —</div>';
    var R = 54, C = 2 * Math.PI * R, off = 0, segs = '', legend = '';
    items.forEach(function (it, idx) {
      var len = it.value / total * C, col = AN_COLORS[idx % AN_COLORS.length];
      segs += '<circle cx="70" cy="70" r="' + R + '" fill="none" stroke="' + col + '" stroke-width="20" stroke-dasharray="' + len.toFixed(2) + ' ' + (C - len).toFixed(2) + '" stroke-dashoffset="' + (-off).toFixed(2) + '" transform="rotate(-90 70 70)"/>';
      off += len;
      legend += '<div class="lg-item"><span class="lg-dot" style="background:' + col + '"></span>' + esc(it.label) + ' <b>' + it.value + '</b> <span class="lg-pct">' + Math.round(it.value / total * 100) + '%</span></div>';
    });
    return '<div class="donut-wrap"><svg viewBox="0 0 140 140" style="width:132px;height:132px;flex:0 0 auto">' + segs +
      '<text x="70" y="66" text-anchor="middle" font-size="12" fill="#50617d">รวม</text>' +
      '<text x="70" y="86" text-anchor="middle" font-size="20" font-weight="800" fill="#14284b">' + total + '</text></svg>' +
      '<div class="donut-legend">' + legend + '</div></div>';
  }
  /* อันดับ (มีเลข + เหรียญ Top 3) */
  function rankBars(items, limit) {
    var arr = limit ? items.slice(0, limit) : items;
    if (!arr.length) return '<div class="empty">— ไม่มีข้อมูล —</div>';
    var max = Math.max.apply(null, arr.map(function (i) { return i.value; }).concat([1]));
    return '<div class="rbars">' + arr.map(function (i, idx) {
      var w = Math.round(i.value / max * 100), medal = idx === 0 ? 'm1' : idx === 1 ? 'm2' : idx === 2 ? 'm3' : '';
      return '<div class="rbar"><span class="rk ' + medal + '">' + (idx + 1) + '</span>' +
        '<span class="rbar-label" title="' + esc(i.label) + '">' + esc(i.label) + '</span>' +
        '<span class="rbar-track"><span class="rbar-fill" style="width:' + w + '%"></span></span>' +
        '<span class="rbar-val">' + i.value + '</span></div>';
    }).join('') + '</div>';
  }

  function renderAnalytics() {
    var recs = adminData.records, now = new Date();
    var period = parseInt(($("an-period") && $("an-period").value) || "14", 10);
    var days = [];
    for (var i = period - 1; i >= 0; i--) days.push(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i));
    var daily = days.map(function (d) {
      var c = recs.filter(function (r) { return r.datetime && sameDay(r.datetime, d); }).length;
      return { label: d.getDate() + "/" + (d.getMonth() + 1), value: c };
    });
    var periodTotal = daily.reduce(function (a, x) { return a + x.value; }, 0);
    var busiest = daily.reduce(function (m, x) { return x.value > m.value ? x : m; }, { value: -1, label: "-" });
    var sympItems = toItems(grpCount(recs, function (r) { return r.symptom; }));
    var topSymp = sympItems.length ? sympItems[0].label : "-";

    if ($("an-sub")) $("an-sub").textContent = "ช่วง " + period + " วันล่าสุด • " + periodTotal + " ครั้ง";
    var kpis = [
      { ic: ic("clip"), c: "teal", value: periodTotal, label: "บริการในช่วงนี้", unit: "ครั้ง" },
      { ic: ic("trend"), c: "blue", value: (periodTotal / period).toFixed(1), label: "เฉลี่ยต่อวัน", unit: "ครั้ง/วัน" },
      { ic: ic("chart"), c: "amber", value: busiest.value < 0 ? 0 : busiest.value, label: "วันที่มากสุด (" + busiest.label + ")", unit: "ครั้ง" },
      { ic: ic("users"), c: "purple", value: countUniq(recs), label: "ผู้ใช้บริการทั้งหมด", unit: "คน" },
      { ic: ic("thermo"), c: "green", value: topSymp, label: "อาการอันดับ 1", unit: "" }
    ];
    $("an-kpi").innerHTML = kpis.map(function (k) {
      var big = String(k.value).length > 6 ? "font-size:17px" : "";
      return '<div class="kpi kpi-' + k.c + '"><div class="kpi-ic">' + k.ic + '</div><div class="kpi-body"><b style="' + big + '">' + esc(k.value) + '</b><small>' + esc(k.label) + '</small><span class="kpi-unit">' + esc(k.unit) + '</span></div></div>';
    }).join('');

    $("an-trend").innerHTML = svgLine(daily);
    $("an-gender").innerHTML = rankBars(toItems(grpCount(recs, function (r) { return r.gender; })), 5);
    $("an-symptom").innerHTML = rankBars(sympItems, 8);
    $("an-emp").innerHTML = rankBars(personItems(recs), 8);
    var medCount = {}; recs.forEach(function (r) { recMeds(r).forEach(function (m) { if (m.name && !/ไม่จ่าย/.test(m.name)) medCount[m.name] = (medCount[m.name] || 0) + 1; }); });
    $("an-meds").innerHTML = rankBars(toItems(medCount), 8);
    // ช่วงอายุที่มาใช้บริการ (เรียงตามช่วง ไม่เรียงตามจำนวน)
    var ageOrder = ["ต่ำกว่า 20", "20–29", "30–39", "40–49", "50–59", "60 ขึ้นไป", "ไม่ระบุ"];
    var ageCnt = {}; recs.forEach(function (r) { var b = ageBucket(r.age); ageCnt[b] = (ageCnt[b] || 0) + 1; });
    var ageItems = ageOrder.filter(function (k) { return ageCnt[k]; }).map(function (k) { return { label: k, value: ageCnt[k] }; });
    $("an-age").innerHTML = barChart(ageItems);
    // อุบัติเหตุ
    var accRecs = recs.filter(isAccidentRec);
    var referred = accRecs.filter(isReferred).length;
    var sevOrder = ["รุนแรง", "ปานกลาง", "เล็กน้อย", "ทำแผล", "อื่น ๆ"];
    var sevCnt = grpCount(accRecs, function (r) { return accidentSeverity(r.symptom); });
    $("an-acc-sev").innerHTML = "<div style='font-size:13px;color:var(--ink-soft);margin-bottom:8px'>อุบัติเหตุรวม <b style='color:#d64545'>" + accRecs.length + "</b> ครั้ง · ส่งต่อ รพ. <b style='color:#d64545'>" + referred + "</b></div>" +
      barChart(sevOrder.filter(function (k) { return sevCnt[k]; }).map(function (k) { return { label: k, value: sevCnt[k] }; }));
    $("an-acc-dept").innerHTML = rankBars(toItems(grpCount(accRecs, function (r) { return r.department; })), 8);
    $("an-nurse").innerHTML = rankBars(toItems(grpCount(recs, function (r) { return r.nurseName; })), 8);
  }
  function stockClass(s) { return isLow(s) ? "st-low" : (s.qty <= medMin(s.name) * 2 ? "st-mid" : "st-ok"); }
  function fmtDay(iso) {
    if (!iso) return "-";
    var d = new Date(iso); if (isNaN(d.getTime())) return "-";
    var p = function (n) { return String(n).padStart(2, "0"); };
    return p(d.getDate()) + "/" + p(d.getMonth() + 1) + "/" + d.getFullYear();  // ค.ศ.
  }
  function expiryInfo(iso) {
    if (!iso) return { has: false };
    var d = new Date(iso); if (isNaN(d.getTime())) return { has: false };
    var today = new Date(); today.setHours(0, 0, 0, 0);
    var days = Math.floor((d - today) / 86400000);
    return { has: true, days: days, date: fmtDay(iso), cls: days < 0 ? "exp-out" : (days <= 60 ? "exp-warn" : "exp-ok") };
  }
  function renderStock() {
    if (!USE_API) {
      $("stock-body").innerHTML = '<tr><td colspan="6" class="empty">ระบบสต๊อกต้องเชื่อมฐานข้อมูล (ตั้ง API_URL)</td></tr>';
      $("stock-kpi").innerHTML = ""; $("stock-moves").innerHTML = ""; return;
    }
    // รวมแคตตาล็อกยา + ล็อตจากชีต (แสดงยาทุกตัว, per-row รับเข้าล็อตใหม่)
    var noD = function (n) { return !/ไม่จ่าย|ไม่ได้จ่าย/.test(n); };
    var smap = {}; adminData.stock.forEach(function (s) { if (noD(s.name)) smap[s.name] = s; });
    var meds = DB.medicines.filter(function (m) { return noD(m.name); }).map(function (m) {
      var s = smap[m.name]; return { name: m.name, unit: m.unit, qty: s ? s.qty : 0, lots: s ? (s.lots || []) : [] };
    });
    adminData.stock.forEach(function (s) {
      if (noD(s.name) && !DB.medicines.some(function (m) { return m.name === s.name; })) meds.push({ name: s.name, unit: s.unit, qty: s.qty, lots: s.lots || [] });
    });

    var low = meds.filter(isLow).sort(function (a, b) { return a.qty - b.qty; });
    // เตือนหมดอายุ: ไล่ทุกล็อตของทุกยา
    var lotAlerts = [];
    meds.forEach(function (s) {
      (s.lots || []).forEach(function (l) { var e = expiryInfo(l.expiry); if (e.has && e.days <= 60) lotAlerts.push({ name: s.name, unit: s.unit, qty: l.qty, e: e }); });
    });
    lotAlerts.sort(function (a, b) { return a.e.days - b.e.days; });

    $("stock-kpi").innerHTML =
      '<div class="kpi kpi-teal"><div class="kpi-ic">' + ic("box") + '</div><div class="kpi-body"><b>' + meds.length + '</b><small>รายการยาทั้งหมด</small></div></div>' +
      '<div class="kpi kpi-amber"><div class="kpi-ic">' + ic("warn") + '</div><div class="kpi-body"><b>' + low.length + '</b><small>ใกล้หมด/หมด</small></div></div>' +
      '<div class="kpi kpi-red"><div class="kpi-ic">' + ic("clock") + '</div><div class="kpi-body"><b>' + lotAlerts.length + '</b><small>ล็อตใกล้หมดอายุ/หมดอายุ</small></div></div>';

    $("stock-low").innerHTML = low.length
      ? '<div class="low-list">' + low.map(function (m) {
          var tag = m.qty === 0 ? "<span class='low-out'>หมด</span>" : "<span class='low-warn'>เหลือ " + m.qty + " " + esc(m.unit) + "</span>";
          return "<div class='low-item'><span>" + esc(m.name) + "</span>" + tag + "</div>";
        }).join('') + '</div>'
      : '<div class="empty">— ยาเพียงพอทุกรายการ —</div>';

    $("stock-exp").innerHTML = lotAlerts.length
      ? '<div class="low-list">' + lotAlerts.map(function (x) {
          var tag = x.e.days < 0 ? "<span class='low-out'>หมดอายุแล้ว</span>" : "<span class='low-warn'>อีก " + x.e.days + " วัน</span>";
          return "<div class='low-item'><span>" + esc(x.name) + " <small style='color:var(--ink-soft)'>(" + x.qty + " " + esc(x.unit) + " @ " + x.e.date + ")</small></span>" + tag + "</div>";
        }).join('') + '</div>'
      : '<div class="empty">— ไม่มีล็อตใกล้หมดอายุ —</div>';

    $("stock-body").innerHTML = meds.map(function (s) {
      var lotsCell = (s.lots && s.lots.length)
        ? s.lots.map(function (l) {
            var e = expiryInfo(l.expiry);
            var exp = e.has
              ? "<span class='exp-badge " + e.cls + "'>" + e.date + (e.days < 0 ? " · หมดอายุ" : e.days <= 60 ? " · อีก " + e.days + "ว" : "") + "</span>"
              : "<span class='exp-none'>ไม่มีวันหมดอายุ</span>";
            return "<div class='lot-row'><b>" + l.qty + "</b> " + esc(s.unit) + " " + exp + "</div>";
          }).join('')
        : "<span class='exp-none'>—</span>";
      return "<tr><td>" + esc(s.name) + "</td><td>" + esc(s.unit) + "</td>" +
        "<td><span class='stock-badge " + stockClass(s) + "'>" + s.qty + "</span></td>" +
        "<td class='lots-cell'>" + lotsCell + "</td>" +
        "<td><div class='stock-add'><input type='number' min='1' class='inp stock-in' placeholder='จำนวน'>" +
        "<input type='date' class='inp stock-exp-in' title='วันหมดอายุ (ถ้ามี)'>" +
        "<button class='btn-add-stock' data-name='" + esc(s.name) + "' data-unit='" + esc(s.unit) + "'>+ รับเข้า</button></div></td>" +
        "<td><div class='stock-manage'>" +
        "<button class='btn-mini btn-adjust' data-name='" + esc(s.name) + "' data-unit='" + esc(s.unit) + "' data-qty='" + s.qty + "' title='แก้คงเหลือให้ตรงกับที่นับจริง'>" + ic("edit") + "ปรับยอด</button>" +
        (medByName(s.name) ? "<button class='btn-mini btn-setmed' data-name='" + esc(s.name) + "' title='เกณฑ์เตือนใกล้หมด และอาการที่ใช้ได้'>" + ic("gear") + "ตั้งค่า</button>" : "") +
        "<button class='btn-mini btn-delmed' data-name='" + esc(s.name) + "' title='ลบยาออกจากรายการ (ต้องใช้ PIN)'>" + ic("trash") + "ลบยา</button>" +
        "</div></td></tr>";
    }).join('') || '<tr><td colspan="6" class="empty">ไม่มีรายการยา</td></tr>';
    var mv = adminData.movements;
    $("stock-moves").innerHTML = mv.length ? mv.slice(0, 60).map(function (m) {
      var qtyTxt;
      if (m.type === "ปรับยอด") qtyTxt = (m.qty >= 0 ? "+" : "") + m.qty;          // delta มีเครื่องหมายในตัว
      else qtyTxt = (m.type === "รับเข้า" ? "+" : "−") + m.qty;
      var cls = (m.type === "รับเข้า" || (m.type === "ปรับยอด" && m.qty >= 0)) ? "mv-in" : "mv-out";
      return "<div class='mv-item " + cls + "'><span class='mv-time'>" + esc(fmtDate(m.time)) + "</span>" +
        "<span class='mv-name'>" + esc(m.name) + "</span><span class='mv-type'>" + esc(m.type) + "</span>" +
        "<span class='mv-qty'>" + qtyTxt + "</span>" +
        "<span class='mv-bal'>คงเหลือ " + m.balance + "</span></div>";
    }).join('') : '<div class="empty">— ยังไม่มีความเคลื่อนไหว —</div>';
  }
  function addStockFromBtn(btn) {
    var name = btn.getAttribute("data-name"), unit = btn.getAttribute("data-unit");
    var input = btn.parentNode.querySelector(".stock-in");
    var expInput = btn.parentNode.querySelector(".stock-exp-in");
    var expiry = expInput ? expInput.value : "";
    var qty = parseInt(input.value, 10);
    if (isNaN(qty) || qty <= 0) { toast("กรุณากรอกจำนวนที่จะรับเข้า"); input.focus(); return; }
    btn.disabled = true;
    apiPost("addStock", { name: name, unit: unit, qty: qty, expiry: expiry, by: currentNurse ? currentNurse.name : "admin" }).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || "เพิ่มไม่สำเร็จ");
      toast("✅ รับเข้าแล้ว: " + name + " +" + qty + " (คงเหลือ " + res.balance + ")");
      adminLoad(true);
    }).catch(function (e) { toast("เพิ่มสต๊อกไม่สำเร็จ: " + e.message); btn.disabled = false; });
  }
  /* ---------- ปรับยอด / เพิ่มยา / ลบยา (แอดมิน) ---------- */
  /* โหลด catalog สดจากชีตทันที (ข้าม cache ทุกชั้น) — ให้ dropdown/สต๊อกอัปเดตไว */
  function refreshBootFresh() {
    return apiGet("bootstrap", { fresh: 1 }).then(function (res) {
      if (res && res.ok) {
        applyBoot(res);
        try { localStorage.setItem(LS_BOOT, JSON.stringify({ t: Date.now(), data: res })); } catch (e) {}
      }
    });
  }
  var adjTarget = null;
  function openAdjust(btn) {
    adjTarget = { name: btn.getAttribute("data-name"), unit: btn.getAttribute("data-unit") };
    $("adj-med").textContent = adjTarget.name + " — คงเหลือปัจจุบัน " + btn.getAttribute("data-qty") + " " + adjTarget.unit;
    $("adj-qty").value = btn.getAttribute("data-qty");
    $("adj-exp").value = ""; $("adj-err").textContent = "";
    show($("adjust-modal")); setTimeout(function () { $("adj-qty").select(); }, 50);
  }
  function saveAdjust() {
    if (!adjTarget) return;
    var qty = parseInt($("adj-qty").value, 10);
    if (isNaN(qty) || qty < 0) { $("adj-err").textContent = "กรอกจำนวนคงเหลือใหม่ (0 ขึ้นไป)"; return; }
    var btn = $("adj-save"); btn.disabled = true; $("adj-err").textContent = "กำลังบันทึก…";
    apiPost("adjustStock", { name: adjTarget.name, unit: adjTarget.unit, qty: qty, expiry: $("adj-exp").value, by: currentNurse ? currentNurse.name : "admin" })
      .then(function (res) {
        btn.disabled = false;
        if (!res || !res.ok) { $("adj-err").textContent = (res && res.error) || "บันทึกไม่สำเร็จ"; return; }
        hide($("adjust-modal"));
        toast("✅ ปรับยอด " + adjTarget.name + " เป็น " + res.balance + (res.delta ? " (" + (res.delta > 0 ? "+" : "") + res.delta + ")" : ""));
        adminLoad(true);
      })
      .catch(function (e) { btn.disabled = false; $("adj-err").textContent = "บันทึกไม่สำเร็จ: " + e.message; });
  }
  var editingMed = null;
  function openMedForm(m) {          // m = null → เพิ่มยาใหม่
    editingMed = m ? m.name : null;
    $("med-modal-title").textContent = m ? "ตั้งค่ายา" : "เพิ่มยาใหม่";
    $("m-name").value = m ? m.name : ""; $("m-unit").value = m ? m.unit : ""; $("m-treats").value = m ? m.treats || "" : "";
    $("m-name").readOnly = $("m-unit").readOnly = !!m;     // ผูกกับล็อตและประวัติ เปลี่ยนไม่ได้
    $("m-min").value = m && typeof m.min === "number" ? m.min : "";
    var picked = (m && m.symptoms) || [], names = DB.symptoms.filter(function (s) { return !isOther(s); });
    picked.forEach(function (s) { if (names.indexOf(s) < 0) names.push(s); });
    $("m-symptoms").innerHTML = pickList(names, picked);
    $("m-err").textContent = "";
    show($("med-modal")); setTimeout(function () { $(m ? "m-min" : "m-name").focus(); }, 50);
  }
  function openMedAdd() { openMedForm(null); }
  function medSettings() { return { min: $("m-min").value.trim(), symptoms: pickedOf($("m-symptoms")) }; }
  function saveMed() {
    if (!editingMed) { saveMedAdd(); return; }
    var s = medSettings(), btn = $("m-save");
    btn.disabled = true; $("m-err").textContent = "กำลังบันทึก…";
    apiPost("updateMedicine", { name: editingMed, treats: $("m-treats").value.trim(), min: s.min, symptoms: s.symptoms }).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || "บันทึกไม่สำเร็จ");
      hide($("med-modal")); toast("บันทึกการตั้งค่า " + editingMed + " แล้ว");
      return refreshBootFresh().then(renderCurrentAdmin);
    }).catch(function (e) { $("m-err").textContent = e.message; }).then(function () { btn.disabled = false; });
  }
  function saveMedAdd() {
    var name = $("m-name").value.trim(), unit = $("m-unit").value.trim(), treats = $("m-treats").value.trim();
    if (!name || !unit) { $("m-err").textContent = "กรอกชื่อยาและหน่วยให้ครบ"; return; }
    var set = medSettings();
    hide($("med-modal"));
    showPin("เพิ่มยาใหม่", "ยืนยันการเพิ่ม “" + name + "” ด้วย PIN ผู้ดูแลระบบ", function (pin) {
      return apiPost("addMedicine", { name: name, unit: unit, treats: treats, min: set.min, symptoms: set.symptoms, adminPin: pin }).then(function (res) {
        if (!res || !res.ok) throw new Error((res && res.error) || "เพิ่มไม่สำเร็จ");
        toast("✅ เพิ่มยา “" + name + "” แล้ว");
        return refreshBootFresh().then(function () { adminLoad(true); });
      });
    });
  }
  function deleteMed(btn) {
    var name = btn.getAttribute("data-name");
    showPin("ลบรายการยา", "ยืนยันการลบ “" + name + "” ออกจากรายการยา ด้วย PIN ผู้ดูแลระบบ", function (pin) {
      return apiPost("deleteMedicine", { name: name, adminPin: pin }).then(function (res) {
        if (!res || !res.ok) throw new Error((res && res.error) || "ลบไม่สำเร็จ");
        toast("🗑 ลบยา “" + name + "” แล้ว");
        return refreshBootFresh().then(function () { adminLoad(true); });
      });
    });
  }
  function exportStockCSV() {
    var stock = adminData.stock.filter(function (s) { return !/ไม่จ่าย|ไม่ได้จ่าย/.test(s.name); });
    var rows = [];
    stock.forEach(function (s) { (s.lots || []).forEach(function (l) { rows.push([s.name, s.unit, l.qty, l.expiry ? fmtDay(l.expiry) : "", l.received ? fmtDate(l.received) : ""]); }); });
    if (!rows.length) { toast("ยังไม่มีข้อมูลสต๊อกให้ส่งออก"); return; }
    downloadCSV("mlcare_stock.csv", ["ชื่อยา", "หน่วย", "คงเหลือ(ล็อต)", "วันหมดอายุ", "รับเข้าเมื่อ"], rows);
  }

  /* ---------- PIN modal (ลบ/ล้างประวัติ) ---------- */
  var pinVerify = null;
  function showPin(title, text, verifyFn) {
    pinVerify = verifyFn;
    $("pin-title").textContent = title;
    $("pin-text").textContent = text || "กรอก PIN ผู้ดูแลระบบเพื่อดำเนินการ";
    $("pin-input").value = ""; $("pin-err").textContent = "";
    show($("pin-modal")); setTimeout(function () { $("pin-input").focus(); }, 50);
  }
  function closePin() { hide($("pin-modal")); pinVerify = null; }
  function submitPin() {
    var pin = $("pin-input").value.trim();
    if (!pin) { $("pin-err").textContent = "กรุณากรอก PIN"; return; }
    if (!pinVerify) return;
    var btn = $("pin-ok"); btn.disabled = true; $("pin-err").textContent = "กำลังตรวจสอบ…";
    pinVerify(pin).then(function () { btn.disabled = false; closePin(); })
      .catch(function (e) { btn.disabled = false; $("pin-err").textContent = e.message || "PIN ไม่ถูกต้อง"; $("pin-input").select(); });
  }
  function askDeleteRecord(code) {
    showPin("ลบรายการ " + code, "ยาที่จ่ายไปจะถูกคืนเข้าสต๊อก — กรอก PIN ผู้ดูแลระบบเพื่อยืนยัน", function (pin) {
      return storeDeleteRecord(code, pin).then(function (res) {
        toast("ลบรายการ " + code + " แล้ว" + (res && res.returned && res.returned.length ? " · คืนสต๊อก " + res.returned.join(", ") : "")); adminLoad(true);
      });
    });
  }
  /* แก้ไขรายการ (#5) */
  var editingCode = null;
  /* แพ้ยาในกล่องแก้ไข: บล็อกเด็ดขาดเหมือนหน้าพยาบาล */
  var editKey = "", editOldMeds = {};        // ชื่อยา -> จำนวนในบันทึกเดิม
  function editAllergy() { return allergies[editKey] || null; }
  function isEditAllergic(name) { var a = editAllergy(); return !!a && a.meds.indexOf(name) >= 0; }
  function showEditAllergy() {
    if ($("edit-modal").classList.contains("hidden")) return;
    var a = editAllergy(), box = $("edit-allergy");
    box.className = "allergy-box " + (hasAllergy(a) ? "has" : a ? "none" : "unknown");
    $("edit-allergy-text").innerHTML = hasAllergy(a) ? "<b>แพ้ยา:</b> " + esc(allergyText(a)) : a ? "ไม่แพ้ยา (สอบถามแล้ว)"
      : allergyReady ? "ยังไม่มีข้อมูลแพ้ยา" : "กำลังโหลดข้อมูลแพ้ยา…";
    var l = $("edit-med-list").querySelectorAll(".med-line");
    for (var i = 0; i < l.length; i++) editMedHint(l[i]);
  }
  function editMedHint(line) {
    var v = line.querySelector(".med-name").value, hint = line.querySelector(".med-hint");
    var bad = v !== "" && v !== "none" && isEditAllergic(DB.medicines[+v].name);
    hint.className = "med-hint" + (bad ? " danger" : "");
    hint.innerHTML = bad ? ic("warn") + "คนนี้แพ้ยานี้ — ห้ามจ่าย" : "";
  }
  function medTotals(meds) {
    var t = {}; meds.forEach(function (m) { t[m.name] = (t[m.name] || 0) + (parseInt(m.qty, 10) || 0); }); return t;
  }
  /* ยาที่แพ้ซึ่งเพิ่มเข้ามาใหม่หรือเพิ่มจำนวน — ของเดิมในบันทึกไม่นับ
     ไม่งั้นบันทึกที่จ่ายไปก่อนรู้ว่าแพ้จะแก้อะไรไม่ได้เลย */
  function editAllergyClash(meds) {
    var now = medTotals(meds);
    return Object.keys(now).filter(function (n) { return isEditAllergic(n) && (!(n in editOldMeds) || now[n] > editOldMeds[n]); });
  }
  /* แถวยาในกล่องแก้ไข — dropdown + จำนวน + ปุ่มลบ + เตือนแพ้ยา */
  function addEditMedLine(name, qty) {
    var wrap = document.createElement("div");
    wrap.className = "med-line";
    wrap.innerHTML =
      '<div class="m-name"><select class="inp med-name">' + medOptionsHTML() + '</select></div>' +
      '<div class="m-qty"><input class="inp med-qty" type="number" min="1" placeholder="จำนวน"><span class="unit-chip med-unit">หน่วย</span></div>' +
      '<button type="button" class="m-del" title="ลบ" aria-label="ลบรายการยา">✕</button><div class="med-hint"></div>';
    var sel = wrap.querySelector(".med-name"), unitEl = wrap.querySelector(".med-unit"), qtyEl = wrap.querySelector(".med-qty");
    function sync() {
      var idx = sel.value;
      editMedHint(wrap);
      if (idx === "none") { unitEl.textContent = "-"; qtyEl.value = ""; qtyEl.disabled = true; return; }
      qtyEl.disabled = false;
      unitEl.textContent = idx === "" ? "หน่วย" : DB.medicines[+idx].unit;
    }
    if (name) {
      if (/ไม่จ่าย|ไม่ได้จ่าย/.test(name)) sel.value = "none";
      else for (var i = 0; i < DB.medicines.length; i++) if (DB.medicines[i].name === name) { sel.value = i; break; }
    }
    sync();
    if (qty && sel.value !== "none") qtyEl.value = qty;
    sel.addEventListener("change", sync);
    wrap.querySelector(".m-del").addEventListener("click", function () { wrap.remove(); });
    $("edit-med-list").appendChild(wrap);
  }
  function collectEditMeds() {
    var lines = $("edit-med-list").querySelectorAll(".med-line"), meds = [];
    for (var i = 0; i < lines.length; i++) {
      var idx = lines[i].querySelector(".med-name").value; if (idx === "") continue;
      if (idx === "none") { meds.push({ name: "ไม่จ่ายยา", unit: "-", qty: "-" }); continue; }
      var med = DB.medicines[+idx], q = lines[i].querySelector(".med-qty").value.trim();
      meds.push({ name: med.name, unit: med.unit, qty: q });
    }
    return meds;
  }
  function openEdit(code) {
    var r = null, list = adminData.records;
    for (var i = 0; i < list.length; i++) if (list[i].code === code) { r = list[i]; break; }
    if (!r) return;
    editingCode = code;
    editKey = personKey({ id: r.empId, firstName: r.empName, department: r.department });
    editOldMeds = medTotals(recMeds(r));
    buildSymptomOptions($("edit-symptom"));
    var sel = $("edit-symptom"), other = $("edit-symptom-other"), sym = r.symptom || "";
    if (isOther(sym)) {
      var ov = "อื่น ๆ";
      for (var k = 0; k < sel.options.length; k++) if (isOther(sel.options[k].value)) { ov = sel.options[k].value; break; }
      sel.value = ov;
      other.value = sym.indexOf(":") >= 0 ? sym.slice(sym.indexOf(":") + 1).trim() : "";
      show(other);
    } else {
      var found = false;
      for (var j = 0; j < sel.options.length; j++) if (sel.options[j].value === sym) found = true;
      if (!found && sym) { var o = document.createElement("option"); o.value = sym; o.textContent = sym; sel.appendChild(o); }
      sel.value = sym; hide(other); other.value = "";
    }
    $("edit-med-list").innerHTML = "";
    var oldMeds = recMeds(r);
    if (oldMeds.length) oldMeds.forEach(function (m) { addEditMedLine(m.name, m.qty); });
    else addEditMedLine();
    $("edit-note").value = r.note || "";
    $("edit-pin").value = ""; $("edit-err").textContent = "";
    $("edit-code").textContent = code;
    show($("edit-modal"));
    if (USE_API) { show($("edit-allergy")); showEditAllergy(); loadAllergies().then(showEditAllergy); } else hide($("edit-allergy"));
  }
  function saveEdit() {
    var sel = $("edit-symptom"), sym = sel.value;
    if (!sym) { $("edit-err").textContent = "กรุณาเลือกอาการ"; return; }
    if (isOther(sym)) { var o = $("edit-symptom-other").value.trim(); if (!o) { $("edit-err").textContent = "กรุณาระบุอาการ"; return; } sym = sym + ": " + o; }
    var meds = collectEditMeds();
    if (!meds.length) { $("edit-err").textContent = "กรุณาเลือกยาอย่างน้อย 1 รายการ (หรือเลือก “ไม่จ่ายยา”)"; return; }
    for (var mi = 0; mi < meds.length; mi++) {
      if (meds[mi].qty === "-") continue;                       // ไม่จ่ายยา
      var q = parseInt(meds[mi].qty, 10);
      if (isNaN(q) || q <= 0) { $("edit-err").textContent = "กรุณากรอกจำนวนของ “" + meds[mi].name + "” ให้ถูกต้อง"; return; }
    }
    var pin = $("edit-pin").value.trim(); if (!pin) { $("edit-err").textContent = "กรุณากรอก PIN"; return; }
    var btn = $("edit-ok");
    if (USE_API && !allergyReady) {          // ยังตรวจแพ้ยาไม่ได้ = ยังไม่ให้บันทึก
      btn.disabled = true; $("edit-err").textContent = "กำลังโหลดข้อมูลแพ้ยา…";
      loadAllergies().then(function () {
        btn.disabled = false;
        if (allergyReady) saveEdit(); else $("edit-err").textContent = "โหลดข้อมูลแพ้ยาไม่ได้ จึงยังบันทึกไม่ได้ กรุณากดบันทึกอีกครั้ง";
      });
      return;
    }
    var clash = USE_API ? editAllergyClash(meds) : [];
    if (clash.length) {
      $("edit-err").textContent = "คนนี้แพ้ยา: " + clash.join(", ");
      var note = editAllergy().note;
      showAlert("หยุด! คนนี้แพ้ยาที่เลือก", "• " + clash.join("\n• ") + (note ? "\n\nรายละเอียด: " + note : "") +
        "\n\nเพิ่มยานี้หรือเพิ่มจำนวนในบันทึกไม่ได้ กรุณาเลือกยาตัวอื่น\nถ้าข้อมูลแพ้ยาไม่ถูกต้อง ให้พยาบาลแก้ที่แถบแพ้ยาในหน้าบันทึกก่อน");
      return;
    }
    btn.disabled = true; $("edit-err").textContent = "กำลังบันทึก…";
    storeUpdateRecord(editingCode, { symptom: sym, note: $("edit-note").value.trim(), meds: meds, pin: pin }).then(function () {
      btn.disabled = false; hide($("edit-modal")); toast("แก้ไขรายการ " + editingCode + " แล้ว"); adminLoad(true);
    }).catch(function (e) { btn.disabled = false; $("edit-err").textContent = e.message || "แก้ไขไม่สำเร็จ"; });
  }

  function askClearRecords() {
    if (!adminData.records.length) { toast("ยังไม่มีข้อมูลให้ล้าง"); return; }
    showPin("ล้างประวัติทั้งหมด", "⚠ ลบบันทึกทั้งหมดถาวร (" + adminData.records.length + " รายการ)! กรอก PIN เพื่อยืนยัน", function (pin) {
      return storeClearRecords(pin).then(function (res) { toast("ล้างประวัติแล้ว (" + (res.cleared != null ? res.cleared : "") + " รายการ)"); adminLoad(true); });
    });
  }

  /* ---------- จัดการบัญชีผู้ใช้ (แอดมิน) ---------- */
  var editingUserBadge = null;
  function roleLabel(r) { return /admin/i.test(r) ? "ผู้ดูแลระบบ" : "พยาบาล"; }
  function renderUsers() {
    var body = $("users-body");
    body.innerHTML = DB.nurses.map(function (u) {
      var isMe = currentNurse && u.badge === currentNurse.badge;
      var admin = /admin/i.test(u.role);
      return "<tr><td>" + esc(u.name) + (isMe ? " <span class='role-tag role-me'>คุณ</span>" : "") + "</td>" +
        "<td>" + esc(u.badge) + "</td>" +
        "<td><span class='pin-mask' title='ดู PIN เดิมไม่ได้ — ตั้งใหม่ได้ที่ปุ่มแก้ไข'>••••</span></td>" +
        "<td><span class='role-tag " + (admin ? "role-admin" : "role-nurse") + "'>" + esc(roleLabel(u.role)) + "</span></td>" +
        "<td class='row-actions'><button class='btn-edit-row u-edit' data-badge='" + esc(u.badge) + "' title='แก้ไข' aria-label='แก้ไขบัญชี " + esc(u.name) + "'>" + ic("edit") + "</button>" +
        (isMe ? "" : "<button class='btn-del-row u-del' data-badge='" + esc(u.badge) + "' title='ลบ' aria-label='ลบบัญชี " + esc(u.name) + "'>" + ic("trash") + "</button>") + "</td></tr>";
    }).join('') || "<tr><td colspan='5' class='empty'>ไม่มีบัญชี</td></tr>";
  }
  function reloadUsers() {
    if (!USE_API) { renderUsers(); return Promise.resolve(); }
    $("users-body").innerHTML = "<tr><td colspan='5' class='empty'>กำลังโหลดจากฐานข้อมูล…</td></tr>";
    return apiGet("users").then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || "โหลดไม่สำเร็จ");
      DB.nurses = res.users;
      renderUsers();
    }).catch(function (e) {
      $("users-body").innerHTML = "<tr><td colspan='5' class='empty'>โหลดไม่สำเร็จ: " + esc(e.message) + "</td></tr>";
    });
  }
  function apiUser(action, d) {
    if (!USE_API) return Promise.reject(new Error("ต้องเชื่อมฐานข้อมูลก่อน"));
    return apiPost(action, d).then(function (r) { if (!r || !r.ok) throw new Error((r && r.error) || "ไม่สำเร็จ"); return r; });
  }
  function openUserModal(mode, badge) {
    editingUserBadge = mode === "edit" ? badge : null;
    $("user-modal-title").textContent = mode === "edit" ? "แก้ไขบัญชี" : "เพิ่มบัญชี";
    $("u-err").textContent = "";
    if (mode === "edit") {
      var u = null; DB.nurses.forEach(function (x) { if (x.badge === badge) u = x; });
      if (!u) return;
      $("u-name").value = u.name; $("u-badge").value = u.badge; $("u-pin").value = "";
      $("u-role").value = /admin/i.test(u.role) ? "Adminstrator" : "recoder";
      $("u-pin-label").textContent = "PIN (เว้นว่าง = ไม่เปลี่ยน)";
    } else {
      $("u-name").value = ""; $("u-badge").value = ""; $("u-pin").value = ""; $("u-role").value = "recoder";
      $("u-pin-label").textContent = "PIN (อย่างน้อย 4 หลัก)";
    }
    show($("user-modal")); setTimeout(function () { $("u-name").focus(); }, 50);
  }
  function saveUser() {
    var name = $("u-name").value.trim(), badge = $("u-badge").value.trim(), pin = $("u-pin").value.trim(), role = $("u-role").value;
    if (!name || !badge) { $("u-err").textContent = "กรุณากรอกชื่อ และ Badge ID"; return; }
    var btn = $("u-save"); btn.disabled = true; $("u-err").textContent = "กำลังบันทึก…";
    var p;
    if (editingUserBadge) {
      p = apiUser("updateUser", { badge: editingUserBadge, name: name, newBadge: badge, pin: pin, role: role });
    } else {
      if (!/^\d{4,}$/.test(pin)) { btn.disabled = false; $("u-err").textContent = "PIN ต้องเป็นตัวเลขอย่างน้อย 4 หลัก"; return; }
      p = apiUser("addUser", { name: name, badge: badge, pin: pin, role: role });
    }
    p.then(function () { btn.disabled = false; hide($("user-modal")); toast(editingUserBadge ? "แก้ไขบัญชีแล้ว" : "เพิ่มบัญชีแล้ว"); reloadUsers(); })
      .catch(function (e) { btn.disabled = false; $("u-err").textContent = e.message || "บันทึกไม่สำเร็จ"; });
  }
  function askDeleteUser(badge) {
    if (currentNurse && badge === currentNurse.badge) { toast("ลบบัญชีของตัวเองไม่ได้"); return; }
    var u = null; DB.nurses.forEach(function (x) { if (x.badge === badge) u = x; });
    if (!window.confirm("ยืนยันลบบัญชี “" + (u ? u.name : badge) + "” ?")) return;
    apiUser("deleteUser", { badge: badge })
      .then(function () { toast("ลบบัญชีแล้ว"); reloadUsers(); })
      .catch(function (e) { toast("ลบไม่สำเร็จ: " + e.message); });
  }

  /* ---------- แท็บ ---------- */
  var PANELS = ["record", "log", "nstock", "search-name", "search-dept", "dashboard", "ahistory", "analytics", "stock", "users"];
  var ADMIN_TABS = { dashboard: 1, ahistory: 1, analytics: 1, stock: 1 };
  function switchTab(name) {
    try { localStorage.setItem(LS_TAB, name); } catch (e) {}   // จำหน้าเดิมไว้ (F5 ไม่หลุด)
    PANELS.forEach(function (p) { var el = $("tab-" + p); if (el) el.classList.toggle("hidden", p !== name); });
    var tabs = document.querySelectorAll(".tab[data-tab], .menu-item[data-tab]");
    for (var i = 0; i < tabs.length; i++) tabs[i].classList.toggle("active", tabs[i].dataset.tab === name);
    var more = $("btn-more"); if (more) more.classList.toggle("active", name.indexOf("search") === 0);
    hide($("more-menu"));
    if (name === "log") refreshLog();
    if (name === "search-dept") populateDepts();
    if (name === "users") reloadUsers();
    if (name === "nstock") renderNurseStock();
    if (ADMIN_TABS[name]) adminLoad();
  }
  function toggleMore(e) { e.stopPropagation(); $("more-menu").classList.toggle("hidden"); }

  /* ---------- init ---------- */
  /* นาฬิกาวันที่/เวลาให้บริการ (ล็อก อัตโนมัติตามเวลาจริง) */
  function tickClock() {
    var d = new Date(), p = function (n) { return String(n).padStart(2, "0"); };
    var sd = $("svc-date"), st = $("svc-time");
    if (sd) sd.value = p(d.getDate()) + "/" + p(d.getMonth() + 1) + "/" + d.getFullYear();   // ค.ศ.
    if (st) st.value = p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
  }

  /* ---------- Accessibility ---------- */
  function closeTopModal() {
    if (!$("code-modal").classList.contains("hidden")) { closeModal(); return true; }
    if (!$("warn-modal").classList.contains("hidden")) { closeWarn(false); return true; }
    if (!$("pin-modal").classList.contains("hidden")) { closePin(); return true; }
    var open = document.querySelectorAll(".modal-overlay:not(.hidden)");
    if (open.length) { for (var i = 0; i < open.length; i++) open[i].classList.add("hidden"); return true; }
    hide($("more-menu")); return false;
  }
  function setupA11y() {
    document.querySelectorAll(".modal-overlay > .modal").forEach(function (m) {
      m.setAttribute("role", "dialog"); m.setAttribute("aria-modal", "true");
      var h = m.querySelector("h3"); if (h) m.setAttribute("aria-label", h.textContent.trim());
    });
    var am = $("alert-modal") && $("alert-modal").querySelector(".modal");
    if (am) am.setAttribute("role", "alertdialog");
    document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeTopModal(); });
  }

  /* ---------- Auto-logout (ไม่มีการใช้งาน) ---------- */
  var idleTimer = null, IDLE_MS = 15 * 60 * 1000;
  function resetIdle() {
    if (!currentNurse) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(function () {
      if (currentNurse) { logout(); showAlert("ออกจากระบบอัตโนมัติ", "ไม่มีการใช้งานเกิน 15 นาที ระบบออกจากระบบเพื่อความปลอดภัย กรุณาเข้าสู่ระบบใหม่"); }
    }, IDLE_MS);
  }

  function setConnBadge() {
    var f = document.querySelector(".app-footer");
    if (!f) return;
    var yr = new Date().getFullYear();
    var status = USE_API
      ? "<span style='color:#1f9d74'>● เชื่อมฐานข้อมูล Google Sheets</span>"
      : "<span style='color:#c07a2a'>● โหมดออฟไลน์ (localStorage)</span>";
    f.innerHTML = "© " + yr + " MLCare Medical Room System &nbsp;·&nbsp; " + status +
      "<div class='footer-org'>โรงงาน น้ำตาลมิตรลาว จำกัด</div>";
  }

  function init() {
    $("login-form").addEventListener("submit", doLogin);
    $("btn-logout").addEventListener("click", logout);
    $("btn-settings").addEventListener("click", openSettings);
    $("pinchg-cancel").addEventListener("click", function () { hide($("pinchg-modal")); });
    $("pinchg-ok").addEventListener("click", savePinChange);
    $("pinchg-new2").addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); savePinChange(); } });
    $("pinchg-modal").addEventListener("click", function (e) { if (e.target === $("pinchg-modal")) hide($("pinchg-modal")); });
    $("btn-select-emp").addEventListener("click", selectEmployee);
    var emodeBtns = document.querySelectorAll(".emode-btn");
    for (var mi = 0; mi < emodeBtns.length; mi++) emodeBtns[mi].addEventListener("click", function () { setEmpMode(this.dataset.mode); });
    var smodeBtns = document.querySelectorAll(".smode-btn");
    for (var si = 0; si < smodeBtns.length; si++) smodeBtns[si].addEventListener("click", function () { setSymptomMode(this.dataset.smode); });
    $("c-confirm").addEventListener("click", confirmContractor);
    $("c-clear").addEventListener("click", clearContractor);
    ["c-first", "c-last", "c-age", "c-company"].forEach(function (id) {
      $(id).addEventListener("input", function () { if (empMode === "contractor" && currentEmp) { currentEmp = null; hide($("contractor-box")); hide($("history-card")); showAllergy(); } });
    });
    setupSuggest();   // ต้องมาก่อน listener ด้านล่าง — Enter บนรายชื่อ = เลือกคนนั้น
    $("emp-search").addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); selectEmployee(); } });
    $("btn-add-med").addEventListener("click", function () { addMedLine(); });
    $("record-form").addEventListener("submit", submitRecord);
    $("btn-reset").addEventListener("click", resetForm);
    $("btn-ok").addEventListener("click", closeModal);
    $("btn-copy").addEventListener("click", copyCode);
    $("code-modal").addEventListener("click", function (e) { if (e.target === $("code-modal")) closeModal(); });
    $("alert-ok").addEventListener("click", function () { hide($("alert-modal")); });
    $("nstock-refresh").addEventListener("click", renderNurseStock);
    $("alert-modal").addEventListener("click", function (e) { if (e.target === $("alert-modal")) hide($("alert-modal")); });
    $("warn-cancel").addEventListener("click", function () { closeWarn(false); });
    $("warn-proceed").addEventListener("click", function () { closeWarn(true); });
    $("warn-modal").addEventListener("click", function (e) { if (e.target === $("warn-modal")) closeWarn(false); });
    var tabs = document.querySelectorAll(".tab[data-tab], .menu-item[data-tab]");
    for (var i = 0; i < tabs.length; i++) tabs[i].addEventListener("click", function () { switchTab(this.dataset.tab); });
    document.addEventListener("click", function (e) {
      var b = e.target.closest(".btn-back[data-goto]"); if (b) switchTab(b.getAttribute("data-goto"));
    });
    $("log-search").addEventListener("input", function () { renderLogList(this.value); });
    $("log-scroll").addEventListener("scroll", function () {
      if (this.scrollTop + this.clientHeight >= this.scrollHeight - 80) logAppend();   // ใกล้ท้ายตาราง → โหลดอีก 20
    });
    $("btn-export").addEventListener("click", function () { exportCSV(); });

    // Admin
    $("dash-refresh").addEventListener("click", function () { adminLoad(true); });
    initDashboard();
    $("an-refresh").addEventListener("click", function () { adminLoad(true); });
    $("an-period").addEventListener("change", renderAnalytics);
    $("stock-refresh").addEventListener("click", function () { adminLoad(true); });
    $("stock-export").addEventListener("click", exportStockCSV);
    // จัดการบัญชี
    $("user-add").addEventListener("click", function () { openUserModal("add"); });
    $("u-cancel").addEventListener("click", function () { hide($("user-modal")); });
    $("u-save").addEventListener("click", saveUser);
    $("user-modal").addEventListener("click", function (e) { if (e.target === $("user-modal")) hide($("user-modal")); });
    $("users-body").addEventListener("click", function (e) {
      var ed = e.target.closest(".u-edit"); if (ed) { openUserModal("edit", ed.getAttribute("data-badge")); return; }
      var dl = e.target.closest(".u-del"); if (dl) askDeleteUser(dl.getAttribute("data-badge"));
    });
    $("ah-search").addEventListener("input", function () { renderAdminHistory(this.value); });
    $("ah-from").addEventListener("change", function () { renderAdminHistory($("ah-search").value); });
    $("ah-to").addEventListener("change", function () { renderAdminHistory($("ah-search").value); });
    $("ah-export").addEventListener("click", function () { exportCSV(adminData.records); });
    $("dash-report").addEventListener("click", printReport);
    $("btn-print-slip").addEventListener("click", printSlip);
    $("stock-body").addEventListener("click", function (e) {
      var b = e.target.closest(".btn-add-stock"); if (b) { addStockFromBtn(b); return; }
      var a = e.target.closest(".btn-adjust"); if (a) { openAdjust(a); return; }
      var st = e.target.closest(".btn-setmed"); if (st) { openMedForm(medByName(st.getAttribute("data-name"))); return; }
      var d = e.target.closest(".btn-delmed"); if (d) deleteMed(d);
    });
    $("med-add").addEventListener("click", openMedAdd);
    $("m-save").addEventListener("click", saveMed);
    $("allergy-edit").addEventListener("click", openAllergy);
    $("al-save").addEventListener("click", function () { saveAllergy(false); });
    $("al-none").addEventListener("click", function () { saveAllergy(true); });
    $("al-cancel").addEventListener("click", function () { hide($("allergy-modal")); });
    $("m-cancel").addEventListener("click", function () { hide($("med-modal")); });
    $("adj-save").addEventListener("click", saveAdjust);
    $("adj-cancel").addEventListener("click", function () { hide($("adjust-modal")); });
    $("adj-qty").addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); saveAdjust(); } });
    $("stock-body").addEventListener("keydown", function (e) {
      if (e.key === "Enter") { var inp = e.target.closest(".stock-in"); if (inp) { e.preventDefault(); var b = inp.parentNode.querySelector(".btn-add-stock"); if (b) addStockFromBtn(b); } }
    });
    $("tab-dashboard").addEventListener("click", function (e) {
      var b = e.target.closest(".ov-foot[data-goto]"); if (b) switchTab(b.getAttribute("data-goto"));
    });
    // ลบ/ล้างประวัติ (ต้องใส่ PIN)
    $("ah-clear").addEventListener("click", askClearRecords);
    $("ah-body").addEventListener("click", function (e) {
      var d = e.target.closest(".btn-del-row"); if (d) { askDeleteRecord(d.getAttribute("data-code")); return; }
      var ed = e.target.closest(".btn-edit-row"); if (ed) openEdit(ed.getAttribute("data-code"));
    });
    $("edit-cancel").addEventListener("click", function () { hide($("edit-modal")); });
    $("edit-med-add").addEventListener("click", function () { addEditMedLine(); });
    $("edit-ok").addEventListener("click", saveEdit);
    $("edit-symptom").addEventListener("change", function () {
      if (isOther(this.value)) show($("edit-symptom-other")); else { hide($("edit-symptom-other")); $("edit-symptom-other").value = ""; }
    });
    $("edit-modal").addEventListener("click", function (e) { if (e.target === $("edit-modal")) hide($("edit-modal")); });
    $("pin-cancel").addEventListener("click", closePin);
    $("pin-ok").addEventListener("click", submitPin);
    $("pin-input").addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); submitPin(); } });
    $("pin-modal").addEventListener("click", function (e) { if (e.target === $("pin-modal")) closePin(); });

    // เมนูค้นหา (ซ่อน/แสดง)
    $("btn-more").addEventListener("click", toggleMore);
    document.addEventListener("click", function (e) {
      if (!e.target.closest(".nav-more")) hide($("more-menu"));
    });
    // ช่องค้นหา
    $("search-name-input").addEventListener("input", searchByName);
    $("search-dept-select").addEventListener("change", searchByDept);
    // ปุ่ม "เลือก" ในตารางผลค้นหา (event delegation)
    ["search-name-results", "search-dept-results"].forEach(function (id) {
      $(id).addEventListener("click", function (e) {
        var b = e.target.closest(".btn-pick"); if (b) pickEmployee(b.getAttribute("data-id"));
      });
    });

    $("symptom").addEventListener("change", onSymptomChange);

    setupA11y();
    ["click", "keydown", "mousemove", "touchstart"].forEach(function (ev) { document.addEventListener(ev, resetIdle, true); });
    try { localStorage.removeItem("mlcare_boot"); } catch (e) {}   // ของรุ่นเก่า มี PIN ติดอยู่
    setConnBadge();
    tickClock(); setInterval(tickClock, 1000);
    updateQueueBadge();
    window.addEventListener("online", syncQueue);
    setInterval(syncQueue, 30000);
    populateSymptoms();

    // คืน session ทันที (ไม่ต้องรอโหลดฐานข้อมูล) — กันเด้งออกหน้า login ตอนรีเฟรช
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(LS_SESSION)); } catch (e) {}
    if (USE_API && saved && !saved.s) { localStorage.removeItem(LS_SESSION); saved = null; }   // session รุ่นเก่า ต้อง login ใหม่
    if (saved && saved.code) {
      if (USE_API) loadBootCache();   // แสดงข้อมูลจาก cache ทันที แล้วค่อยอัปเดตสดเบื้องหลัง
      startSession(saved); loadData();
    }
  }
  /* โหลดฐานข้อมูลจริงเบื้องหลัง แล้วอัปเดต dropdown/ข้อมูลให้เป็นตัวล่าสุด (เรียกหลัง login) */
  function loadData() {
    populateSymptoms();
    bootstrapData().catch(function (e) {
      if (USE_API && currentNurse) toast("เชื่อมฐานข้อมูลไม่สำเร็จ ใช้ข้อมูลออฟไลน์ชั่วคราว: " + e.message);
    }).then(function () {
      if (!currentNurse) return;
      populateSymptoms();
      // ถ้าเป็นพยาบาลและยังไม่ได้กรอกอะไร → สร้างฟอร์มใหม่ด้วยข้อมูลสด
      if (!isAdminRole(currentNurse.role) && !currentEmp && !$("symptom").value) resetForm();
      syncQueue();   // ส่งคิวออฟไลน์ที่ค้างอยู่
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
