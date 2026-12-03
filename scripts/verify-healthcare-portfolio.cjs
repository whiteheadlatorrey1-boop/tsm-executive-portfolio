'use strict';
// Local-only rendering and content checks. Never accesses the live synthetic app.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '..');
const pages = ['docs/index.html', 'docs/portfolio/index.html', 'docs/portfolio/healthcare.html', 'docs/portfolio/hc-office-manager.html', 'docs/portfolio/healthcare-summary.html', 'docs/portfolio/hc-office-manager-summary.html', 'docs/portfolio/healthcare-presenter.html', 'docs/portfolio/healthcare-readiness.html', 'index.html', 'transcript.html'];
// Page groups. The presenter/readiness companion pages and the original guided
// presentation still describe the November 17 synthetic fixture; the public
// app pages and indexes carry the current hosted-acceptance status.
const legacyPages = ['docs/portfolio/healthcare-presenter.html', 'docs/portfolio/healthcare-readiness.html', 'index.html', 'transcript.html'];
const appPages = ['docs/portfolio/healthcare.html', 'docs/portfolio/hc-office-manager.html', 'docs/portfolio/healthcare-summary.html', 'docs/portfolio/hc-office-manager-summary.html'];
const statusFor = file => legacyPages.includes(file) ? 'Synthetic workflow verified; pilot acceptance pending.'
  : appPages.includes(file) ? 'Hosted acceptance passed 11/26/2026; owner sign-off pending' : 'Pilot acceptance in progress';
// PHI/BAA boundary each current page must state, verbatim.
const baaFor = {
  'docs/portfolio/healthcare.html': ['no real patient data until a BAA is in place', 'A BAA and security review are required before any PHI is processed.'],
  'docs/portfolio/healthcare-summary.html': ['no real patient data until a BAA is in place', 'A BAA and security review are required before any PHI is processed.'],
  'docs/portfolio/hc-office-manager.html': ['no real patient data until a BAA is in place', 'a BAA and security review are required before any patient information.'],
  'docs/portfolio/hc-office-manager-summary.html': ['no real patient data until a BAA is in place', 'a BAA and security review are required before any patient information.'],
  'docs/index.html': ['Only after a business associate agreement is signed and the required safeguards are in place.']
};
// Claims no page may make, and credential-shaped strings no page may contain.
const forbiddenClaims = /HIPAA[- ](compliant|certified)|BAA (is )?(signed|in place) (with|for) |PHI[- ]ready/i;
const credentialShaped = /tsm_session=[A-Za-z0-9._-]{8,}|\b(sk|rk)-[A-Za-z0-9]{20,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|"(password|accessCode|access_code)"\s*:\s*"[^"]{6,}"/;
// Skin baseline: the current site design (main after the December 3, 2026 recordings).
const SKIN_BASELINE = '7acf3567da0c2f1507b182e8f5e17f1e086a1b29';
const evidence = process.env.PORTFOLIO_EVIDENCE_DIR || '/tmp/tsm-healthcare-portfolio-evidence-20261117';
const styles = text => text.match(/<style\b[^>]*>[\s\S]*?<\/style>/g) || [];
// Length of an MP4 from its movie header (mvhd), rounded to m:ss as the site labels it.
function mp4Length(file) {
  const b = fs.readFileSync(file), i = b.indexOf('mvhd');
  if (i < 0) throw new Error('no mvhd box in ' + file);
  const v1 = b[i + 4] === 1, scale = b.readUInt32BE(i + (v1 ? 24 : 16));
  const units = v1 ? Number(b.readBigUInt64BE(i + 28)) : b.readUInt32BE(i + 20);
  const secs = Math.round(units / scale);
  return Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0');
}
const recordings = Object.fromEntries(['healthcare', 'hc-office-manager'].map(slug => [slug, mp4Length(path.join(root, 'docs/portfolio/videos', slug + '-demo.mp4'))]));
const legacyRecording = /Earlier (demo|standalone|synthetic)|updated recording is coming|Replacement recording pending/;
let checks = 0;
const check = (condition, message) => { assert.ok(condition, message); checks++; };
(async () => {
  fs.mkdirSync(evidence, { recursive: true });
  const server = http.createServer((req, res) => {
    let target;
    try { target = path.resolve(root, '.' + decodeURIComponent(new URL(req.url, 'http://local').pathname)); }
    catch { res.writeHead(400).end(); return; }
    if (!target.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) { res.writeHead(404).end(); return; }
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.jpg': 'image/jpeg', '.png': 'image/png', '.mp4': 'video/mp4' }[path.extname(target)] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type }); fs.createReadStream(target).pipe(res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({ headless: true, ...(process.env.PORTFOLIO_CHROME ? { executablePath: process.env.PORTFOLIO_CHROME } : {}), args: ['--no-sandbox'] });
  const result = { automatedChecksOnly: true, acceptanceAttribution: 'User-run browser acceptance reviewed in ChatGPT; not re-performed by this test', screenshots: [], layouts: [] };
  try {
    for (const file of pages) {
      const current = fs.readFileSync(path.join(root, file), 'utf8');
      if (!file.endsWith('healthcare-presenter.html') && !file.endsWith('healthcare-readiness.html')) {
        const previous = execFileSync('git', ['show', SKIN_BASELINE + ':' + file], { cwd: root, encoding: 'utf8' });
        assert.deepEqual(styles(current), styles(previous), file + ': retain existing skin'); checks++;
      }
      check(!credentialShaped.test(current), file + ': no credential-shaped strings in the page source');
    }
    for (const width of [1280, 390]) for (const colorScheme of ['light', 'dark']) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme });
      // Local rendering only; font services and external destinations are not visited.
      await context.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
      const page = await context.newPage();
      const errors = []; page.on('pageerror', e => errors.push(e.message));
      for (const file of pages) {
        await page.goto(origin + '/' + file, { waitUntil: 'domcontentloaded' });
        await page.evaluate(() => document.fonts.ready);
        const body = await page.locator('body').innerText();
        check(body.toLowerCase().includes(statusFor(file).toLowerCase()), file + ': status');
        if (legacyPages.includes(file)) check(body.includes('$340') && body.includes('$22,420'), file + ': synthetic fixture values');
        else check(body.includes('All demo data is synthetic.'), file + ': synthetic data statement');
        // Full text, including collapsed FAQ answers that innerText omits.
        const fullText = (await page.locator('body').textContent()).replace(/\s+/g, ' ');
        for (const sentence of baaFor[file] || []) check(fullText.includes(sentence), file + ': PHI/BAA boundary "' + sentence + '"');
        check(!forbiddenClaims.test(fullText), file + ': no HIPAA/BAA/PHI readiness claim');
        check(!errors.length, file + ': no uncaught JavaScript errors: ' + errors.join('; '));
        const layout = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }));
        check(layout.scrollWidth <= layout.width + 1, file + ': horizontal overflow ' + JSON.stringify(layout));
        result.layouts.push({ file, width, colorScheme, ...layout });
        const links = await page.locator('a[href],video source[src],video[poster],img[src],script[src],link[rel="stylesheet"]').evaluateAll(els => els.map(el => el.getAttribute('href') || el.getAttribute('src') || el.getAttribute('poster')).filter(Boolean));
        for (const link of links) {
          if (/^(https?:|mailto:|data:|blob:)/i.test(link)) continue;
          const url = new URL(link, origin + '/' + file);
          const local = path.join(root, decodeURIComponent(url.pathname));
          check(fs.existsSync(local), file + ': missing local target ' + link);
          if (url.hash && url.pathname.endsWith('.html')) {
            const target = fs.readFileSync(local, 'utf8');
            const id = decodeURIComponent(url.hash.slice(1));
            check(target.includes('id="' + id + '"') || target.includes("id='" + id + "'"), file + ': missing anchor ' + link);
          }
        }
        if (file.endsWith('healthcare-presenter.html') || file.endsWith('healthcare-readiness.html')) {
          check(body.includes('HC-CLM-77412') && body.includes('doc-cb8a6600-n0'), file + ': identifiers');
          check(body.includes('1794942277839.json') && body.includes('ChatGPT'), file + ': attributed artifact');
          check(body.includes('historical case duplication') || body.includes('Historical case duplication'), file + ': remaining duplication gap');
          check(body.includes('measured accuracy'), file + ': proxy distinction');
          // Both companion pages state the December 3 recordings and no longer call them pending.
          check(body.includes('Healthcare Denial Review (' + recordings.healthcare + ')') && body.includes('HC Office Manager (' + recordings['hc-office-manager'] + ')') && body.includes('December 3, 2026'), file + ': December 3 recordings stated with real lengths');
          check(!/Capture pending|earlier standalone|Replacement recording|replacement-recording/i.test(body), file + ': no pending or earlier recording wording');
        }
        // The app page's current boundaries replace the November 17 fixture section.
        if (file === 'docs/portfolio/healthcare.html') {
          check(body.includes('walk 59 of 59') && body.includes('after-deploy 52 of 52') && body.includes('after-restart 52 of 52'), file + ': hosted acceptance results');
          check(body.includes('Clinical conclusions and recoverable revenue are never assessed.'), file + ': clinical and revenue boundary');
          check(body.includes('Nothing submits an appeal or contacts a payer or provider.'), file + ': no payer contact boundary');
        }
        // Re-recorded Healthcare demos (December 3, 2026): every label shows the
        // real file length and none still calls them earlier or pending.
        if (file === 'docs/index.html') for (const slug of Object.keys(recordings)) {
          const length = recordings[slug];
          await page.locator('button[data-slug="' + slug + '"]').click();
          const caption = await page.locator('#demo-cap').innerText();
          check(caption.includes(' · ' + length + ' · ') && !legacyRecording.test(caption), slug + ': current recording caption ' + caption);
          check((await page.locator('button[data-slug="' + slug + '"] span').innerText()).trim() === length, slug + ': demo list length');
          check((await page.locator('a[data-demo="' + slug + '"]').innerText()).trim() === '▶ Demo · ' + length, slug + ': card link reads Demo with length');
          check(!legacyRecording.test(body), slug + ': no earlier/pending recording wording on the home page');
          await page.locator('video').evaluateAll(els => els.forEach(v => v.pause()));
        }
        for (const slug of Object.keys(recordings)) if (file === 'docs/portfolio/' + slug + '.html') {
          check(body.includes('▶ ' + recordings[slug] + ' narrated demo'), file + ': narrated demo length');
          check((await page.locator('video').getAttribute('aria-label')).endsWith(', ' + recordings[slug]), file + ': video label length');
        }
        if (file === 'docs/portfolio/index.html') for (const slug of Object.keys(recordings)) {
          check((await page.locator('a.btn[href="' + slug + '.html#demo"]').innerText()).trim() === '▶ Demo', slug + ': portfolio index reads Demo');
          check(!/earlier|standalone/i.test(await page.locator('a.thumb[href="' + slug + '.html#demo"]').getAttribute('aria-label')), slug + ': portfolio thumbnail label is current');
        }
        if (colorScheme === 'light' && ['docs/portfolio/healthcare.html','docs/portfolio/healthcare-presenter.html','docs/portfolio/healthcare-readiness.html'].includes(file)) {
          const target = path.join(evidence, path.basename(file, '.html') + '-' + width + '.png');
          await page.screenshot({ path: target, fullPage: true }); result.screenshots.push(target);
        }
      }
      await context.close();
    }
    result.checks = checks;
    fs.writeFileSync(path.join(evidence, 'validation.json'), JSON.stringify(result, null, 2));
    console.log('PASS: ' + checks + ' checks; ' + result.layouts.length + ' layouts; ' + result.screenshots.length + ' local portfolio screenshots.');
    console.log('Evidence: ' + evidence);
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
