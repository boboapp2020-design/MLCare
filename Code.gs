/**************************************************************
 * MLCare - Google Apps Script backend (Web App)
 * ผูกกับ Google Sheet ที่เก็บข้อมูล (Extensions > Apps Script)
 *
 * แท็บที่ใช้:
 *   User      : ชื่อ | รหัสส่วนตัว | Pin | ประเภท user
 *   พนักงาน    : รหัสพนักงาน | คำนำหน้า | ชื่อ | นามสกุล | ชื่ออังกฤษ |
 *               ตำแหน่ง | ด้าน | ฝ่าย | แผนก | กลุ่มพนักงาน | วันเกิด | อายุ
 *   ประเภทยา   : ชื่อยา | หน่วย | อาการที่รักษา
 *   อาการ      : อาการ / สาเหตุ
 *   บันทึก     : (สร้างอัตโนมัติ) เก็บผลการบันทึกการใช้บริการ
 *
 * Deploy: Deploy > New deployment > Web app
 *   - Execute as: Me
 *   - Who has access: Anyone
 *   นำ URL ที่ได้ (.../exec) ไปวางใน config.js -> API_URL
 **************************************************************/

var SS = SpreadsheetApp.getActive();

/* รหัสของหน้าเว็บรุ่นเก่า (ก่อนมีระบบบัตรผ่าน) — ใช้ได้เฉพาะช่วงเปลี่ยนรุ่น
   ปิดเองถาวรทันทีที่มีคน login ด้วยหน้าเว็บรุ่นใหม่สำเร็จครั้งแรก */
var LEGACY_TOKEN = 'mlcare2026key';

var RECORDS_SHEET = 'บันทึก';
var RECORD_HEADERS = ['โค้ด','วันที่-เวลา','รหัสพยาบาล','ชื่อพยาบาล','รหัสพนักงาน',
  'ชื่อ-สกุล','เพศ','อายุ','ตำแหน่ง','ด้าน','ฝ่าย','แผนก','กลุ่ม',
  'อาการ','ยาที่เบิก','หมายเหตุ','สถานะ'];

/* ============================================================
   บัตรผ่าน (session)
   - login ตรวจ Badge + PIN ที่นี่ที่เดียว แล้วออกบัตรที่เซ็นด้วยกุญแจลับ
     กุญแจสุ่มเองครั้งแรก เก็บใน Script Properties ไม่อยู่ในโค้ด
   - ทุกคำขอต้องแนบบัตร (ยกเว้น ping / login)
   - เปลี่ยน PIN / เปลี่ยนสิทธิ์ / ลบบัญชี = บัตรเก่าใช้ไม่ได้
   ============================================================ */
var SESSION_HOURS = 12;
var MAX_FAILS = 5, FAIL_LOCK_SEC = 300;    // ใส่ PIN ผิดครบ 5 ครั้ง พัก 5 นาที
var AUTH_CACHE_KEY = 'auth_v1';
var CUR = null;                            // ผู้ใช้ของคำขอนี้ { badge, name, role, code, admin }

/* พยาบาลทำได้เท่านี้ — นอกเหนือจากนี้ต้องเป็นผู้ดูแลระบบ */
var NURSE_ACTIONS = { whoami: 1, bootstrap: 1, records: 1, history: 1, stock: 1, allergies: 1,
  addRecord: 1, setAllergy: 1, changePin: 1 };

function sessionSecret() {
  var props = PropertiesService.getScriptProperties(), k = props.getProperty('SESSION_SECRET');
  if (k) return k;
  var lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    k = props.getProperty('SESSION_SECRET');
    if (!k) { k = Utilities.getUuid() + Utilities.getUuid(); props.setProperty('SESSION_SECRET', k); }
    return k;
  } finally { lock.releaseLock(); }
}
function hmac(text) {
  return Utilities.base64EncodeWebSafe(
    Utilities.computeHmacSha256Signature(text, sessionSecret(), Utilities.Charset.UTF_8)).replace(/=+$/, '');
}
function normId(v) { return S(v).toLowerCase().replace(/\s+/g, ' '); }
function pinPrint(u) { return hmac('pin|' + u.badge + '|' + u.pin + '|' + u.role).slice(0, 16); }
function publicUser(u) { return { name: u.name, badge: u.badge, role: u.role, code: u.code }; }

/* รายชื่อบัญชีสำหรับตรวจบัตร (ไม่มี PIN — มีแค่ลายนิ้วมือ) แคช 5 นาที */
function authUsers() {
  var cache = CacheService.getScriptCache(), c = cache.get(AUTH_CACHE_KEY);
  if (c) { try { return JSON.parse(c); } catch (e) {} }
  var list = parseUsers().map(function (u) { var p = publicUser(u); p.f = pinPrint(u); return p; });
  try { cache.put(AUTH_CACHE_KEY, JSON.stringify(list), 300); } catch (e) {}
  return list;
}
function issueSession(u) {
  var body = Utilities.base64EncodeWebSafe(
    JSON.stringify({ b: u.badge, f: pinPrint(u), e: Date.now() + SESSION_HOURS * 3600000 }), Utilities.Charset.UTF_8).replace(/=+$/, '');
  return body + '.' + hmac('session|' + body);
}
/* คืนผู้ใช้ถ้าบัตรถูกต้อง ไม่งั้น null */
function readSession(s) {
  var parts = String(s || '').split('.');
  if (parts.length !== 2 || hmac('session|' + parts[0]) !== parts[1]) return null;
  var d;
  try {
    var b64 = parts[0]; while (b64.length % 4) b64 += '=';
    d = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(b64)).getDataAsString('UTF-8'));
  } catch (e) { return null; }
  if (!(d.e > Date.now())) return null;
  var list = authUsers();
  for (var i = 0; i < list.length; i++) {
    if (list[i].badge === d.b && list[i].f === d.f) {
      var u = publicUser(list[i]); u.admin = /admin/i.test(u.role); u.exp = d.e; return u;
    }
  }
  return null;
}
function login(p) {
  var badge = normId(p.badge), pin = normId(p.pin);
  if (!badge || !pin) return { ok: false, error: 'กรุณากรอก Badge ID และ Pin' };
  var wait = tooManyFails(badge); if (wait) return wait;
  var users = parseUsers();
  for (var i = 0; i < users.length; i++) {
    var u = users[i];
    if (u.pin && normId(u.badge) === badge && normId(u.pin) === pin) {
      clearFails(badge);
      var s = issueSession(u);
      closeLegacy();
      return { ok: true, s: s, user: publicUser(u), exp: Date.now() + SESSION_HOURS * 3600000 };
    }
  }
  addFail(badge);
  return { ok: false, error: 'Badge ID หรือ Pin ไม่ถูกต้อง' };
}
function failKey(badge) { return 'fail_' + hmac('fail|' + badge).slice(0, 24); }
function tooManyFails(badge) {
  var n = Number(CacheService.getScriptCache().get(failKey(normId(badge)))) || 0;
  return n >= MAX_FAILS ? { ok: false, error: 'ใส่ PIN ผิดหลายครั้ง กรุณารอ 5 นาทีแล้วลองใหม่' } : null;
}
function addFail(badge) {
  var c = CacheService.getScriptCache(), k = failKey(normId(badge));
  c.put(k, String((Number(c.get(k)) || 0) + 1), FAIL_LOCK_SEC);
}
function clearFails(badge) { CacheService.getScriptCache().remove(failKey(normId(badge))); }

/* ---- ช่วงเปลี่ยนรุ่น ---- */
function legacyOpen() { return PropertiesService.getScriptProperties().getProperty('LEGACY_CLOSED') !== '1'; }
function closeLegacy() { if (legacyOpen()) PropertiesService.getScriptProperties().setProperty('LEGACY_CLOSED', '1'); }
/* ฉุกเฉินเท่านั้น: กด Run ฟังก์ชันนี้ในหน้า Apps Script ถ้าต้องถอยกลับไปใช้หน้าเว็บรุ่นเก่า */
function reopenLegacy() { PropertiesService.getScriptProperties().deleteProperty('LEGACY_CLOSED'); }
/* ฉุกเฉินเท่านั้น: ให้ทุกคนต้อง login ใหม่ทันที */
function signOutEveryone() { PropertiesService.getScriptProperties().deleteProperty('SESSION_SECRET'); CacheService.getScriptCache().remove(AUTH_CACHE_KEY); }

function needLogin() { return json({ ok: false, auth: true, error: 'กรุณาเข้าสู่ระบบใหม่' }); }

/* ---------- Router ---------- */
/* GET เหลือไว้ให้ ping กับหน้าเว็บรุ่นเก่าเท่านั้น — รุ่นใหม่ใช้ POST ทั้งหมด บัตรจะได้ไม่ค้างใน URL */
function doGet(e) {
  var q = (e && e.parameter) || {}, action = q.action || 'bootstrap';
  if (action === 'ping') return json({ ok: true, auth: 1, legacy: legacyOpen(), time: new Date().toISOString() });
  if (q.token !== LEGACY_TOKEN || !legacyOpen()) return needLogin();
  if (action === 'records') return json({ ok: true, records: recordsCached() });
  if (action === 'history') return json({ ok: true, records: historyCached(q.empId) });
  if (action === 'stock')   return json({ ok: true, stock: stockCached() });
  if (action === 'movements') return json({ ok: true, movements: movementsCached() });
  return json(bootstrapCached(q.fresh));
}

/* คำสั่งอ่านของรุ่นใหม่ (คืน null ถ้าไม่ใช่คำสั่งอ่าน) */
function readAction(a, p) {
  if (a === 'whoami')    return { ok: true, user: publicUser(CUR), admin: CUR.admin, exp: CUR.exp };
  if (a === 'records')   return { ok: true, records: recordsCached(p.fresh) };
  if (a === 'history')   return { ok: true, records: historyCached(p.empId, p.name, p.company) };
  if (a === 'stock')     return { ok: true, stock: stockCached(p.fresh) };
  if (a === 'movements') return { ok: true, movements: movementsCached(p.fresh) };
  if (a === 'allergies') return { ok: true, allergies: getAllergies() };
  if (a === 'users')     return { ok: true, users: parseUsers().map(publicUser) };   // ไม่ส่ง PIN ออกไปเด็ดขาด
  if (a === 'bootstrap') {
    var b = bootstrapCached(p.fresh);
    return { ok: true, employees: b.employees, medicines: b.medicines, symptoms: b.symptoms };
  }
  return null;
}

/* การเขียนแต่ละแบบกระทบ cache ตัวไหนบ้าง — ล้างเฉพาะที่จำเป็น
   (เป็นฟังก์ชัน ไม่ใช่ตัวแปร เพราะ key ประกาศไว้ด้านล่างของไฟล์ —
    ถ้าอ่านตอนโหลดสคริปต์จะได้ undefined และ cache จะไม่ถูกล้างเลย) */
function cacheImpact(action) {
  var R = REC_CACHE_KEY, K = STK_CACHE_KEY, M = MOV_CACHE_KEY;
  return {
    addRecord:      [R, K, M],   // บันทึก + ตัดสต๊อก
    updateRecord:   [R, K, M],   // อาจแก้ยา → กระทบสต๊อก
    deleteRecord:   [R, K, M],   // คืนยาเข้าสต๊อก
    clearRecords:   [R],
    addStock:       [K, M],
    adjustStock:    [K, M],
    clearStock:     [K, M],
    clearMovements: [M],
    deleteMedicine: [K]          // เก็บกวาดล็อตเปล่าด้วย
  }[action] || null;
}

function doPost(e) {
  try {
    var body = JSON.parse(e.postData.contents || '{}');
    var a = body.action, p = body.payload || {}, res;
    if (a === 'login') return json(login(p));
    if (body.s) {
      CUR = readSession(body.s);
      if (!CUR) return needLogin();
      if (!CUR.admin && !NURSE_ACTIONS.hasOwnProperty(a)) return json({ ok: false, error: 'ต้องเป็นผู้ดูแลระบบ' });
      if (a === 'changePin') p.badge = CUR.badge;      // เปลี่ยนได้เฉพาะของตัวเอง
      res = readAction(a, p);
      if (res) return json(res);
    } else if (body.token !== LEGACY_TOKEN || !legacyOpen()) return needLogin();

    if (a === 'addRecord')           res = addRecord(p);
    else if (a === 'addStock')       res = addStock(p);
    else if (a === 'adjustStock')    res = adjustStock(p);
    else if (a === 'addMedicine')    res = addMedicine(p);
    else if (a === 'updateMedicine') res = updateMedicine(p);
    else if (a === 'deleteMedicine') res = deleteMedicine(p);
    else if (a === 'setAllergy')     res = setAllergy(p);
    else if (a === 'clearStock')     res = clearStock(p);
    else if (a === 'clearMovements') res = clearMovements(p);
    else if (a === 'deleteRecord')   res = deleteRecord(p);
    else if (a === 'updateRecord')   res = updateRecord(p);
    else if (a === 'clearRecords')   res = clearRecords(p);
    else if (a === 'changePin')      res = changePin(p);
    else if (a === 'addUser')        res = addUser(p);
    else if (a === 'updateUser')     res = updateUser(p);
    else if (a === 'deleteUser')     res = deleteUser(p);
    else return json({ ok: false, error: 'unknown action: ' + a });

    // บัญชีตัวเองเปลี่ยน → บัตรเดิมหมดสภาพ ออกใบใหม่ให้เลยจะได้ไม่เด้งออก
    if (CUR && res && res.ok && (a === 'changePin' || (a === 'updateUser' && S(p.badge) === CUR.badge))) {
      var me = S((a === 'updateUser' && p.newBadge) || CUR.badge);
      parseUsers().forEach(function (u) { if (u.badge === me) { res.s = issueSession(u); res.user = publicUser(u); } });
    }

    // สำเร็จแล้วค่อยล้าง cache — ถ้าล้มเหลวข้อมูลไม่เปลี่ยน cache ยังถูกต้อง
    var impact = cacheImpact(a);
    if (res && res.ok && impact) {
      try { CacheService.getScriptCache().removeAll(impact); } catch (err2) {}
    }
    return json(res);
  } catch (err) {
    return json({ ok: false, error: String(err) });
  }
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ---------- อ่าน master data ---------- */
function values(name) {
  var sh = SS.getSheetByName(name);
  if (!sh) return [];
  return sh.getDataRange().getValues();
}
function S(v) { return (v == null ? '' : String(v)).replace(/\.0$/, '').trim(); }

function bootstrap() {
  return {
    ok: true,
    users: parseUsers(),
    employees: parseEmployees(),
    medicines: parseMedicines(),
    symptoms: parseSymptoms()
  };
}

/* ---- cache bootstrap (gzip) ให้โหลดเร็ว ---- */
var BOOT_CACHE_KEY = 'boot_v1';
var BOOT_CACHE_TTL = 1800;   // 30 นาที
function bootstrapCached(force) {
  var cache = CacheService.getScriptCache();
  if (!force) {
    var z = cache.get(BOOT_CACHE_KEY);
    if (z) {
      try {
        var blob = Utilities.newBlob(Utilities.base64Decode(z), 'application/x-gzip');
        var obj = JSON.parse(Utilities.ungzip(blob).getDataAsString('UTF-8'));
        obj.cached = true; return obj;
      } catch (err) { /* rebuild */ }
    }
  }
  var data = bootstrap();
  try {
    var gz = Utilities.gzip(Utilities.newBlob(JSON.stringify(data), 'application/json'));
    cache.put(BOOT_CACHE_KEY, Utilities.base64Encode(gz.getBytes()), BOOT_CACHE_TTL);
  } catch (err) { /* ใหญ่เกิน/พลาด = ไม่ cache ก็ได้ */ }
  return data;
}
function clearBootCache() { try { CacheService.getScriptCache().removeAll([BOOT_CACHE_KEY, AUTH_CACHE_KEY]); } catch (e) {} }

/* ---- cache ข้อมูลที่เปลี่ยนบ่อย (บันทึก/สต๊อก/เคลื่อนไหว) ----
   เดิมทุก request อ่านทั้งชีตใหม่ ทำให้ยิ่งมีข้อมูลมากยิ่งช้า
   ตอนนี้อ่านครั้งเดียวแล้วแคชไว้ ล้างทันทีเมื่อมีการเขียน */
var REC_CACHE_KEY = 'rec_v1', STK_CACHE_KEY = 'stk_v1', MOV_CACHE_KEY = 'mov_v1';
var DATA_CACHE_TTL = 600;   // 10 นาที (ล้างเองทุกครั้งที่มีการเขียนอยู่แล้ว)

function cacheGetGz(key) {
  try {
    var z = CacheService.getScriptCache().get(key);
    if (!z) return null;
    var blob = Utilities.newBlob(Utilities.base64Decode(z), 'application/x-gzip');
    return JSON.parse(Utilities.ungzip(blob).getDataAsString('UTF-8'));
  } catch (e) { return null; }
}
function cachePutGz(key, obj) {
  // เกิน 100KB (ลิมิต CacheService) จะ put ไม่ผ่าน — ปล่อยให้อ่านสดแทน ไม่ให้ error
  try {
    var gz = Utilities.gzip(Utilities.newBlob(JSON.stringify(obj), 'application/json'));
    CacheService.getScriptCache().put(key, Utilities.base64Encode(gz.getBytes()), DATA_CACHE_TTL);
  } catch (e) {}
}
function clearDataCache() {
  try { CacheService.getScriptCache().removeAll([REC_CACHE_KEY, STK_CACHE_KEY, MOV_CACHE_KEY]); } catch (e) {}
}

/* บันทึกทั้งหมด (แคช) — history กรองจากชุดเดียวกันนี้ ไม่ต้องอ่านชีตซ้ำ */
function recordsCached(fresh) {
  var c = fresh ? null : cacheGetGz(REC_CACHE_KEY);
  if (c) return c;
  var data = getRecords();
  cachePutGz(REC_CACHE_KEY, data);
  return data;
}
/* ผู้รับเหมาไม่มีรหัส (ทุกคนใช้คำว่า "รับเหมา") จึงแยกคนด้วยชื่อ + บริษัท */
var CONTRACTOR_ID = 'รับเหมา';
function historyCached(empId, name, company) {
  var id = S(empId);
  if (!id) return [];
  var all = recordsCached(), out = [], con = id === CONTRACTOR_ID, n = normId(name), c = normId(company);
  if (con && !n) return [];
  for (var i = 0; i < all.length; i++) {
    var r = all[i];
    if (S(r.empId) !== id) continue;
    if (con && (normId(r.empName) !== n || normId(r.department) !== c)) continue;
    out.push(r);
  }
  return out;
}
function stockCached(fresh) {
  var c = fresh ? null : cacheGetGz(STK_CACHE_KEY);
  if (c) return c;
  var data = getStock();
  cachePutGz(STK_CACHE_KEY, data);
  return data;
}
function movementsCached(fresh) {
  var c = fresh ? null : cacheGetGz(MOV_CACHE_KEY);
  if (c) return c;
  var data = getMovements(200);
  cachePutGz(MOV_CACHE_KEY, data);
  return data;
}

function parseUsers() {
  var v = values('User'), out = [];
  for (var i = 1; i < v.length; i++) {
    var name = S(v[i][0]); if (!name) continue;
    var badge = S(v[i][1]);
    var pin = S(v[i][2]);
    var role = S(v[i][3]);
    var digits = badge.replace(/\D/g, '');
    var code = digits ? ('00' + digits).slice(-2) : badge.slice(-2);
    out.push({ name: name, badge: badge, pin: pin, role: role, code: code });
  }
  return out;
}

function parseEmployees() {
  var v = values('พนักงาน'), out = [];
  for (var i = 1; i < v.length; i++) {
    var id = S(v[i][0]); if (!id) continue;
    var prefix = S(v[i][1]), first = S(v[i][2]), last = S(v[i][3]), eng = S(v[i][4]);
    var gender = '-';
    if (/^\s*Mr/i.test(eng)) gender = 'ชาย';
    else if (/^\s*(Ms|Mrs|Miss)/i.test(eng)) gender = 'หญิง';
    else if (prefix.indexOf('นาง') === 0) gender = 'หญิง';
    else if (prefix.indexOf('นาย') === 0 || prefix.indexOf('ท้าว') === 0) gender = 'ชาย';
    var age = ageFromBirth(v[i][10]);          // คำนวณจากวันเกิด (คอลัมน์ K)
    if (age === '') age = S(v[i][11]);          // สำรอง: ใช้คอลัมน์อายุถ้ามี
    out.push({
      id: id, prefix: prefix, firstName: first, lastName: last, engName: eng,
      position: S(v[i][5]), sector: S(v[i][6]), division: S(v[i][7]),
      department: S(v[i][8]), group: S(v[i][9]),
      birth: fmtBirth(v[i][10]), age: age, gender: gender
    });
  }
  return out;
}

/* แปลงค่าวันเกิดเป็น Date (รองรับทั้ง Date object และข้อความ d/m/yyyy) */
function toBirthDate(b) {
  if (!b && b !== 0) return null;
  if (Object.prototype.toString.call(b) === '[object Date]') return isNaN(b.getTime()) ? null : b;
  var s = S(b);
  if (!s) return null;
  var m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (m) {
    var d = parseInt(m[1], 10), mo = parseInt(m[2], 10), y = parseInt(m[3], 10);
    if (y < 100) y += 2000;
    if (y > 2400) y -= 543;                 // เผื่อกรอกเป็น พ.ศ.
    var dt = new Date(y, mo - 1, d);
    return isNaN(dt.getTime()) ? null : dt;
  }
  var dt2 = new Date(s);
  return isNaN(dt2.getTime()) ? null : dt2;
}

function ageFromBirth(b) {
  var d = toBirthDate(b);
  if (!d) return '';
  var now = new Date();
  var a = now.getFullYear() - d.getFullYear();
  if (now.getMonth() < d.getMonth() || (now.getMonth() === d.getMonth() && now.getDate() < d.getDate())) a--;
  return (a >= 0 && a < 130) ? String(a) : '';
}

function fmtBirth(b) {
  var d = toBirthDate(b);
  if (!d) return '';
  var p = function (n) { return ('0' + n).slice(-2); };
  return p(d.getDate()) + '/' + p(d.getMonth() + 1) + '/' + d.getFullYear();
}

function isNoDispense(name) { return /ไม่จ่าย|ไม่ได้จ่าย/.test(name || ''); }

/* คอลัมน์เสริมของแท็บ "ประเภทยา" — หาจากชื่อหัวตาราง ย้ายตำแหน่งในชีตได้ */
var MED_MIN_HEAD = 'เตือนเมื่อเหลือ', MED_SYM_HEAD = 'อาการที่ใช้ได้';
function headCol(v, head) {
  for (var c = 0; v.length && c < v[0].length; c++) if (S(v[0][c]) === head) return c;
  return -1;
}
function parseMedicines() {
  var v = values('ประเภทยา'), out = [], cm = headCol(v, MED_MIN_HEAD), cs = headCol(v, MED_SYM_HEAD);
  for (var i = 1; i < v.length; i++) {
    var name = S(v[i][0]); if (!name || isNoDispense(name)) continue;
    var m = { name: name, unit: S(v[i][1]), treats: S(v[i][2]) };
    if (cm >= 0 && S(v[i][cm]) !== '' && !isNaN(Number(v[i][cm]))) m.min = Number(v[i][cm]);
    if (cs >= 0 && S(v[i][cs])) m.symptoms = S(v[i][cs]).split('|').map(S).filter(String);
    out.push(m);
  }
  return out;
}

function parseSymptoms() {
  var v = values('อาการ'), out = [];
  for (var i = 1; i < v.length; i++) {
    var s = S(v[i][0]); if (s) out.push(s);
  }
  return out;
}

/* ---------- บันทึก (เขียน) ---------- */
function getRecordsSheet() {
  var sh = SS.getSheetByName(RECORDS_SHEET);
  if (!sh) {
    sh = SS.insertSheet(RECORDS_SHEET);
    sh.appendRow(RECORD_HEADERS);
    sh.setFrozenRows(1);
  }
  return sh;
}

function getRecords(empId) {
  var sh = SS.getSheetByName(RECORDS_SHEET);
  if (!sh) return [];
  var v = sh.getDataRange().getValues();
  var filter = empId ? S(empId) : null;
  var out = [];
  for (var i = 1; i < v.length; i++) {
    var r = v[i];
    if (!r[0]) continue;
    if (filter && S(r[4]) !== filter) continue;
    out.push({
      code: S(r[0]), datetime: r[1] ? new Date(r[1]).toISOString() : '',
      nurseCode: S(r[2]), nurseName: S(r[3]), empId: S(r[4]), empName: S(r[5]),
      gender: S(r[6]), age: S(r[7]), position: S(r[8]), sector: S(r[9]),
      division: S(r[10]), department: S(r[11]), group: S(r[12]),
      symptom: S(r[13]), medsText: S(r[14]), note: S(r[15]), status: S(r[16])
    });
  }
  return out;
}

/* ทะเบียนโค้ดถาวร — จดทุกโค้ดที่เคยออก เพื่อการันตีว่าโค้ด 6 หลัก "ไม่มีทางซ้ำ"
   แม้บันทึกจะถูกลบ/ล้างประวัติไปแล้วก็ตาม */
var CODES_SHEET = 'โค้ดที่ออกแล้ว';
function getCodesSheet() {
  var sh = SS.getSheetByName(CODES_SHEET);
  if (!sh) { sh = SS.insertSheet(CODES_SHEET); sh.appendRow(['โค้ด', 'ออกเมื่อ']); sh.setFrozenRows(1); sh.hideSheet(); }
  return sh;
}

function addRecord(p) {
  var lock = LockService.getScriptLock();
  lock.waitLock(15000); // กันโค้ดซ้ำเมื่อบันทึกพร้อมกันหลายเครื่อง
  try {
    var sh = getRecordsSheet();
    var nurseCode = S(p.nurseCode) || '00';

    // โค้ด 6 หลัก — ห้ามซ้ำกับ "ทุกโค้ดที่เคยออก" (ทะเบียนถาวร + บันทึกปัจจุบัน)
    var data = sh.getDataRange().getValues();
    var used = {};
    for (var i = 1; i < data.length; i++) used[S(data[i][0])] = true;
    var csh = getCodesSheet();
    var cv = csh.getDataRange().getValues();
    for (var c = 1; c < cv.length; c++) used[S(cv[c][0])] = true;
    var code = S(p.code);
    if (!code || used[code]) {
      var tries = 0;
      do { code = '' + Math.floor(100000 + Math.random() * 900000); tries++; } while (used[code] && tries < 3000000);
      if (used[code]) return { ok: false, error: 'โค้ด 6 หลักถูกใช้ครบทุกหมายเลขแล้ว (900,000 โค้ด)' };
    }
    csh.appendRow([code, new Date()]);   // จดเข้าทะเบียนถาวรทันที

    var when = p.datetime ? new Date(p.datetime) : new Date();
    if (isNaN(when.getTime())) when = new Date();

    var meds = p.meds || [];
    var shortErr = checkStock(meds);         // #2 กันจ่ายเกินสต๊อก
    if (shortErr) return { ok: false, error: shortErr };
    var medsText = meds.map(function (m) {
      return m.name + ' x' + (m.qty || '-') + ' ' + (m.unit || '');
    }).join(' | ');

    sh.appendRow([
      code, when, nurseCode, S(p.nurseName), S(p.empId),
      S(p.empName), S(p.gender), S(p.age), S(p.position), S(p.sector),
      S(p.division), S(p.department), S(p.group),
      S(p.symptom), medsText, S(p.note)
    ]);

    deductStock(meds, code, S(p.nurseName));   // ตัดสต๊อกยาที่จ่ายจริง
    return { ok: true, code: code };
  } catch (err) {
    return { ok: false, error: String(err) };
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================
   สต๊อกยา
   ============================================================ */
var STOCK_SHEET = 'สต๊อกยา';
var STOCK_HEADERS = ['ชื่อยา', 'หน่วย', 'คงเหลือ', 'ปรับล่าสุด', 'วันหมดอายุ'];
var MOVE_SHEET = 'สต๊อกเคลื่อนไหว';
var MOVE_HEADERS = ['เวลา', 'ชื่อยา', 'ประเภท', 'จำนวน', 'คงเหลือหลัง', 'อ้างอิง', 'โดย'];

/* ---- คลังแบบแยกล็อต (แต่ละครั้งรับเข้า = 1 แถวล็อต) ---- */
var LOTS_SHEET = 'ล็อตยา';
var LOTS_HEADERS = ['ชื่อยา', 'หน่วย', 'คงเหลือ', 'วันหมดอายุ', 'รับเข้าเมื่อ'];

function getLotsSheet() {
  var sh = SS.getSheetByName(LOTS_SHEET);
  if (!sh) { sh = SS.insertSheet(LOTS_SHEET); sh.appendRow(LOTS_HEADERS); sh.setFrozenRows(1); }
  return sh;
}

/* รวมล็อตเป็นรายยา: total + รายการล็อต */
function getStock() {
  var sh = getLotsSheet();
  var v = sh.getDataRange().getValues();
  var map = {}, order = [];
  for (var i = 1; i < v.length; i++) {
    var name = S(v[i][0]); if (!name || isNoDispense(name)) continue;
    var qty = Number(v[i][2]) || 0;
    if (!map[name]) { map[name] = { name: name, unit: S(v[i][1]), qty: 0, lots: [] }; order.push(name); }
    map[name].qty += qty;
    if (qty > 0) map[name].lots.push({
      qty: qty,
      expiry: v[i][3] ? new Date(v[i][3]).toISOString() : '',
      received: v[i][4] ? new Date(v[i][4]).toISOString() : ''
    });
  }
  var out = []; for (var k = 0; k < order.length; k++) out.push(map[order[k]]);
  return out;
}

function medTotal(sh, name) {
  var v = sh.getDataRange().getValues(), t = 0;
  for (var i = 1; i < v.length; i++) if (S(v[i][0]) === S(name)) t += Number(v[i][2]) || 0;
  return t;
}

function logMove(name, type, qty, balance, ref, by) {
  var sh = SS.getSheetByName(MOVE_SHEET);
  if (!sh) { sh = SS.insertSheet(MOVE_SHEET); sh.appendRow(MOVE_HEADERS); sh.setFrozenRows(1); }
  sh.appendRow([new Date(), name, type, qty, balance, ref || '', by || '']);
}

function getMovements(limit) {
  var sh = SS.getSheetByName(MOVE_SHEET);
  if (!sh) return [];
  var v = sh.getDataRange().getValues();
  var out = [];
  for (var i = 1; i < v.length; i++) {
    if (!v[i][1]) continue;
    out.push({
      time: v[i][0] ? new Date(v[i][0]).toISOString() : '',
      name: S(v[i][1]), type: S(v[i][2]), qty: Number(v[i][3]) || 0,
      balance: Number(v[i][4]) || 0, ref: S(v[i][5]), by: S(v[i][6])
    });
  }
  out.reverse();
  return limit ? out.slice(0, limit) : out;
}

/* รับเข้า = เพิ่มล็อตใหม่ 1 แถว (จำนวน + วันหมดอายุของล็อตนั้น) */
function addStock(p) {
  var lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    var name = S(p.name), qty = parseInt(p.qty, 10), unit = S(p.unit), by = S(p.by);
    if (!name || isNaN(qty) || qty <= 0) return { ok: false, error: 'ข้อมูลไม่ถูกต้อง' };
    var sh = getLotsSheet();
    var exp = ''; if (S(p.expiry)) { var ed = new Date(S(p.expiry)); if (!isNaN(ed.getTime())) exp = ed; }
    sh.appendRow([name, unit, qty, exp, new Date()]);
    var total = medTotal(sh, name);
    logMove(name, 'รับเข้า', qty, total, '', by);
    return { ok: true, name: name, balance: total };
  } catch (err) {
    return { ok: false, error: String(err) };
  } finally {
    lock.releaseLock();
  }
}

/* ปรับยอดคงเหลือให้เท่าจำนวนที่นับจริง (แอดมิน)
   - เพิ่ม: สร้างล็อตปรับยอดใหม่ (ใส่วันหมดอายุได้)
   - ลด: ตัดจากล็อตหมดอายุก่อน (FEFO) */
function adjustStock(p) {
  var lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    var name = S(p.name), target = parseInt(p.qty, 10), by = S(p.by);
    if (!name || isNaN(target) || target < 0) return { ok: false, error: 'ข้อมูลไม่ถูกต้อง' };
    var sh = getLotsSheet();
    var cur = medTotal(sh, name);
    if (target === cur) return { ok: true, balance: cur, delta: 0 };
    if (target > cur) {
      var exp = ''; if (S(p.expiry)) { var ed = new Date(S(p.expiry)); if (!isNaN(ed.getTime())) exp = ed; }
      sh.appendRow([name, S(p.unit), target - cur, exp, new Date()]);
    } else {
      var need = cur - target;
      var v = sh.getDataRange().getValues(), rows = [];
      for (var r = 1; r < v.length; r++) {
        if (S(v[r][0]) === name && (Number(v[r][2]) || 0) > 0)
          rows.push({ row: r + 1, qty: Number(v[r][2]) || 0, exp: v[r][3] ? new Date(v[r][3]).getTime() : 8.64e15 });
      }
      rows.sort(function (a, b) { return a.exp - b.exp; });
      for (var j = 0; j < rows.length && need > 0; j++) {
        var take = Math.min(need, rows[j].qty);
        sh.getRange(rows[j].row, 3).setValue(rows[j].qty - take);
        need -= take;
      }
    }
    var total = medTotal(sh, name);
    logMove(name, 'ปรับยอด', target - cur, total, '', by);
    return { ok: true, balance: total, delta: target - cur };
  } catch (err) {
    return { ok: false, error: String(err) };
  } finally { lock.releaseLock(); }
}

/* เพิ่มรายการยาใหม่เข้าแคตตาล็อก (แท็บ "ประเภทยา") — ต้องยืนยัน PIN แอดมิน */
function addMedicine(p) {
  if (!isAdminPin(p.adminPin)) return { ok: false, error: 'PIN ผู้ดูแลไม่ถูกต้อง' };
  var name = S(p.name), unit = S(p.unit), treats = S(p.treats);
  if (!name || !unit) return { ok: false, error: 'กรอกชื่อยาและหน่วยให้ครบ' };
  var lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    var sh = SS.getSheetByName('ประเภทยา');
    if (!sh) return { ok: false, error: 'ไม่พบชีต ประเภทยา' };
    var v = sh.getDataRange().getValues();
    for (var i = 1; i < v.length; i++) if (S(v[i][0]) === name) return { ok: false, error: 'มียา “' + name + '” อยู่แล้ว' };
    sh.appendRow([name, unit, treats]);
    saveMedSettings(sh, name, p);
    logAudit('เพิ่มรายการยา', name + ' (' + unit + ')', p.adminPin);
    clearBootCache();
    return { ok: true };
  } finally { lock.releaseLock(); }
}

/* เขียนเกณฑ์เตือน/อาการที่ใช้ได้ของยา (สร้างหัวคอลัมน์ให้ถ้ายังไม่มี) */
function saveMedSettings(sh, name, p) {
  var v = sh.getDataRange().getValues(), width = Math.max(v[0].length, 3), row = -1;   // ต่อท้ายข้อมูลเดิมเสมอ ไม่ทับคอลัมน์ที่หัวว่าง
  function col(head) {
    var c = headCol(v, head);
    if (c < 0) { c = width++; sh.getRange(1, c + 1).setValue(head); }
    return c + 1;
  }
  for (var i = 1; i < v.length; i++) if (S(v[i][0]) === name) { row = i + 1; break; }
  if (row < 0) return false;
  if (p.min !== undefined) {
    var min = parseInt(p.min, 10);
    sh.getRange(row, col(MED_MIN_HEAD)).setValue(isNaN(min) || min < 0 ? '' : min);
  }
  if (p.symptoms !== undefined) sh.getRange(row, col(MED_SYM_HEAD)).setValue((p.symptoms || []).map(S).filter(String).join(' | '));
  return true;
}
/* แก้การตั้งค่ายา (ชื่อ/หน่วยแก้ไม่ได้ เพราะผูกกับล็อตและประวัติ) */
function updateMedicine(p) {
  if (!CUR || !CUR.admin) return { ok: false, error: 'ต้องเป็นผู้ดูแลระบบ' };
  var name = S(p.name);
  var lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    var sh = SS.getSheetByName('ประเภทยา');
    if (!sh) return { ok: false, error: 'ไม่พบชีต ประเภทยา' };
    if (!name || !saveMedSettings(sh, name, p)) return { ok: false, error: 'ไม่พบยา “' + name + '” ในรายการ' };
    if (p.treats !== undefined) {
      var v = sh.getDataRange().getValues();
      for (var i = 1; i < v.length; i++) if (S(v[i][0]) === name) sh.getRange(i + 1, 3).setValue(S(p.treats));
    }
    logAudit('ตั้งค่ายา', name + ' (เตือนเมื่อเหลือ ' + S(p.min) + ')', '');
    clearBootCache();
    return { ok: true };
  } finally { lock.releaseLock(); }
}

/* ============================================================
   แพ้ยา — 1 คน 1 แถว (key = รหัสพนักงาน หรือ "C:ชื่อ|บริษัท" ของผู้รับเหมา)
   มีแถวแต่ช่องยาว่าง = ถามแล้วไม่แพ้ยา
   ============================================================ */
var ALLERGY_SHEET = 'แพ้ยา';
var ALLERGY_HEADERS = ['รหัส', 'ชื่อ-สกุล', 'ยาที่แพ้', 'รายละเอียด', 'บันทึกเมื่อ', 'โดย'];
function getAllergies() {
  var v = values(ALLERGY_SHEET), out = [];
  for (var i = 1; i < v.length; i++) {
    var key = S(v[i][0]); if (!key) continue;
    out.push({ key: key, name: S(v[i][1]), meds: S(v[i][2]) ? S(v[i][2]).split('|').map(S).filter(String) : [],
      note: S(v[i][3]), at: v[i][4] ? new Date(v[i][4]).toISOString() : '', by: S(v[i][5]) });
  }
  return out;
}
function setAllergy(p) {
  var key = S(p.key), name = S(p.name);
  if (!CUR) return { ok: false, error: 'กรุณาเข้าสู่ระบบใหม่' };
  if (!key || !name) return { ok: false, error: 'ข้อมูลไม่ครบ' };
  var meds = (p.meds || []).map(S).filter(String).join(' | '), note = S(p.note).slice(0, 500);
  var lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    var sh = SS.getSheetByName(ALLERGY_SHEET);
    if (!sh) { sh = SS.insertSheet(ALLERGY_SHEET); sh.appendRow(ALLERGY_HEADERS); sh.setFrozenRows(1); }
    var v = sh.getDataRange().getValues(), row = [key, name, meds, note, new Date(), CUR.name], was = '', at = 0;
    for (var i = 1; i < v.length; i++) if (S(v[i][0]) === key) { at = i + 1; was = S(v[i][2]) + ' ' + S(v[i][3]); break; }
    if (at) for (var c = 0; c < row.length; c++) sh.getRange(at, c + 1).setValue(row[c]);
    else sh.appendRow(row);
    logAudit('แพ้ยา', name + ' (' + key + '): ' + (S(was) || '-') + ' → ' + (S(meds + ' ' + note) || 'ไม่แพ้ยา'), '');
    return { ok: true };
  } finally { lock.releaseLock(); }
}

/* ลบรายการยาออกจากแคตตาล็อก — ต้องยืนยัน PIN แอดมิน
   กันพลาด: ถ้ายังมีสต๊อกเหลือ ต้องปรับยอดเป็น 0 ก่อน */
function deleteMedicine(p) {
  if (!isAdminPin(p.adminPin)) return { ok: false, error: 'PIN ผู้ดูแลไม่ถูกต้อง' };
  var name = S(p.name);
  if (!name) return { ok: false, error: 'ไม่ระบุชื่อยา' };
  var lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    var lots = SS.getSheetByName(LOTS_SHEET);
    if (lots) {
      var remain = medTotal(lots, name);
      if (remain > 0) return { ok: false, error: 'ยา “' + name + '” ยังมีสต๊อกเหลือ ' + remain + ' — ปรับยอดเป็น 0 ก่อนลบ' };
      var lv = lots.getDataRange().getValues();
      for (var r = lv.length - 1; r >= 1; r--) if (S(lv[r][0]) === name) lots.deleteRow(r + 1);  // เก็บกวาดล็อตเปล่า
    }
    var sh = SS.getSheetByName('ประเภทยา');
    if (!sh) return { ok: false, error: 'ไม่พบชีต ประเภทยา' };
    var v = sh.getDataRange().getValues();
    for (var i = v.length - 1; i >= 1; i--) {
      if (S(v[i][0]) === name) {
        sh.deleteRow(i + 1);
        logAudit('ลบรายการยา', name, p.adminPin);
        clearBootCache();
        return { ok: true };
      }
    }
    return { ok: false, error: 'ไม่พบยา “' + name + '” ในแคตตาล็อก' };
  } finally { lock.releaseLock(); }
}

/* ล้างสต๊อกทั้งหมด = ลบทุกแถวล็อต (คงหัวตาราง) ทำให้ยาทุกตัวเหลือ 0
   ถ้าส่ง payload.name มา จะล้างเฉพาะยาตัวนั้น */
function clearStock(p) {
  var lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    var sh = SS.getSheetByName(LOTS_SHEET);
    if (!sh) return { ok: true, cleared: 0 };
    var only = p && S(p.name);
    var removed = 0;
    if (only) {
      var v = sh.getDataRange().getValues();
      for (var i = v.length - 1; i >= 1; i--) {
        if (S(v[i][0]) === only) { sh.deleteRow(i + 1); removed++; }
      }
      logMove(only, 'ล้างสต๊อก', 0, 0, '', S(p.by) || 'admin');
    } else {
      var n = sh.getLastRow() - 1;
      if (n > 0) { sh.deleteRows(2, n); removed = n; }
    }
    return { ok: true, cleared: removed };
  } finally { lock.releaseLock(); }
}

/* ล้างประวัติการเคลื่อนไหวสต๊อก (รับเข้า/จ่ายออก) — ลบทุกแถว คงหัวตาราง */
function clearMovements(p) {
  var lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    var sh = SS.getSheetByName(MOVE_SHEET);
    if (!sh) return { ok: true, cleared: 0 };
    var n = sh.getLastRow() - 1;
    if (n > 0) sh.deleteRows(2, n);
    return { ok: true, cleared: n > 0 ? n : 0 };
  } finally { lock.releaseLock(); }
}

/* จ่ายออก = ตัดจากล็อตที่หมดอายุก่อน (ล็อตไม่มีวันหมดอายุ = ตัดท้ายสุด) */
function deductStock(meds, ref, by) {
  var sh = getLotsSheet();
  for (var i = 0; i < meds.length; i++) {
    var m = meds[i];
    if (!m || !m.name || isNoDispense(m.name)) continue;
    var need = parseInt(m.qty, 10);
    if (isNaN(need) || need <= 0) continue;
    var v = sh.getDataRange().getValues(), rows = [];
    for (var r = 1; r < v.length; r++) {
      if (S(v[r][0]) === S(m.name) && (Number(v[r][2]) || 0) > 0)
        rows.push({ row: r + 1, qty: Number(v[r][2]) || 0, exp: v[r][3] ? new Date(v[r][3]).getTime() : 8.64e15 });
    }
    rows.sort(function (a, b) { return a.exp - b.exp; });
    for (var j = 0; j < rows.length && need > 0; j++) {
      var take = Math.min(need, rows[j].qty);
      sh.getRange(rows[j].row, 3).setValue(rows[j].qty - take);
      need -= take;
    }
    logMove(m.name, 'จ่ายออก', parseInt(m.qty, 10), medTotal(sh, m.name), ref, by);
  }
}

/* ============================================================
   ลบ/ล้างประวัติ (ต้องยืนยันด้วย PIN ของผู้ดูแลระบบ)
   ============================================================ */
function isAdminPin(pin) {
  var users = parseUsers();
  for (var i = 0; i < users.length; i++) {
    if (users[i].pin && S(users[i].pin) === S(pin) && /admin/i.test(users[i].role)) return true;
  }
  return false;
}
/* จัดการบัญชี/รายการยา: login เป็นแอดมินอยู่แล้วไม่ต้องส่ง PIN ซ้ำ (หน้าเว็บรุ่นเก่ายังต้องส่ง) */
function isAdminCall(pin) { return CUR ? CUR.admin : isAdminPin(pin); }
function adminNameFromPin(pin) {
  if (CUR) return CUR.name + ' (' + CUR.badge + ')';
  var users = parseUsers();
  for (var i = 0; i < users.length; i++) if (S(users[i].pin) === S(pin) && /admin/i.test(users[i].role)) return users[i].name + ' (' + users[i].badge + ')';
  return 'admin';
}
/* บันทึกร่องรอยการแก้ไข/ลบ (accountability) */
function logAudit(action, detail, byPin) {
  var sh = SS.getSheetByName('Audit');
  if (!sh) { sh = SS.insertSheet('Audit'); sh.appendRow(['เวลา', 'การกระทำ', 'รายละเอียด', 'โดย']); sh.setFrozenRows(1); }
  sh.appendRow([new Date(), action, detail, adminNameFromPin(byPin)]);
}
function deleteRecord(p) {
  if (!isAdminPin(p.pin)) return { ok: false, error: 'PIN ไม่ถูกต้อง' };
  var lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    var sh = SS.getSheetByName(RECORDS_SHEET);
    if (!sh) return { ok: false, error: 'ไม่มีข้อมูล' };
    var v = sh.getDataRange().getValues();
    for (var i = v.length - 1; i >= 1; i--) {
      if (S(v[i][0]) === S(p.code)) {
        var code = S(p.code), back = dispensedByCode(code), text = [];
        sh.deleteRow(i + 1);
        for (var n in back) { returnStock(n, back[n], 'ลบ ' + code, CUR ? CUR.name : ''); text.push(n + ' x' + back[n]); }
        logAudit('ลบบันทึก', 'โค้ด ' + code + ' (' + S(v[i][5]) + ' · ' + S(v[i][13]) + ')' + (text.length ? ' คืนสต๊อก: ' + text.join(', ') : ''), p.pin);
        return { ok: true, code: code, returned: text };
      }
    }
    return { ok: false, error: 'ไม่พบโค้ด ' + S(p.code) };
  } finally { lock.releaseLock(); }
}
/* ยาที่บันทึกนี้ตัดออกจากสต๊อกไปจริง (รวมการแก้ไขภายหลัง) อ่านจากสมุดเคลื่อนไหว
   ไม่ใช้ข้อความในบันทึก เพราะบันทึกเก่าก่อนเริ่มนับสต๊อกไม่เคยตัด คืนให้จะทำให้ยอดเกิน */
function dispensedByCode(code) {
  var v = values(MOVE_SHEET), net = {}, out = {}, lots = {}, l = values(LOTS_SHEET);
  for (var i = 1; i < l.length; i++) lots[S(l[i][0])] = true;
  for (var r = 1; r < v.length; r++) {
    var ref = S(v[r][5]); if (ref !== code && ref !== 'แก้ไข ' + code) continue;
    var n = S(v[r][1]), q = Number(v[r][3]) || 0;
    if (S(v[r][2]) === 'จ่ายออก') net[n] = (net[n] || 0) + q;
    else if (S(v[r][2]) === 'คืนสต๊อก') net[n] = (net[n] || 0) - q;
  }
  for (var k in net) if (net[k] > 0 && lots[k]) out[k] = net[k];
  return out;
}
function clearRecords(p) {
  if (!isAdminPin(p.pin)) return { ok: false, error: 'PIN ไม่ถูกต้อง' };
  var lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    var sh = SS.getSheetByName(RECORDS_SHEET);
    if (!sh) return { ok: true, cleared: 0 };
    var n = sh.getLastRow() - 1;
    if (n > 0) sh.deleteRows(2, n);
    logAudit('ล้างประวัติทั้งหมด', 'ลบ ' + n + ' รายการ', p.pin);
    return { ok: true, cleared: n };
  } finally { lock.releaseLock(); }
}

/* #5 แก้ไขรายการ (symptom/หมายเหตุ) + ทำเครื่องหมายว่าแก้ไข */
/* แปลงข้อความยาที่เบิก "ชื่อ xจำนวน หน่วย | ..." กลับเป็น array */
function parseMedsText(txt) {
  var s = S(txt); if (!s) return [];
  return s.split('|').map(function (t) {
    t = t.trim();
    var m = t.match(/^(.*?) x(\S+)\s*(.*)$/);
    return m ? { name: m[1].trim(), qty: m[2], unit: m[3] } : { name: t, qty: '', unit: '' };
  });
}
/* รวมจำนวนต่อชื่อยา (ข้ามรายการ "ไม่จ่ายยา") */
function medsQtyMap(arr) {
  var map = {};
  for (var i = 0; i < (arr || []).length; i++) {
    var x = arr[i];
    if (!x || !x.name || isNoDispense(x.name)) continue;
    var q = parseInt(x.qty, 10); if (isNaN(q) || q <= 0) continue;
    map[S(x.name)] = (map[S(x.name)] || 0) + q;
  }
  return map;
}
/* คืนยาเข้าสต๊อก — เติมกลับล็อตที่หมดอายุเร็วสุด (ล็อตเดียวกับที่ FEFO ตัดไป) */
function returnStock(name, qty, ref, by) {
  var sh = getLotsSheet();
  var v = sh.getDataRange().getValues(), best = -1, bestExp = null;
  for (var r = 1; r < v.length; r++) {
    if (S(v[r][0]) === S(name)) {
      var e = v[r][3] ? new Date(v[r][3]).getTime() : 8.64e15;
      if (best < 0 || e < bestExp) { best = r; bestExp = e; }
    }
  }
  if (best >= 0) sh.getRange(best + 1, 3).setValue((Number(v[best][2]) || 0) + qty);
  else sh.appendRow([name, '', qty, '', new Date()]);
  logMove(name, 'คืนสต๊อก', qty, medTotal(sh, name), ref || '', by || '');
}

function updateRecord(p) {
  if (!isAdminPin(p.pin)) return { ok: false, error: 'PIN ไม่ถูกต้อง' };
  var lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    var sh = SS.getSheetByName(RECORDS_SHEET);
    if (!sh) return { ok: false, error: 'ไม่มีข้อมูล' };
    var v = sh.getDataRange().getValues();
    for (var i = 1; i < v.length; i++) {
      if (S(v[i][0]) === S(p.code)) {
        var row = i + 1, code = S(p.code), by = S(p.by);

        /* แก้ยาที่เบิก → ปรับสต๊อกตามส่วนต่าง (เพิ่ม=ตัดเพิ่ม, ลด=คืนเข้าคลัง) */
        if (p.meds) {
          var oldM = medsQtyMap(parseMedsText(v[i][14]));
          var newM = medsQtyMap(p.meds);
          var names = {}, n;
          for (n in oldM) names[n] = 1;
          for (n in newM) names[n] = 1;
          var lots = SS.getSheetByName(LOTS_SHEET);
          if (lots) {
            for (n in names) {                     // ตรวจให้ครบก่อน ค่อยลงมือ (กันแก้ครึ่ง ๆ)
              var need = (newM[n] || 0) - (oldM[n] || 0);
              if (need > 0) {
                var avail = medTotal(lots, n);
                if (need > avail) return { ok: false, error: 'ยา “' + n + '” คงเหลือไม่พอ (มี ' + avail + ' ต้องเบิกเพิ่ม ' + need + ')' };
              }
            }
            for (n in names) {
              var d = (newM[n] || 0) - (oldM[n] || 0);
              if (d > 0) deductStock([{ name: n, qty: d }], 'แก้ไข ' + code, by);
              else if (d < 0) returnStock(n, -d, 'แก้ไข ' + code, by);
            }
          }
          var medsText = p.meds.map(function (m) {
            return m.name + ' x' + (m.qty || '-') + ' ' + (m.unit || '');
          }).join(' | ');
          sh.getRange(row, 15).setValue(medsText);
        }

        if (p.symptom != null) sh.getRange(row, 14).setValue(S(p.symptom));
        if (p.note != null) sh.getRange(row, 16).setValue(S(p.note));
        var stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'dd/MM/yyyy HH:mm');
        sh.getRange(row, 17).setValue('✎ แก้ไข ' + stamp + (by ? ' โดย ' + by : ''));
        logAudit('แก้ไขบันทึก', 'โค้ด ' + code + (p.meds ? ' (แก้ยาที่เบิก)' : ''), p.pin);
        return { ok: true, code: code };
      }
    }
    return { ok: false, error: 'ไม่พบโค้ด ' + S(p.code) };
  } finally { lock.releaseLock(); }
}

/* เปลี่ยน PIN ของผู้ใช้ (ตรวจ PIN ปัจจุบันก่อน) */
function changePin(p) {
  var newPin = S(p.newPin);
  if (!/^\d{4,}$/.test(newPin)) return { ok: false, error: 'PIN ใหม่ต้องเป็นตัวเลขอย่างน้อย 4 หลัก' };
  var wait = tooManyFails(p.badge); if (wait) return wait;
  var lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    var sh = SS.getSheetByName('User');
    if (!sh) return { ok: false, error: 'ไม่พบผู้ใช้' };
    var v = sh.getDataRange().getValues();
    for (var i = 1; i < v.length; i++) {
      if (S(v[i][1]) === S(p.badge)) {
        if (S(v[i][2]) !== S(p.currentPin)) { addFail(p.badge); return { ok: false, error: 'PIN ปัจจุบันไม่ถูกต้อง' }; }
        sh.getRange(i + 1, 3).setValue(newPin);
        clearFails(p.badge); clearBootCache();
        return { ok: true };
      }
    }
    return { ok: false, error: 'ไม่พบผู้ใช้ ' + S(p.badge) };
  } finally { lock.releaseLock(); }
}

/* ============================================================
   จัดการบัญชีผู้ใช้ (แอดมิน) — เพิ่ม/แก้ไข/ลบ
   ============================================================ */
function findUserRow(sh, badge) {
  var v = sh.getDataRange().getValues();
  for (var i = 1; i < v.length; i++) if (S(v[i][1]) === S(badge)) return i + 1;
  return -1;
}
function addUser(p) {
  if (!isAdminCall(p.adminPin)) return { ok: false, error: 'PIN ผู้ดูแลไม่ถูกต้อง' };
  var name = S(p.name), badge = S(p.badge), pin = S(p.pin), role = S(p.role) || 'recoder';
  if (!name || !badge || !pin) return { ok: false, error: 'กรอกข้อมูลไม่ครบ' };
  if (!/^\d{4,}$/.test(pin)) return { ok: false, error: 'PIN ต้องเป็นตัวเลขอย่างน้อย 4 หลัก' };
  var lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    var sh = SS.getSheetByName('User'); if (!sh) return { ok: false, error: 'ไม่พบชีต User' };
    if (findUserRow(sh, badge) > 0) return { ok: false, error: 'Badge “' + badge + '” มีอยู่แล้ว' };
    sh.appendRow([name, badge, pin, role]);
    clearBootCache();
    return { ok: true };
  } finally { lock.releaseLock(); }
}
function updateUser(p) {
  if (!isAdminCall(p.adminPin)) return { ok: false, error: 'PIN ผู้ดูแลไม่ถูกต้อง' };
  var lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    var sh = SS.getSheetByName('User'); if (!sh) return { ok: false, error: 'ไม่พบชีต User' };
    var r = findUserRow(sh, S(p.badge));
    if (r < 0) return { ok: false, error: 'ไม่พบผู้ใช้' };
    if (p.newBadge && S(p.newBadge) !== S(p.badge) && findUserRow(sh, S(p.newBadge)) > 0)
      return { ok: false, error: 'Badge ใหม่ซ้ำกับที่มีอยู่' };
    if (p.pin && !/^\d{4,}$/.test(S(p.pin))) return { ok: false, error: 'PIN ต้องเป็นตัวเลขอย่างน้อย 4 หลัก' };
    if (p.name != null && S(p.name)) sh.getRange(r, 1).setValue(S(p.name));
    if (p.newBadge && S(p.newBadge)) sh.getRange(r, 2).setValue(S(p.newBadge));
    if (p.pin && S(p.pin)) sh.getRange(r, 3).setValue(S(p.pin));
    if (p.role != null && S(p.role)) sh.getRange(r, 4).setValue(S(p.role));
    clearBootCache();
    return { ok: true };
  } finally { lock.releaseLock(); }
}
function deleteUser(p) {
  if (!isAdminCall(p.adminPin)) return { ok: false, error: 'PIN ผู้ดูแลไม่ถูกต้อง' };
  var lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    var sh = SS.getSheetByName('User'); if (!sh) return { ok: false, error: 'ไม่พบชีต User' };
    var r = findUserRow(sh, S(p.badge));
    if (r < 0) return { ok: false, error: 'ไม่พบผู้ใช้' };
    sh.deleteRow(r);
    logAudit('ลบบัญชีผู้ใช้', 'Badge ' + S(p.badge), p.adminPin);
    clearBootCache();
    return { ok: true };
  } finally { lock.releaseLock(); }
}

/* #2 ตรวจสต๊อกก่อนจ่าย: รวมทุกล็อต ถ้าไม่พอให้ error */
function checkStock(meds) {
  var sh = SS.getSheetByName(LOTS_SHEET);
  if (!sh) return null;                 // ยังไม่มีคลัง = ไม่บล็อก
  var v = sh.getDataRange().getValues(), totals = {};
  for (var i = 1; i < v.length; i++) { var n = S(v[i][0]); if (!n) continue; totals[n] = (totals[n] || 0) + (Number(v[i][2]) || 0); }
  for (var j = 0; j < meds.length; j++) {
    var m = meds[j];
    if (!m || !m.name || isNoDispense(m.name)) continue;
    var q = parseInt(m.qty, 10); if (isNaN(q) || q <= 0) continue;
    if (totals.hasOwnProperty(S(m.name)) && q > totals[S(m.name)]) {
      return 'ยา “' + m.name + '” คงเหลือไม่พอ (มี ' + totals[S(m.name)] + ' ' + (m.unit || '') + ' ต้องจ่าย ' + q + ')';
    }
  }
  return null;
}

/* #14 สำรองข้อมูล — คัดลอกทั้งไฟล์ไป Google Drive
   ตั้ง schedule: รันฟังก์ชัน installMonthlyBackup() ครั้งเดียวในตัวแก้ไข */
function backupNow() {
  var name = SS.getName() + ' (สำรอง ' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd_HHmm') + ')';
  return SS.copy(name).getId();   // ใช้แค่สิทธิ์ชีต ไม่ต้องขอสิทธิ์ทั้ง Google Drive
}
function installMonthlyBackup() {
  var tg = ScriptApp.getProjectTriggers();
  for (var i = 0; i < tg.length; i++) if (tg[i].getHandlerFunction() === 'backupNow') ScriptApp.deleteTrigger(tg[i]);
  ScriptApp.newTrigger('backupNow').timeBased().onMonthDay(1).atHour(1).create();
  return 'ตั้งสำรองอัตโนมัติทุกวันที่ 1 เวลา 01:00 แล้ว';
}
