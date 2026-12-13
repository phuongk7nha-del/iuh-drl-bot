import { chromium } from 'playwright';
import Tesseract from 'tesseract.js';
import { preprocessImage } from './image-preprocessor.mjs';

function cleanCaptchaText(raw = '') {
  return String(raw || '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase()
    .trim()
    .slice(0, 5);
}

async function recognizeWithTesseract(pngBuffer) {
  const {
    data: { text }
  } = await Tesseract.recognize(pngBuffer, 'eng', {
    tessedit_char_whitelist: '0123456789abcdefghijklmnopqrstuvwxyz'
  });
  return cleanCaptchaText(text);
}

/**
 * Ưu tiên xử lý ảnh bằng image-preprocessor.mjs + Tesseract qua các biến thể
 * (đặc biệt biến thể đã khử gạch ngang/nhiễu). Nếu không ra mã hợp lệ mới gọi Gemini.
 */
async function solveCaptchaImageFirst(rawPngBuffer) {
  const prep = await preprocessImage(rawPngBuffer, {
    scale: 3,
    denoiseStrength: 1,
    removeHorizontalLines: true,
    thresholdBias: 0.12
  });

  // Thứ tự ưu tiên: bản đã khử gạch ngang & làm sạch -> bản ngưỡng thích ứng -> bản tương phản sạch
  const priorityIds = [
    '04_line_removed_clean',
    '03_denoised_threshold',
    '02_contrast_clean'
  ];
  const variantMap = new Map((prep.variants || []).map((v) => [v.id, v]));
  const orderedVariants = priorityIds
    .map((id) => variantMap.get(id))
    .filter((v) => v && v.pngBuffer);

  for (const variant of orderedVariants) {
    try {
      const code = await recognizeWithTesseract(variant.pngBuffer);
      if (code.length >= 4) {
        return { code, reason: `ok:img_ocr:${variant.id}` };
      }
    } catch {
      // Bỏ qua biến thể lỗi, thử biến thể kế tiếp
    }
  }

  // Fallback sang Gemini Vision API nếu xử lý ảnh + OCR chưa ra kết quả hợp lệ
  const fallbackVariant =
    variantMap.get('04_line_removed_clean') ||
    variantMap.get('02_contrast_clean') ||
    variantMap.get('01_upscaled');
  const geminiBase64 = fallbackVariant
    ? fallbackVariant.pngBuffer.toString('base64')
    : rawPngBuffer.toString('base64');

  const geminiResult = await solveCaptchaWithGemini(geminiBase64);
  if (geminiResult.code) {
    return { code: geminiResult.code, reason: `fallback:${geminiResult.reason}` };
  }

  return { code: '', reason: `img_ocr_miss -> ${geminiResult.reason}` };
}

async function solveCaptchaWithGemini(base64Png) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return { code: '', reason: 'no_api_key' };

  const models = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];
  let lastError = 'unknown';

  for (const model of models) {
    let res;
    try {
      res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(15000),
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
    } catch (err) {
      lastError = `${model} ${err.name || 'network_error'}`;
      continue;
    }

    if (!res.ok) {
      lastError = `${model} HTTP ${res.status}`;
      continue;
    }

    const data = await res.json();
    const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const cleaned = cleanCaptchaText(raw);
    if (cleaned.length >= 4) {
      return { code: cleaned, reason: `ok:${model}` };
    }
    lastError = `${model} empty_or_short`;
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
      const { code: captchaCode, reason } = await solveCaptchaImageFirst(rawPng);

      console.log(`[relogin] Lần ${attempt}/3 (${reason})`);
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

      diagnostics.push(`Lần ${attempt} (${reason})`);

      await page.waitForTimeout(2500);
    }

    throw new Error(`Auto-relogin thất bại sau 3 lần thử. Chi tiết: ${diagnostics.join(' | ')}`);
  } finally {
    await browser.close();
  }
}