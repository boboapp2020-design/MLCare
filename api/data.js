/* ============================================================
   MLCare — ตัวคั่นหน้า Apps Script (Vercel Function)
   - ทุกคำขอต้องมีบัตรผ่าน (s) ที่ Apps Script ออกให้ตอน login
     ตัวคั่นไม่มีกุญแจเอง: ถามชีตว่าบัตรใช้ได้ไหม แล้วจำคำตอบไว้ช่วงสั้น ๆ
   - อ่าน : ตอบจาก cache ทันที ถ้าเก่ากว่า FRESH_MS จะดึงของใหม่เบื้องหลัง
            (คำตอบมี stale:true ให้หน้าเว็บกลับมาถามอีกรอบ)
   - เขียน: ส่งตรงถึงชีต สำเร็จแล้วล้าง cache ที่เกี่ยวข้อง + ดึงใหม่รอไว้
   ชีตยังเป็นข้อมูลจริงที่เดียว — cache หายเมื่อไหร่ก็แค่ช้าลง
   ============================================================ */
import { getCache, waitUntil } from '@vercel/functions';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const ORIGIN = process.env.SHEET_API_URL ||
  'https://script.google.com/macros/s/AKfycbzvba8q39yZ4U2-pV8zEk2g0Di3OQk4sNb6bpKIXEFLg40X4imOgHxD3WoBQyAKqtiafQ/exec';

const FRESH_MS = 60 * 1000;          // ใหม่พอ ไม่ต้องดึงซ้ำ
const KEEP_S = 24 * 60 * 60;         // เก็บได้นานสุด 1 วัน
const SESSION_FRESH_MS = 10 * 60 * 1000;   // ถามชีตซ้ำว่าบัตรยังใช้ได้ไหมทุก 10 นาที
const READS = ['bootstrap', 'records', 'stock', 'movements', 'users', 'allergies'];
const ADMIN_READS = ['movements', 'users'];
const VISIT = ['records', 'stock', 'movements'];
/* การเขียนแต่ละแบบกระทบข้อมูลชุดไหน */
const IMPACT = {
  addRecord: VISIT, updateRecord: VISIT,
  deleteRecord: VISIT, clearRecords: ['records'],
  addStock: ['stock', 'movements'], adjustStock: ['stock', 'movements'], clearStock: ['stock', 'movements'],
  clearMovements: ['movements'],
  addMedicine: ['bootstrap'], updateMedicine: ['bootstrap'], setAllergy: ['allergies'],
  deleteMedicine: ['bootstrap', 'stock'],
  addUser: ['users'], updateUser: ['users'], deleteUser: ['users'], changePin: [],
  login: []
};
const ACCOUNT_ACTIONS = ['updateUser', 'deleteUser', 'changePin'];   // อาจทำให้บัตรบางใบหมดสภาพ

const CONTRACTOR_ID = 'รับเหมา';      // ผู้รับเหมาไม่มีรหัส แยกคนด้วยชื่อ + บริษัท
const NEED_LOGIN = { ok: false, auth: true, error: 'กรุณาเข้าสู่ระบบใหม่' };
const store = () => getCache({ namespace: 'mlcare-v2' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class AuthError extends Error {}

function reply(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' }
  });
}
/* ตอบแบบที่หน้าเว็บอ่านเป็น JSON ไม่ได้ = "ต่อเน็ตไม่ได้" → บันทึกจะเข้าคิวออฟไลน์ */
const unreachable = () => new Response('sheet unreachable', { status: 502, headers: { 'Cache-Control': 'no-store' } });

/* ---------- คุยกับ Apps Script ----------
   Apps Script ทำงานเสร็จแล้วตอบ 302 ไปหน้าผลลัพธ์ — หน้าผลลัพธ์อ่านซ้ำได้ปลอดภัย
   แต่ตัวคำสั่งส่งซ้ำได้เฉพาะการอ่าน (เขียนซ้ำ = บันทึกเบิ้ล) */
async function sendOnce(body, timeout) {
  const r = await fetch(ORIGIN, {
    method: 'POST', redirect: 'manual', body: JSON.stringify(body),
    headers: { 'Content-Type': 'text/plain;charset=utf-8' }, signal: AbortSignal.timeout(timeout)
  });
  const loc = r.headers.get('location');
  if (!loc) return r.json();
  let last;
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(400 * i);
    try {
      const x = await fetch(loc, { signal: AbortSignal.timeout(6000) });
      if (!x.ok) throw new Error('HTTP ' + x.status);
      return await x.json();              // หน้า error ของ Google เป็น HTML → โยน error แล้วลองใหม่
    } catch (e) { last = e; }
  }
  throw last;
}
async function fromSheet(action, s) {
  let last;
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(400 * i);
    try {
      const d = await sendOnce({ action, s, payload: { fresh: 1 } }, 17000);
      if (d && d.ok) return d;
      if (d && d.auth) throw new AuthError(d.error);
      throw new Error((d && d.error) || 'bad response');
    } catch (e) { last = e; if (e instanceof AuthError) break; }
  }
  throw last;
}

const inflight = new Map();
function once(key, fn) {
  if (!inflight.has(key)) inflight.set(key, fn().finally(() => inflight.delete(key)));
  return inflight.get(key);
}
async function get(key) { try { return await store().get(key); } catch { return null; } }
async function put(key, val, ttl) { try { await store().set(key, val, { ttl }); } catch (e) { console.error('cache set failed', key, e.message); } }

/* ---------- บัตรผ่าน ---------- */
const sessKey = (s) => 'sess:' + createHash('sha256').update(s).digest('hex');   // ไม่เก็บตัวบัตรจริง
async function checkSession(s) {
  return once('who:' + sessKey(s), async () => {
    const e = (await get('sessEpoch')) || 0;
    const d = await fromSheet('whoami', s).catch(async (err) => {
      if (err instanceof AuthError) { try { await store().delete(sessKey(s)); } catch { /* ไม่เป็นไร */ } }
      throw err;
    });
    const who = { admin: !!d.admin, exp: d.exp, t: Date.now(), e };
    await put(sessKey(s), who, KEEP_S);
    return who;
  });
}
/* คืน { admin } หรือโยน AuthError */
async function whoIs(s) {
  if (typeof s !== 'string' || !s || s.length > 2000) throw new AuthError('no session');
  const [who, epoch] = await Promise.all([get(sessKey(s)), get('sessEpoch')]);
  if (!who || who.e !== (epoch || 0)) return checkSession(s);
  if (!(who.exp > Date.now())) throw new AuthError('expired');
  if (Date.now() - who.t > SESSION_FRESH_MS) waitUntil(checkSession(s).catch(() => {}));
  return who;
}

/* ---------- cache ข้อมูล ---------- */
async function readCache(name) {
  const c = await get(name);
  try { return c ? { t: c.t, data: JSON.parse(gunzipSync(Buffer.from(c.z, 'base64')).toString('utf8')) } : null; } catch { return null; }
}
const epochOf = async (name) => (await get('epoch:' + name)) || 0;

/* ดึงจากชีตแล้วเก็บ — ถ้าระหว่างดึงมีคนเขียนข้อมูล (epoch เปลี่ยน) จะไม่เก็บ เพราะเป็นของก่อนแก้ */
async function refresh(name, s) {
  const epoch = await epochOf(name);
  return once(name + ':' + epoch, async () => {
    const data = await fromSheet(name, s);
    if ((await epochOf(name)) === epoch)
      await put(name, { t: Date.now(), z: gzipSync(JSON.stringify(data)).toString('base64') }, KEEP_S);
    return data;
  });
}
const refreshLater = (name, s) =>
  waitUntil(refresh(name, s).catch((e) => console.error('refresh failed', name, e.message)));

async function invalidate(names) {
  await Promise.all(names.map(async (n) => {
    try {
      await store().set('epoch:' + n, Date.now() + Math.random(), { ttl: KEEP_S * 2 });
      await store().delete(n);
    } catch (e) { console.error('invalidate failed', n, e.message); }
  }));
}

/* ---------- อ่าน ---------- */
async function read(action, name, s, p) {
  let who, data, stale = false;
  try {
    who = await whoIs(s);
    if (ADMIN_READS.includes(name) && !who.admin) return reply({ ok: false, error: 'ต้องเป็นผู้ดูแลระบบ' });
    const hit = p.fresh ? null : await readCache(name);
    if (hit) {
      data = hit.data;
      if (Date.now() - hit.t > FRESH_MS) { stale = true; refreshLater(name, s); }
    } else data = await refresh(name, s);
  } catch (e) {
    if (e instanceof AuthError) return reply(NEED_LOGIN);
    console.error('read failed', name, e.message);
    return unreachable();
  }
  if (action === 'history') {
    const id = String(p.empId || '').trim();
    const norm = (v) => String(v || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const con = id === CONTRACTOR_ID, n = norm(p.name), c = norm(p.company);
    data = {
      ok: true,
      records: !id || (con && !n) ? [] : data.records.filter((r) =>
        r.empId === id && (!con || (norm(r.empName) === n && norm(r.department) === c)))
    };
  }
  return reply(stale ? { ...data, stale: true } : data);
}

/* ---------- เขียน ---------- */
async function write(action, s, p) {
  let res = null;
  try { res = await sendOnce({ action, s, payload: p }, 30000); }
  catch (e) { console.error('write unclear', action, e.message); }

  const names = IMPACT[action];
  if (!res || res.ok) {                                          // ไม่แน่ใจผล = ถือว่าข้อมูลอาจเปลี่ยนแล้ว
    await invalidate(names);
    if (ACCOUNT_ACTIONS.includes(action)) await put('sessEpoch', Date.now() + Math.random(), KEEP_S * 2);
  }
  if (!res && action === 'addRecord' && p.code) {
    /* อ่านผลไม่ได้ → ดูในชีตว่าบันทึกลงแล้วหรือยัง ไม่ให้หน้าเว็บเข้าใจผิดแล้วส่งซ้ำ */
    try {
      const { records } = await refresh('records', s);
      const code = String(p.code), who = String(p.empName || '').trim();
      if (records.some((x) => x.code === code && x.empName === who)) res = { ok: true, code };
    } catch { /* ยังไม่รู้ผล */ }
  }
  if (!res) return unreachable();
  if (res.ok && names.length) {
    const who = await get(sessKey(s));
    names.filter((n) => (who && who.admin) || !ADMIN_READS.includes(n))
      .forEach((n) => refreshLater(n, res.s || s));              // เตรียมของใหม่ไว้ให้คนถัดไป
  }
  return reply(res);
}

/* GET มีไว้ให้หน้าเว็บเช็คทางก่อนส่งบันทึกเท่านั้น */
export async function GET(request) {
  return new URL(request.url).searchParams.get('action') === 'ping' ? reply({ ok: true }) : reply(NEED_LOGIN);
}
export async function POST(request) {
  let body;
  try { body = JSON.parse(await request.text()); } catch { return reply({ ok: false, error: 'bad request' }, 400); }
  const action = String((body && body.action) || ''), s = body && body.s;
  const p = body && body.payload && typeof body.payload === 'object' ? body.payload : {};
  const name = action === 'history' ? 'records' : action;        // ประวัติรายคน = กรองจากบันทึกชุดเดียวกัน
  if (READS.includes(name)) return read(action, name, s, p);
  if (!Object.hasOwn(IMPACT, action)) return reply({ ok: false, error: 'unknown action: ' + action });
  if (action !== 'login' && (typeof s !== 'string' || !s)) return reply(NEED_LOGIN);
  return write(action, s, p);
}
