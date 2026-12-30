import { chromium } from 'playwright';
import Tesseract from 'tesseract.js';

export const BOT_DISABLED = true;

function randomDelay(minMs, maxMs) {
  return Math.floor(minMs + Math.random() * (maxMs - minMs + 1));
}

function isFatalAuthError(errMsg) {
  const normalized = String(errMsg || '').toLowerCase();
  const fatalKeywords = [
    'bị khóa',
    'tạm khóa',
    'đã khóa',
    'quá số lần',
    'sai mật khẩu',
    'mật khẩu không đúng',
    'không đúng mật khẩu',
    'tài khoản không tồn tại',
    'too many requests',
    '429'
  ];
  return fatalKeywords.some((kw) => normalized.includes(kw));
}

/**
 * Chuẩn hóa chuỗi mã xác thực dạng hex 5 ký tự (0-9, a-f) cho cổng Đoàn IUH.
 * Trả về chuỗi rỗng nếu không đủ độ dài hoặc chứa ký tự ngoài hệ hex.
 */
export function normalizeHexCode(raw, expectedLength = 5) {
  const cleaned = String(raw || '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase();

  const mapped = cleaned
    .replace(/o/g, '0')
    .replace(/z/g, '2')
    .replace(/[li]/g, '1')
    .replace(/s/g, '5')
    .replace(/g/g, '9')
    .replace(/t/g, '7');

  if (mapped.length !== expectedLength) return '';
  return /^[0-9a-f]+$/.test(mapped) ? mapped : '';
}

async function upscaleImageBuffer(page, pngBuffer) {
  // Phóng to ảnh gấp 3 lần trên nền trắng bằng Canvas để nét chữ rõ hơn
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
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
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

/**
 * Tìm phần tử <img> chứa mã xác thực nằm gần ô nhập mã nhất trong DOM
 * và đợi ảnh tải xong hoàn toàn trước khi chụp.
 */
async function findNearestCodeImage(page, inputLocator) {
  await inputLocator.waitFor({ state: 'visible', timeout: 10000 });

  const found = await inputLocator.evaluate((input) => {
    document.querySelectorAll('img[data-code-target="1"]').forEach((el) => {
      el.removeAttribute('data-code-target');
    });

    let container = input.parentElement;
    for (let depth = 0; depth < 5 && container; depth++) {
      const imgs = Array.from(container.querySelectorAll('img')).filter((img) => {
        const rect = img.getBoundingClientRect();
        return rect.width >= 40 && rect.height >= 15;
      });
      if (imgs.length > 0) {
        // Ưu tiên ảnh rộng nhất để tránh nhầm icon làm mới (~16-24px)
        imgs.sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width);
        imgs[0].setAttribute('data-code-target', '1');
        return true;
      }
      container = container.parentElement;
    }
    return false;
  });

  if (!found) {
    throw new Error('Không tìm thấy ảnh mã xác thực cạnh ô nhập');
  }

  const imgLoc = page.locator('img[data-code-target="1"]').first();
  await imgLoc.waitFor({ state: 'visible', timeout: 10000 });
  await imgLoc.evaluate(
    (img) =>
      new Promise((resolve) => {
        if (img.complete && img.naturalWidth > 0) return resolve();
        img.addEventListener('load', resolve, { once: true });
        img.addEventListener('error', resolve, { once: true });
        setTimeout(resolve, 3500);
      })
  );

  return imgLoc;
}

async function readVerifyCodeWithGemini(
  base64Png,
  { lowercase = true, maxLength = 5, hexOnly = false } = {}
) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return { code: '', reason: 'no_api_key' };

  // Ưu tiên model Flash đầy đủ trước để giảm lỗi nhầm 0/o, 2/z; chỉ fallback sang lite khi gặp lỗi/quota
  const models = [
    'gemini-3.7-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash',
    'gemini-2.5-flash',
    'gemini-3.5-flash-lite'
  ];
  let lastError = 'unknown';

  const promptText = hexOnly
    ? `Read the exact ${maxLength}-character lowercase hexadecimal code in this image. Valid characters are ONLY digits 0-9 and letters a-f (never o, z, l, s, g). Ignore thin crossing lines and speckled dots. Return ONLY the ${maxLength} characters, no spaces, no punctuation, no markdown.`
    : `Read the exact 4 to ${maxLength} alphanumeric characters (A-Z, a-z, 0-9) in this image. Distinguish carefully between 0 and O, 1 and l, 2 and Z. Ignore thin crossing lines and speckled dots. Return ONLY the characters, no spaces, no punctuation, no markdown.`;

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
                  { text: promptText },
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
      lastError = `${model} fetch_err: ${err.message}`;
      continue;
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      lastError = `${model} HTTP ${res.status}: ${errText.slice(0, 120)}`;
      continue;
    }

    const data = await res.json();
    const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';

    if (hexOnly) {
      const normalized = normalizeHexCode(raw, maxLength);
      if (normalized) {
        return { code: normalized, reason: `ok:${model}` };
      }
      lastError = `${model} invalid_hex ("${raw.trim()}")`;
      continue;
    }

    const cleaned = raw.replace(/[^a-zA-Z0-9]/g, '').trim().slice(0, maxLength);
    const finalCode = lowercase ? cleaned.toLowerCase() : cleaned;
    if (finalCode.length >= 4) {
      return { code: finalCode, reason: `ok:${model}` };
    }
    lastError = `${model} empty_or_short ("${raw.trim()}")`;
  }

  return { code: '', reason: lastError };
}

async function extractFormError(page) {
  const selectors = [
    '#flash-messages',
    '.alert-danger',
    '.alert',
    '.text-danger',
    '.error',
    '[role="alert"]'
  ];
  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    if ((await loc.count()) > 0) {
      const txt = (await loc.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      if (txt) return txt.slice(0, 140);
    }
  }
  const formText = (await page.locator('form').first().innerText().catch(() => ''))
    .replace(/\s+/g, ' ')
    .trim();
  return formText ? formText.slice(0, 140) : 'vẫn ở trang đăng nhập';
}

async function createStealthContext(browser) {
  return browser.newContext({
    viewport: { width: 1366, height: 768 },
    locale: 'vi-VN',
    timezoneId: 'Asia/Ho_Chi_Minh',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  });
}

export async function reloginWithPlaywright(options = {}) {
  if (BOT_DISABLED) {
    throw new Error("BOT ĐÃ BỊ TẮT KHẨN CẤP (BOT_DISABLED=true). Từ chối mọi hành động đăng nhập vào trang sinh viên.");
  }
  const user = (process.env.IUH_USER || '').trim();
  const pass = (process.env.IUH_PASS || '').trim();
  const targetUrl = (
    process.env.TARGET_URL || 'https://doantn.iuh.edu.vn/doanvien.html@211@Tra-cuu'
  ).trim();
  const maxAttempts = Math.min(4, Math.max(1, Number(options.maxAttempts) || 4));

  if (!user || !pass) {
    throw new Error('Thiếu biến môi trường IUH_USER hoặc IUH_PASS');
  }

  const isHeadless = process.env.DEBUG_BROWSER !== 'true';
  const browser = await chromium.launch({
    headless: isHeadless,
    args: ['--disable-blink-features=AutomationControlled']
  });
  const context = await createStealthContext(browser);
  const page = await context.newPage();
  page.setDefaultTimeout(15000);

  const diagnostics = [];

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
      await page.waitForTimeout(randomDelay(600, 1100));

      if ((await page.locator('table.tblDoanvien').count()) > 0) {
        const cookies = await context.cookies(targetUrl);
        return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      }

      const userInput = page.locator('input[type="text"]:not(#security_code)').first();
      const passInput = page.locator('input[type="password"]').first();
      const verifyInput = page.locator('#security_code').first();
      const verifyImg = await findNearestCodeImage(page, verifyInput);

      await userInput.fill(user);
      await passInput.fill(pass);

      const rawPng = await verifyImg.screenshot({ scale: 'device' });
      const cleanPng = await upscaleImageBuffer(page, rawPng);

      let { code: verifyCode, reason } = await readVerifyCodeWithGemini(cleanPng.toString('base64'), {
        lowercase: true,
        maxLength: 5,
        hexOnly: true
      });

      if (!verifyCode) {
        const {
          data: { text }
        } = await Tesseract.recognize(cleanPng, 'eng', {
          tessedit_char_whitelist: '0123456789abcdef'
        });
        verifyCode = normalizeHexCode(text, 5);
        reason = `${reason} -> fallback tesseract`;
      }

      console.log(`[relogin] Lần ${attempt}/${maxAttempts} | OCR: "${verifyCode}" (${reason})`);

      // Nếu OCR không ra đủ 5 ký tự hex hợp lệ thì bỏ qua submit, tải lại ảnh mới ngay
      if (!verifyCode) {
        diagnostics.push(`Lần ${attempt} [ocr_invalid, ${reason}]`);
        await page.waitForTimeout(randomDelay(1000, 1800));
        continue;
      }

      await verifyInput.fill(verifyCode);
      await page.waitForTimeout(randomDelay(350, 750));

      const submitBtn = page
        .locator(
          'button[type="submit"], input[type="submit"], button:has-text("Đăng nhập"), input[value*="Đăng nhập" i]'
        )
        .first();

      await Promise.all([
        page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {}),
        submitBtn.click()
      ]);

      await page.waitForTimeout(randomDelay(900, 1400));

      if ((await page.locator('table.tblDoanvien').count()) > 0) {
        const cookies = await context.cookies(targetUrl);
        return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      }

      const errMsg = await extractFormError(page);
      diagnostics.push(`Lần ${attempt} [code="${verifyCode}", ${reason}]: ${errMsg}`);

      if (isFatalAuthError(errMsg)) {
        throw new Error(`Dừng relogin khẩn cấp để bảo vệ tài khoản: ${errMsg}`);
      }

      await page.waitForTimeout(randomDelay(1800, 3000));
    }

    throw new Error(`Auto-relogin thất bại sau ${maxAttempts} lần thử. Chi tiết: ${diagnostics.join(' | ')}`);
  } finally {
    await browser.close();
  }
}

/**
 * Đăng nhập tự động vào cổng sinh viên (sv.iuh.edu.vn) bằng Playwright,
 * trả về chuỗi cookie phiên hợp lệ để dùng gọi GetDanhSachLichTheoTuan.
 */
export async function loginSvWithPlaywright(options = {}) {
  if (BOT_DISABLED) {
    throw new Error("BOT ĐÃ BỊ TẮT KHẨN CẤP (BOT_DISABLED=true). Từ chối mọi hành động đăng nhập vào trang sinh viên.");
  }
  const user = (options.user || process.env.SV_IUH_USER || process.env.IUH_USER || '').trim();
  const pass = (options.pass || process.env.SV_IUH_PASS || process.env.IUH_PASS || '').trim();
  const loginUrl = (
    options.loginUrl ||
    process.env.SV_LOGIN_URL ||
    'https://sv.iuh.edu.vn/sinh-vien-dang-nhap.html'
  ).trim();
  // Giới hạn tối đa 3 lần thử để bảo vệ tài khoản sinh viên khỏi cơ chế tự khóa
  const maxAttempts = Math.min(3, Math.max(1, Number(options.maxAttempts) || 3));

  if (!user || !pass) {
    throw new Error('Thiếu biến môi trường tài khoản sinh viên (SV_IUH_USER / IUH_USER hoặc SV_IUH_PASS / IUH_PASS)');
  }

  const isHeadless = process.env.DEBUG_BROWSER !== 'true';
  const browser = await chromium.launch({
    headless: isHeadless,
    args: ['--disable-blink-features=AutomationControlled']
  });
  const context = await createStealthContext(browser);
  const page = await context.newPage();
  page.setDefaultTimeout(15000);

  const diagnostics = [];

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
      await page.waitForTimeout(randomDelay(600, 1100));

      // Nếu phiên đã đăng nhập sẵn (không còn form #form-login và không ở trang đăng nhập)
      const initialUrl = page.url().toLowerCase();
      if (!initialUrl.includes('dang-nhap') && (await page.locator('#form-login').count()) === 0) {
        const cookies = await context.cookies('https://sv.iuh.edu.vn');
        return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      }

      const formLogin = page.locator('#form-login').first();
      const userInput = formLogin.locator('#UserName').first();
      const passInput = formLogin.locator('#Password').first();
      const verifyInput = formLogin.locator('input[type="text"]:not(#UserName)').first();
      const verifyImg = await findNearestCodeImage(page, verifyInput);
      const submitBtn = formLogin
        .locator('input[type="submit"], button[type="submit"], input[value*="Đăng nhập" i]')
        .first();

      await userInput.fill(user);
      await passInput.fill(pass);

      const rawPng = await verifyImg.screenshot({ scale: 'device' });
      const cleanPng = await upscaleImageBuffer(page, rawPng);

      // Ảnh mã xác nhận của sv.iuh.edu.vn có cả chữ hoa/thường và số nên giữ nguyên case
      let { code: verifyCode, reason } = await readVerifyCodeWithGemini(cleanPng.toString('base64'), {
        lowercase: false,
        maxLength: 5,
        hexOnly: false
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

      if (verifyCode.length < 4) {
        diagnostics.push(`Lần ${attempt} [ocr_short="${verifyCode}", ${reason}]`);
        await page.waitForTimeout(randomDelay(1000, 1800));
        continue;
      }

      await verifyInput.fill(verifyCode);
      await page.waitForTimeout(randomDelay(350, 750));

      await Promise.all([
        page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {}),
        submitBtn.click()
      ]);

      await page.waitForTimeout(randomDelay(900, 1400));

      // Chỉ mở trang lịch tuần để xác thực khi đã thực sự rời khỏi trang đăng nhập
      const afterSubmitUrl = page.url().toLowerCase();
      const stillHasForm = (await page.locator('#form-login').count()) > 0;

      if (!afterSubmitUrl.includes('dang-nhap') && !stillHasForm) {
        await page
          .goto('https://sv.iuh.edu.vn/lich-theo-tuan.html', {
            waitUntil: 'domcontentloaded',
            timeout: 15000
          })
          .catch(() => {});

        const finalUrl = page.url().toLowerCase();
        if (!finalUrl.includes('dang-nhap') && (await page.locator('#form-login').count()) === 0) {
          const cookies = await context.cookies('https://sv.iuh.edu.vn');
          return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
        }
      }

      const errMsg = await extractFormError(page);
      diagnostics.push(`Lần ${attempt} [code="${verifyCode}", ${reason}]: ${errMsg}`);

      if (isFatalAuthError(errMsg)) {
        throw new Error(`Dừng đăng nhập sv.iuh.edu.vn khẩn cấp để bảo vệ tài khoản: ${errMsg}`);
      }

      await page.waitForTimeout(randomDelay(1800, 3200));
    }

    throw new Error(`Đăng nhập sv.iuh.edu.vn thất bại sau ${maxAttempts} lần thử. Chi tiết: ${diagnostics.join(' | ')}`);
  } finally {
    await browser.close();
  }
}