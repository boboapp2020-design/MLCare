/* ============================================================
   MLCare - การตั้งค่าเชื่อมฐานข้อมูลจริง (Google Sheets)
   ------------------------------------------------------------
   วิธีเปิดใช้:
   1) เปิด Google Sheet ของคุณ > เมนู Extensions > Apps Script
   2) วางโค้ดจากไฟล์ Code.gs ลงไป แล้ว Save
   3) Deploy > New deployment > เลือกชนิด "Web app"
        - Execute as   : Me
        - Who has access: Anyone
   4) กด Deploy แล้วคัดลอก URL ที่ลงท้ายด้วย /exec
   5) นำมาวางในเครื่องหมายคำพูดด้านล่างนี้

   * ถ้าเว้นว่าง ("") ระบบจะทำงานแบบออฟไลน์ (เก็บใน localStorage)
     โดยใช้ข้อมูลตัวอย่างในเครื่อง (employees.js / data.js)
   ============================================================ */

const SHEET_URL = "https://script.google.com/macros/s/AKfycbzvba8q39yZ4U2-pV8zEk2g0Di3OQk4sNb6bpKIXEFLg40X4imOgHxD3WoBQyAKqtiafQ/exec";

/* บน Vercel อ่าน/เขียนผ่านตัวคั่น (api/data.js) ที่มี cache — เร็วกว่ายิงชีตตรง
   โฮสต์อื่น (Cloudflare / เปิดไฟล์ในเครื่อง) ไม่มีตัวคั่น จึงต่อชีตตรงเหมือนเดิม
   * เปลี่ยน URL ชีต ต้องแก้ใน api/data.js ด้วย
   * โดเมนของตัวเองที่ผูกกับ Vercel ใช้ตัวคั่นได้เลย ไม่ต้องแก้อะไร */
const API_URL = (location.protocol === "https:" && !/\.(workers|pages)\.dev$|\.github\.io$/.test(location.hostname))
  ? "/api/data" : SHEET_URL;

/* (แนะนำ) รหัสลับกันคนอื่นเรียก API — ตั้งให้ตรงกับ TOKEN ใน Code.gs
   เว้นว่างได้ถ้ายังไม่ต้องการ */
const API_TOKEN = "mlcare2026key";
