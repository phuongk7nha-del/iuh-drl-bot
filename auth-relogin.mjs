import { chromium } from 'playwright';
import Tesseract from 'tesseract.js';

async function upscaleImageBuffer(page, pngBuffer) {
  // Phóng to ảnh Captcha gấp 3 lần bằng Canvas trong trình duyệt để nét chữ rõ hơn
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

async function solveCaptchaWithGemini(base64Png) {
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
                  text: 'Look closely at this captcha image. It contains 5 alphanumeric characters (a-z, 0-9) with thin crossing lines and speckled background noise. Ignore the crossing lines and background dots. Return ONLY the 5 characters, no spaces, no punctuation, no markdown.'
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
    const cleaned = raw.replace(/[^a-zA-Z0-9]/g, '').toLowerCase().trim().slice(0, 5);
    if (cleaned.length >= 4) {
      return { code: cleaned, reason: `ok:${model}` };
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
      const captchaImg = page.locator('#captcha');
      const captchaInput = page.locator('#security_code');

      await userInput.fill(user);
      await passInput.fill(pass);

      const rawPng = await captchaImg.screenshot({ scale: 'device' });
      const cleanPng = await upscaleImageBuffer(page, rawPng);

      let { code: captchaCode, reason } = await solveCaptchaWithGemini(cleanPng.toString('base64'));
      if (!captchaCode) {
        const {
          data: { text }
        } = await Tesseract.recognize(cleanPng, 'eng', {
          tessedit_char_whitelist: '0123456789abcdefghijklmnopqrstuvwxyz'
        });
        captchaCode = text.replace(/[^a-zA-Z0-9]/g, '').toLowerCase().trim().slice(0, 5);
        reason = `${reason} -> fallback tesseract`;
      }

      console.log(`[relogin] Lần ${attempt}/3 | OCR: "${captchaCode}" (${reason})`);
      await captchaInput.fill(captchaCode);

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
      diagnostics.push(`Lần ${attempt} [code="${captchaCode}", ${reason}]: ${bodySnippet}`);

      await page.waitForTimeout(2500);
    }

    throw new Error(`Auto-relogin thất bại sau 3 lần thử. Chi tiết: ${diagnostics.join(' | ')}`);
  } finally {
    await browser.close();
  }
}