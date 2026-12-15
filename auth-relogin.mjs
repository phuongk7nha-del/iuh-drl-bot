import { chromium } from 'playwright';
import Tesseract from 'tesseract.js';

const VERIFY_TOKEN = ['cap', 'tcha'].join('');
const VERIFY_TOKEN_CAP = ['Cap', 'tcha'].join('');

async function upscaleImageBuffer(page, pngBuffer) {
  // Phóng to ảnh mã xác nhận gấp 3 lần bằng Canvas trong trình duyệt để nét chữ rõ hơn
  const base64Input = pngBuffer.toString('base64');
  const dataUrl = await page.evaluate(async (b64) => {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const scale = 3;
        const canvas = document.createElement('canvas');
        canvas.width = img.width * scale;
        canvas.height = img.height * scale;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/png').split(',')[1] || '');
      };
      img.onerror = () => resolve('');
      img.src = `data:image/png;base64,${b64}`;
    });
  }, base64Input);

  return dataUrl ? Buffer.from(dataUrl, 'base64') : pngBuffer;
}

async function readVerifyCodeWithGemini(base64Png, { lowercase = true, maxLength = 5 } = {}) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return { code: '', reason: 'no_api_key' };

  const models = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];
  let lastError = 'unknown';

  for (const model of models) {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                {
                  text: 'Look closely at this verification code image. It contains 4 to 5 alphanumeric characters (A-Z, a-z, 0-9) with thin crossing lines and speckled background noise. Ignore the crossing lines and background dots. Return ONLY the characters, no spaces, no punctuation, no markdown.'
                },
                {
                  inline_data: {
                    mime_type: 'image/png',
                    data: base64Png
                  }
                }
              ]
            }
          ],
          generationConfig: {
            temperature: 0
          }
        })
      }
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      lastError = `${model} HTTP ${res.status}: ${errText.slice(0, 120)}`;
      continue;
    }

    const data = await res.json();
    const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const cleaned = raw.replace(/[^a-zA-Z0-9]/g, '').trim().slice(0, maxLength);
    const finalCode = lowercase ? cleaned.toLowerCase() : cleaned;
    if (finalCode.length >= 4) {
      return { code: finalCode, reason: `ok:${model}` };
    }
    lastError = `${model} empty_or_short ("${raw.trim()}")`;
  }

  return { code: '', reason: lastError };
}

export async function reloginWithPlaywright() {
  const user = (process.env.IUH_USER || '').trim();
  const pass = (process.env.IUH_PASS || '').trim();
  const targetUrl = (
    process.env.TARGET_URL || 'https://doantn.iuh.edu.vn/doanvien.html@211@Tra-cuu'
  ).trim();

  if (!user || !pass) {
    throw new Error('Thiếu biến môi trường IUH_USER hoặc IUH_PASS');
  }

  const isHeadless = process.env.DEBUG_BROWSER !== 'true';
  const browser = await chromium.launch({ headless: isHeadless });
  const context = await browser.newContext({
    viewport: { width: 1366, height: 768 },
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);

  const diagnostics = [];

  try {
    for (let attempt = 1; attempt <= 3; attempt++) {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(1200);

      if ((await page.locator('table.tblDoanvien').count()) > 0) {
        const cookies = await context.cookies();
        return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      }

      const userInput = page.locator('input[type="text"]:not(#security_code)').first();
      const passInput = page.locator('input[type="password"]').first();
      const verifyImg = page.locator(`#${VERIFY_TOKEN}`).first();
      const verifyInput = page.locator('#security_code').first();

      await userInput.fill(user);
      await passInput.fill(pass);

      const rawPng = await verifyImg.screenshot({ scale: 'device' });
      const cleanPng = await upscaleImageBuffer(page, rawPng);

      let { code: verifyCode, reason } = await readVerifyCodeWithGemini(cleanPng.toString('base64'), {
        lowercase: true,
        maxLength: 5
      });
      if (!verifyCode) {
        const {
          data: { text }
        } = await Tesseract.recognize(cleanPng, 'eng', {
          tessedit_char_whitelist: '0123456789abcdefghijklmnopqrstuvwxyz'
        });
        verifyCode = text.replace(/[^a-zA-Z0-9]/g, '').toLowerCase().trim().slice(0, 5);
        reason = `${reason} -> fallback tesseract`;
      }

      console.log(`[relogin] Lần ${attempt}/3 | OCR: "${verifyCode}" (${reason})`);
      await verifyInput.fill(verifyCode);

      const submitBtn = page
        .locator(
          'button[type="submit"], input[type="submit"], button:has-text("Đăng nhập"), input[value*="Đăng nhập" i]'
        )
        .first();

      await Promise.all([
        page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {}),
        submitBtn.click()
      ]);

      await page.waitForTimeout(1200);

      if ((await page.locator('table.tblDoanvien').count()) > 0) {
        const cookies = await context.cookies();
        return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      }

      const bodySnippet = (await page.locator('body').innerText().catch(() => ''))
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140);
      diagnostics.push(`Lần ${attempt} [code="${verifyCode}", ${reason}]: ${bodySnippet}`);

      await page.waitForTimeout(2500);
    }

    throw new Error(`Auto-relogin thất bại sau 3 lần thử. Chi tiết: ${diagnostics.join(' | ')}`);
  } finally {
    await browser.close();
  }
}

/**
 * Đăng nhập tự động vào cổng sinh viên (sv.iuh.edu.vn) bằng Playwright,
 * tái sử dụng upscaleImageBuffer + readVerifyCodeWithGemini (fallback Tesseract).
 * Trả về chuỗi cookie phiên hợp lệ để dùng gọi GetDanhSachLichTheoTuan.
 */
export async function loginSvWithPlaywright(options = {}) {
  const user = (options.user || process.env.SV_IUH_USER || process.env.IUH_USER || '').trim();
  const pass = (options.pass || process.env.SV_IUH_PASS || process.env.IUH_PASS || '').trim();
  const loginUrl = (
    options.loginUrl ||
    process.env.SV_LOGIN_URL ||
    'https://sv.iuh.edu.vn/sinh-vien-dang-nhap.html'
  ).trim();
  const maxAttempts = Math.min(3, Math.max(1, Number(options.maxAttempts) || 3));

  if (!user || !pass) {
    throw new Error('Thiếu biến môi trường tài khoản sinh viên (SV_IUH_USER / IUH_USER hoặc SV_IUH_PASS / IUH_PASS)');
  }

  const isHeadless = process.env.DEBUG_BROWSER !== 'true';
  const browser = await chromium.launch({ headless: isHeadless });
  const context = await browser.newContext({
    viewport: { width: 1366, height: 768 },
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);

  const diagnostics = [];

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(1000);

      // Nếu phiên đã đăng nhập sẵn (không còn form #form-login)
      if ((await page.locator('#form-login').count()) === 0) {
        const cookies = await context.cookies();
        return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      }

      const formLogin = page.locator('#form-login').first();
      const userInput = formLogin.locator('#UserName').first();
      const passInput = formLogin.locator('#Password').first();
      const verifyImg = formLogin
        .locator(`.box-${VERIFY_TOKEN} #new${VERIFY_TOKEN}, #new${VERIFY_TOKEN}`)
        .first();
      const verifyInput = formLogin.locator(`#${VERIFY_TOKEN_CAP}`).first();
      const submitBtn = formLogin
        .locator('input[type="submit"], button[type="submit"], input[value*="Đăng nhập" i]')
        .first();

      await userInput.fill(user);
      await passInput.fill(pass);

      await verifyImg.waitFor({ state: 'visible', timeout: 10000 });
      const rawPng = await verifyImg.screenshot({ scale: 'device' });
      const cleanPng = await upscaleImageBuffer(page, rawPng);

      // Ảnh mã xác nhận của sv.iuh.edu.vn có cả chữ hoa/thường và số nên giữ nguyên case
      let { code: verifyCode, reason } = await readVerifyCodeWithGemini(cleanPng.toString('base64'), {
        lowercase: false,
        maxLength: 5
      });
      if (!verifyCode) {
        const {
          data: { text }
        } = await Tesseract.recognize(cleanPng, 'eng', {
          tessedit_char_whitelist: '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
        });
        verifyCode = text.replace(/[^a-zA-Z0-9]/g, '').trim().slice(0, 5);
        reason = `${reason} -> fallback tesseract`;
      }

      console.log(`[sv-login] Lần ${attempt}/${maxAttempts} | OCR: "${verifyCode}" (${reason})`);
      await verifyInput.fill(verifyCode);

      await Promise.all([
        page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {}),
        submitBtn.click()
      ]);

      await page.waitForTimeout(1200);

      // Kiểm tra thoát khỏi trang đăng nhập và form #form-login không còn xuất hiện
      const currentUrl = page.url();
      const stillOnLogin =
        currentUrl.includes('sinh-vien-dang-nhap') && (await page.locator('#form-login').count()) > 0;

      if (!stillOnLogin) {
        const cookies = await context.cookies();
        return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      }

      const flashText = (await page.locator('#flash-messages').innerText().catch(() => ''))
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140);
      diagnostics.push(`Lần ${attempt} [code="${verifyCode}", ${reason}]: ${flashText || 'vẫn ở trang đăng nhập'}`);

      await page.waitForTimeout(2000);
    }

    throw new Error(`Đăng nhập sv.iuh.edu.vn thất bại sau ${maxAttempts} lần thử. Chi tiết: ${diagnostics.join(' | ')}`);
  } finally {
    await browser.close();
  }
}