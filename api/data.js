/* ============================================================
   MLCare — ตัวคั่นหน้า Apps Script (Vercel Function)
   - อ่าน : ตอบจาก cache ทันที ถ้าเก่ากว่า FRESH_MS จะดึงของใหม่เบื้องหลัง
            (คำตอบมี stale:true ให้หน้าเว็บกลับมาถามอีกรอบ)
   - เขียน: ส่งตรงถึงชีต สำเร็จแล้วล้าง cache ที่เกี่ยวข้อง + ดึงใหม่รอไว้
   ชีตยังเป็นข้อมูลจริงที่เดียว — cache หายเมื่อไหร่ก็แค่ช้าลง
   ============================================================ */
import { getCache, waitUntil } from '@vercel/functions';
import { gzipSync, gunzipSync } from 'node:zlib';

const ORIGIN = process.env.SHEET_API_URL ||
  'https://script.google.com/macros/s/AKfycbzvba8q39yZ4U2-pV8zEk2g0Di3OQk4sNb6bpKIXEFLg40X4imOgHxD3WoBQyAKqtiafQ/exec';
const TOKEN = process.env.SHEET_API_TOKEN || 'mlcare2026key';

const FRESH_MS = 60 * 1000;          // ใหม่พอ ไม่ต้องดึงซ้ำ
const KEEP_S = 24 * 60 * 60;         // เก็บได้นานสุด 1 วัน
const READS = ['bootstrap', 'records', 'stock', 'movements'];
const VISIT = ['records', 'stock', 'movements'];
/* การเขียนแต่ละแบบกระทบข้อมูลชุดไหน */
const IMPACT = {
  addRecord: VISIT, updateRecord: VISIT,
  deleteRecord: ['records'], clearRecords: ['records'],
  addStock: ['stock', 'movements'], adjustStock: ['stock', 'movements'], clearStock: ['stock', 'movements'],
  clearMovements: ['movements'],
  addMedicine: ['bootstrap'], deleteMedicine: ['bootstrap', 'stock'],
  addUser: ['bootstrap'], updateUser: ['bootstrap'], deleteUser: ['bootstrap'], changePin: ['bootstrap']
};

const store = () => getCache({ namespace: 'mlcare-v1' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function reply(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' }
  });
}
/* ตอบแบบที่หน้าเว็บอ่านเป็น JSON ไม่ได้ = "ต่อเน็ตไม่ได้" → บันทึกจะเข้าคิวออฟไลน์ */
const unreachable = () => new Response('sheet unreachable', { status: 502, headers: { 'Cache-Control': 'no-store' } });

/* ---------- คุยกับ Apps Script ---------- */
async function readJson(url, tries, timeout) {
  let last;
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(400 * i);
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(timeout) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();              // หน้า error ของ Google เป็น HTML → โยน error แล้วลองใหม่
    } catch (e) { last = e; }
  }
  throw last;
}
async function fromSheet(name) {
  const q = new URLSearchParams({ action: name, token: TOKEN });
  if (name === 'bootstrap') q.set('fresh', '1');   // ข้าม cache ใน Apps Script ที่ไม่ถูกล้างตอนเปลี่ยน PIN
  const data = await readJson(ORIGIN + '?' + q, 3, 17000);
  if (!data || !data.ok) throw new Error((data && data.error) || 'bad response');
  return data;
}

/* ---------- cache ---------- */
async function readCache(name) {
  try {
    const c = await store().get(name);
    return c ? { t: c.t, data: JSON.parse(gunzipSync(Buffer.from(c.z, 'base64')).toString('utf8')) } : null;
  } catch { return null; }
}
async function epochOf(name) { try { return (await store().get('epoch:' + name)) || 0; } catch { return 0; } }

const inflight = new Map();
/* ดึงจากชีตแล้วเก็บ — ถ้าระหว่างดึงมีคนเขียนข้อมูล (epoch เปลี่ยน) จะไม่เก็บ เพราะเป็นของก่อนแก้ */
async function refresh(name) {
  const epoch = await epochOf(name);
  const key = name + ':' + epoch;
  if (!inflight.has(key)) {
    inflight.set(key, (async () => {
      const data = await fromSheet(name);
      if ((await epochOf(name)) === epoch) {
        try {
          await store().set(name, { t: Date.now(), z: gzipSync(JSON.stringify(data)).toString('base64') }, { ttl: KEEP_S });
        } catch (e) { console.error('cache set failed', name, e.message); }
      }
      return data;
    })().finally(() => inflight.delete(key)));
  }
  return inflight.get(key);
}
const refreshLater = (name) =>
  waitUntil(refresh(name).catch((e) => console.error('refresh failed', name, e.message)));

async function invalidate(names) {
  await Promise.all(names.map(async (n) => {
    try {
      await store().set('epoch:' + n, Date.now() + Math.random(), { ttl: KEEP_S * 2 });
      await store().delete(n);
    } catch (e) { console.error('invalidate failed', n, e.message); }
  }));
}

/* ---------- อ่าน ---------- */
export async function GET(request) {
  const p = new URL(request.url).searchParams;
  if (p.get('token') !== TOKEN) return reply({ ok: false, error: 'unauthorized' });
  const action = p.get('action') || 'bootstrap';
  if (action === 'ping') return reply({ ok: true });             // หน้าเว็บใช้เช็คทางก่อนส่งบันทึก
  const name = action === 'history' ? 'records' : action;      // ประวัติรายคน = กรองจากบันทึกชุดเดียวกัน
  if (!READS.includes(name)) return reply({ ok: false, error: 'unknown action: ' + action });

  let data, stale = false;
  try {
    const hit = p.get('fresh') ? null : await readCache(name);
    if (hit) {
      data = hit.data;
      if (Date.now() - hit.t > FRESH_MS) { stale = true; refreshLater(name); }
    } else data = await refresh(name);
  } catch (e) {
    console.error('read failed', name, e.message);
    return unreachable();
  }
  if (action === 'history') {
    const id = (p.get('empId') || '').trim();
    data = { ok: true, records: id ? data.records.filter((r) => r.empId === id) : [] };
  }
  return reply(stale ? { ...data, stale: true } : data);
}

/* ---------- เขียน ---------- */
export async function POST(request) {
  let raw, body;
  try { raw = await request.text(); body = JSON.parse(raw); } catch { return reply({ ok: false, error: 'bad request' }, 400); }
  if (!body || body.token !== TOKEN) return reply({ ok: false, error: 'unauthorized' });
  const names = Object.hasOwn(IMPACT, body.action) ? IMPACT[body.action] : null;
  if (!names) return reply({ ok: false, error: 'unknown action: ' + body.action });

  let res = null;
  try {
    /* Apps Script ทำงานเสร็จแล้วตอบ 302 ไปหน้าผลลัพธ์ — ส่งคำสั่งครั้งเดียว (ห้ามส่งซ้ำ เดี๋ยวบันทึกเบิ้ล)
       ส่วนหน้าผลลัพธ์อ่านซ้ำได้ปลอดภัย */
    const r = await fetch(ORIGIN, {
      method: 'POST', redirect: 'manual', body: raw,
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, signal: AbortSignal.timeout(30000)
    });
    const loc = r.headers.get('location');
    res = loc ? await readJson(loc, 3, 6000) : await r.json();
  } catch (e) { console.error('write unclear', body.action, e.message); }

  if (!res || res.ok) await invalidate(names);                 // ไม่แน่ใจผล = ถือว่าข้อมูลอาจเปลี่ยนแล้ว
  if (!res && body.action === 'addRecord' && body.payload?.code) {
    /* อ่านผลไม่ได้ → ดูในชีตว่าบันทึกลงแล้วหรือยัง ไม่ให้หน้าเว็บเข้าใจผิดแล้วส่งซ้ำ */
    try {
      const { records } = await refresh('records');
      const code = String(body.payload.code), who = String(body.payload.empName || '').trim();
      if (records.some((x) => x.code === code && x.empName === who)) res = { ok: true, code };
    } catch { /* ยังไม่รู้ผล */ }
  }
  if (!res) return unreachable();
  if (res.ok) names.forEach((n) => refreshLater(n));   // เตรียมของใหม่ไว้ให้คนถัดไป
  return reply(res);
}
