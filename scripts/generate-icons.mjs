/**
 * Rasterize assets/icon.svg into the four committed PNG icon sizes.
 *
 * Requires a Chromium-based browser and playwright-core (dev dependency).
 * Set BROWSER_PATH to override browser discovery. The generated PNGs are
 * committed to the repository, so end users and CI builds do not need a
 * browser or this script.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SVG_PATH = path.join(ROOT, 'assets', 'icon.svg');
const ICON_DIR = path.join(ROOT, 'icons');
const SIZES = [16, 32, 48, 128];

const candidates = [
  process.env.BROWSER_PATH,
  'C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/brave-browser',
  '/usr/bin/brave',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].filter(Boolean);

async function findBrowser() {
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  throw new Error('No Chromium-based browser found. Set BROWSER_PATH.');
}

async function main() {
  const svg = await fs.readFile(SVG_PATH, 'utf8');
  const browserPath = await findBrowser();
  const browser = await chromium.launch({
    executablePath: browserPath,
    headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-gpu']
  });

  try {
    const page = await browser.newPage({ viewport: { width: 256, height: 256 } });
    const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
    await page.setContent(
      `<!doctype html><html><body style="margin:0;background:#262626"><img id="icon" alt="" src="${dataUrl}"></body></html>`
    );
    await page.evaluate(async () => {
      const image = globalThis.document.getElementById('icon');
      if (!image.complete) {
        await new Promise((resolve, reject) => {
          image.addEventListener('load', resolve, { once: true });
          image.addEventListener('error', reject, { once: true });
        });
      }
      await image.decode();
    });

    await fs.mkdir(ICON_DIR, { recursive: true });
    for (const size of SIZES) {
      const base64 = await page.evaluate((pixelSize) => {
        const image = globalThis.document.getElementById('icon');
        const canvas = globalThis.document.createElement('canvas');
        canvas.width = pixelSize;
        canvas.height = pixelSize;
        const context = canvas.getContext('2d');
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = 'high';
        context.clearRect(0, 0, pixelSize, pixelSize);
        context.drawImage(image, 0, 0, pixelSize, pixelSize);
        return canvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
      }, size);
      const outputPath = path.join(ICON_DIR, `icon${size}.png`);
      await fs.writeFile(outputPath, Buffer.from(base64, 'base64'));
      console.log(`wrote ${path.relative(ROOT, outputPath)}`);
    }
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
