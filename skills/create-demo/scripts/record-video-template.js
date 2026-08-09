const { chromium } = require('playwright');
const path = require('path');

const BASE = 'http://localhost:8001';
const TOKEN = 'dad1006deba3c369319ae81a0ada5f24ad1818fe';
const OUT = path.join(__dirname, 'video');
const FILES = path.join(__dirname, 'demo-files');

const T = { s1: 1.5, s2: 16.03, s3: 23.16, s4: 40.55, s5: 51.4, s6: 61.3, s6click: 67.0, s7: 71.42, end: 84.5 };

const ARROW_HELPER = `window.__demoArrow = (selector, label, opts = {}) => {
  document.querySelectorAll('.__demo-overlay').forEach(n => n.remove());
  const el = document.querySelector(selector);
  if (!el) return 'NOT FOUND: ' + selector;
  el.scrollIntoView({block: 'center'});
  const r = el.getBoundingClientRect();
  const tx = r.left + (opts.dx !== undefined ? opts.dx : r.width / 2);
  const ty = r.top + (opts.dy !== undefined ? opts.dy : r.height / 2);
  const fromLeft = opts.side !== 'right';
  const ax = fromLeft ? Math.max(tx - 150, 16) : Math.min(tx + 150, window.innerWidth - 16);
  const ay = Math.max(ty - 90, 60);
  const wrap = document.createElement('div');
  wrap.className = '__demo-overlay';
  wrap.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:99999;';
  wrap.innerHTML = '<svg width="100%" height="100%" style="position:absolute;inset:0">'
    + '<defs><marker id="ah" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto"><path d="M0,0 L9,3 L0,6 Z" fill="#e11d48"/></marker></defs>'
    + '<path d="M ' + ax + ' ' + ay + ' Q ' + ((ax + tx) / 2 + (fromLeft ? 40 : -40)) + ' ' + (Math.min(ay, ty) - 25) + ', ' + tx + ' ' + (ty - 14) + '" stroke="#e11d48" stroke-width="4" fill="none" marker-end="url(#ah)"/>'
    + '<circle cx="' + tx + '" cy="' + ty + '" r="22" fill="none" stroke="#e11d48" stroke-width="3" stroke-dasharray="6 4"/>'
    + '</svg>'
    + '<div style="position:absolute;left:' + (fromLeft ? Math.max(ax - 6, 6) : ax + 6) + 'px;top:' + (ay - 44) + 'px;transform:translateX(' + (fromLeft ? '-100%' : '0') + ');background:#e11d48;color:#fff;font:600 14px/1.35 -apple-system,sans-serif;padding:7px 12px;border-radius:8px;box-shadow:0 4px 12px rgba(0,0,0,.3);max-width:330px;">' + label + '</div>';
  document.body.appendChild(wrap);
  return 'arrow at ' + Math.round(tx) + ',' + Math.round(ty);
};
window.__demoClear = () => { document.querySelectorAll('.__demo-overlay, .__demo-pin').forEach(n => n.remove()); return 'cleared'; };`;

(async () => {
  const t0 = () => Date.now();
  let start;
  const syncTo = async t => {
    const wait = start + t * 1000 - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    else console.log(`BEHIND schedule at t=${t} by ${-wait}ms`);
  };
  const log = (m) => console.log(((Date.now() - start) / 1000).toFixed(1) + 's', m);

  const browser = await chromium.launch({ headless: true });

  const setup = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const sp = await setup.newPage();
  await sp.goto(BASE + '/login/');
  await sp.evaluate(tok => {
    localStorage.setItem('token', tok);
    localStorage.setItem('username', 'umair.shah');
    localStorage.setItem('name', 'Umair Shah');
    localStorage.setItem('is_client', 'false');
  }, TOKEN);
  const state = await setup.storageState();
  await setup.close();

  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    storageState: state,
    recordVideo: { dir: OUT, size: { width: 1280, height: 720 } },
  });
  const page = await ctx.newPage();
  start = t0();

  await page.goto(BASE + '/invoices/dashboard/');
  await page.waitForSelector('[data-testid="edit-invoice-button"]', { timeout: 20000 });
  await page.evaluate(ARROW_HELPER);
  await page.evaluate(() => window.__demoArrow('[data-testid="edit-invoice-button"]', 'Step 1 — Open the invoice (edit icon)', { side: 'right' }));
  log('step1 shown');

  await syncTo(T.s2 - 1.0);
  await page.evaluate(() => { window.__demoClear(); document.querySelector('[data-testid="edit-invoice-button"]').click(); });
  await page.waitForSelector('[data-testid="send-email-button"]', { timeout: 15000 });
  await page.evaluate(() => window.__demoArrow('[data-testid="send-email-button"]', 'Step 2 — Click SEND EMAIL', { side: 'left' }));
  log('step2 shown');

  await syncTo(T.s3 - 1.0);
  await page.evaluate(() => { window.__demoClear(); document.querySelector('[data-testid="send-email-button"]').click(); });
  await page.waitForSelector('[data-testid="attach-files-link"]', { timeout: 15000 });
  await page.evaluate(() => window.__demoArrow('[data-testid="attach-files-link"]', 'Step 3 — New: "Attach Files" + limits hint', { side: 'right' }));
  log('step3 shown');

  await syncTo(T.s4 - 0.7);
  await page.evaluate(() => window.__demoClear());
  await page.setInputFiles('[data-testid="attach-files-input"]', [
    path.join(FILES, 'Statement_of_Account.pdf'),
    path.join(FILES, 'Billing_Breakdown.xlsx'),
    path.join(FILES, 'project_logs.csv'),
  ]);
  await page.waitForSelector('[data-testid="invoice-email-attachment-row"]', { timeout: 5000 });
  await page.evaluate(() => window.__demoArrow('[data-testid="invoice-email-attachment-remove-button"]', 'Step 4 — Attached, with sizes; ✕ removes', { side: 'right' }));
  log('step4 shown');

  await syncTo(T.s5 - 0.5);
  await page.evaluate(() => {
    window.__demoClear();
    const inp = document.querySelector('[data-testid="attach-files-input"]');
    const dt = new DataTransfer();
    dt.items.add(new File(['internal notes'], 'notes.txt', { type: 'text/plain' }));
    inp.files = dt.files;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.waitForTimeout(350);
  await page.evaluate(() => {
    const toast = document.querySelector('.Toastify__toast');
    if (toast) {
      const clone = toast.cloneNode(true);
      clone.classList.add('__demo-pin');
      clone.id = '__demo-toast';
      clone.style.cssText += ';position:fixed;top:64px;right:16px;width:330px;z-index:99998;margin:0;transform:none;animation:none;left:auto;box-shadow:0 6px 20px rgba(0,0,0,.3);border-radius:6px;background:#fff;';
      document.body.appendChild(clone);
      window.__demoArrowKeepPin = true;
      const el = clone;
      const r = el.getBoundingClientRect();
    }
    const res = window.__demoArrow('#__demo-toast', 'Step 5 — .txt rejected, never attached', { side: 'left', dy: 28 });
    document.querySelectorAll('.__demo-pin').forEach(n => document.body.appendChild(n));
    return res;
  });
  log('step5 shown');

  await syncTo(T.s6 - 0.5);
  await page.evaluate(() => {
    window.__demoClear();
    const btns = document.querySelectorAll('[data-testid="invoice-email-attachment-remove-button"]');
    btns[2].click();
  });
  await page.waitForTimeout(400);
  await page.evaluate(() => window.__demoArrow('[data-testid="send-button"]', 'Step 6 — Click SEND', { side: 'left' }));
  log('step6 shown');

  await syncTo(T.s6click);
  await page.evaluate(() => { window.__demoClear(); document.querySelector('[data-testid="send-button"]').click(); });
  log('send clicked');

  await syncTo(T.s7 - 0.5);
  await page.evaluate(() => {
    const dlg = document.querySelector('div[role="dialog"]');
    if (dlg) {
      const closer = dlg.querySelector('h2 svg, [class*="close"], button[aria-label*="lose"]') || dlg.querySelector('h2 > *:last-child');
      if (closer) closer.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    }
  });
  await page.waitForTimeout(1200);
  const sentCheck = await page.evaluate(() => {
    const header = [...document.querySelectorAll('*')].find(el => el.children.length === 0 && el.textContent.trim().startsWith('June 2026'));
    if (!header) return 'NO HEADER';
    header.parentElement.id = '__demo-sent';
    window.__demoArrow('#__demo-sent', 'Step 7 — Invoice marked [ Sent ]', { side: 'right', dx: 60 });
    return header.parentElement.innerText.slice(0, 40);
  });
  log('step7 shown: ' + sentCheck);
  if (!sentCheck.includes('[ Sent ]')) { console.error('ASSERTION FAILED: invoice not marked Sent'); }

  await syncTo(T.end);
  await ctx.close();
  const video = await page.video().path();
  console.log('VIDEO:', video, '| sent-assert:', sentCheck);
  await browser.close();
})().catch(e => { console.error('FATAL', e); process.exit(1); });
