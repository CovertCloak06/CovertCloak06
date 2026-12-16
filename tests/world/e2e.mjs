// End-to-end check of the open-world build in headless Chromium (software WebGL).
// Not part of `node --test tests/world/*.test.mjs` (it needs a browser and takes minutes):
//   node tests/world/e2e.mjs [--out <screenshot folder>] [--port 8820] [--only name,name]
// It serves site/ itself, drives the game through window.__LLW in ?paused mode, fails on any
// console error, and saves screenshots to look at.
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; };
const OUT = path.resolve(arg('--out', path.join(tmpdir(), 'llw-e2e')));
const PORT = Number(arg('--port', '8820'));
const ONLY = arg('--only', '') ? new Set(arg('--only', '').split(',')) : null;
const URL_ = `http://127.0.0.1:${PORT}/last-light/world/index.html`;
mkdirSync(OUT, { recursive: true });

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' · ' + detail : ''}`); };

const server = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1', '--directory', path.join(ROOT, 'site')], { stdio: 'ignore' });
const stopServer = () => { try { server.kill('SIGTERM'); } catch { /* already gone */ } };
process.on('exit', stopServer);

async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(URL_); if (r.ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('http.server did not start');
}

const launchOpts = { args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] };
if (process.env.HTTPS_PROXY) launchOpts.proxy = { server: process.env.HTTPS_PROXY, bypass: 'localhost,127.0.0.1' };

function watch(page, errors) {
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + (e.stack || e.message)));
}

async function boot(page, query = '?paused') {
  await page.goto(URL_ + query);
  await page.waitForFunction(() => window.__LLW && (window.__LLW.ready || window.__LLW.error), null, { timeout: 180000 });
  const err = await page.evaluate(() => window.__LLW.error);
  if (err) throw new Error('boot error: ' + err);
}

/** Steps the paused game while letting async work (model loads, landmark builds) finish. */
async function settle(page, rounds = 12, frames = 3) {
  for (let i = 0; i < rounds; i++) {
    await page.evaluate((n) => window.__LLW.step(1 / 60, n), frames);
    await page.waitForTimeout(120);
  }
}
const S = (page) => page.evaluate(() => window.__LLW.state());
const shot = (page, name) => page.screenshot({ path: path.join(OUT, name + '.png') });
const want = (name) => !ONLY || ONLY.has(name);

async function main() {
  await waitForServer();
  const browser = await chromium.launch(launchOpts);
  try {
    // ---------------------------------------------------------------- desktop: core loop
    if (want('desktop')) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
      const page = await ctx.newPage();
      const errors = [];
      watch(page, errors);
      const t0 = Date.now();
      await boot(page);
      check('boot', true, `${((Date.now() - t0) / 1000).toFixed(1)} s`);
      await settle(page, 15);
      let s = await S(page);
      check('spawn near the colony', Math.hypot(s.x, s.z - 30) < 3, `at ${s.x.toFixed(1)}, ${s.z.toFixed(1)}, biome ${s.biome}, territory ${s.territory.owner}`);
      check('territory at spawn is the colony', s.territory.owner === 'player');
      const g = await page.evaluate(({ x, z }) => window.__LLW.groundAt(x, z), s);
      check('feet on the ground', Math.abs(s.y - g) < 0.05, `y ${s.y.toFixed(2)} ground ${g.toFixed(2)}`);
      await shot(page, '01-spawn');
      const st0 = await page.evaluate(() => window.__LLW.stats());
      check('chunks streamed', st0.chunks.loaded >= 9, `loaded ${st0.chunks.loaded}, queued ${st0.chunks.queued}, calls ${st0.renderer.calls}, tris ${st0.renderer.triangles}`);

      // Walk north toward the colony gate for two seconds.
      await page.evaluate(() => window.__LLW.setIntent({ x: 0, z: -1, run: true }));
      await page.evaluate(() => window.__LLW.step(1 / 60, 120));
      s = await S(page);
      check('walks', s.z < 30 - 5, `z ${s.z.toFixed(1)} speed ${s.speed.toFixed(2)}`);
      await page.evaluate(() => window.__LLW.setIntent({ x: 0, z: 0 }));
      await page.evaluate(() => window.__LLW.step(1 / 60, 30));
      await shot(page, '02-walked');

      // Harvest the scrap near the colony.
      const dep = (await page.evaluate(() => window.__LLW.deposits(36, 40, 4)))[0];
      check('a deposit by the colony', !!dep, dep ? `${dep.id} ${dep.resource}` : 'none');
      if (dep) {
        await page.evaluate(({ x, z }) => window.__LLW.teleport(x - 2, z, Math.PI / 2), dep);
        await settle(page, 4, 2);
        s = await S(page);
        check('deposit targeted', s.target && s.target.kind === 'deposit', JSON.stringify(s.target) + ' · ' + s.prompt);
        const before = s.inv[dep.resource];
        const r = await page.evaluate(() => window.__LLW.interact());
        check('harvest starts', r.type === 'harvest', r.type);
        await page.evaluate(() => window.__LLW.step(1 / 60, 30));
        await shot(page, '03-harvesting');
        await page.evaluate(() => window.__LLW.step(1 / 60, 70));
        s = await S(page);
        check('harvest yields', s.inv[dep.resource] >= before + 10, `${dep.resource} ${before} -> ${s.inv[dep.resource]}`);
        await page.evaluate(() => window.__LLW.interact()); // stop the next cycle
      }

      // Fort Bastion: discovery, dialog, donate, trade, join.
      const pts = await page.evaluate(() => window.__LLW.points());
      const gate = pts.find((p) => p.landmarkId === 'fort_bastion' && p.kind === 'settlement');
      check('fort has a settlement point', !!gate);
      if (gate) {
        const rep0 = (await S(page)).rep.vanguard;
        const out = { x: gate.x - (-70), z: gate.z - 300 };
        const len = Math.hypot(out.x, out.z) || 1;
        const sx = gate.x + (out.x / len) * 1.2, sz = gate.z + (out.z / len) * 1.2;
        await page.evaluate(({ x, z, yaw }) => window.__LLW.teleport(x, z, yaw), { x: sx, z: sz, yaw: Math.atan2(gate.x - sx, gate.z - sz) });
        await settle(page, 20, 2);
        s = await S(page);
        check('fort discovered', s.discovered.includes('fort_bastion'), `vanguard rep ${rep0} -> ${s.rep.vanguard}`);
        check('discovery standing', s.rep.vanguard >= rep0 + 2);
        await page.evaluate(() => window.__LLW.camera(null, 18, 14));
        await settle(page, 6, 1);
        await shot(page, '04-fort-bastion');
        check('settlement targeted', s.target && s.target.kind === 'settlement', JSON.stringify(s.target));
        await page.evaluate(() => window.__LLW.give({ ferrite: 40, salvage: 40, biomass: 20 }));
        let d = await page.evaluate(() => window.__LLW.interact());
        check('dialog opens', d.type === 'dialog' && d.dialog, d.dialog ? d.dialog.actions.join(' | ') : d.type);
        await page.evaluate(() => window.__LLW.render());
        await shot(page, '05-dialog');
        if (d.dialog) {
          const idx = (re) => d.dialog.actions.findIndex((a) => re.test(a));
          const repBefore = (await S(page)).rep.vanguard;
          await page.evaluate((i) => window.__LLW.dialogAction(i), idx(/^Offer/));
          s = await S(page);
          check('donation raises standing', s.rep.vanguard >= repBefore + 5, `${repBefore} -> ${s.rep.vanguard}, ferrite ${s.inv.ferrite}`);
          d = { dialog: s.dialog && { actions: s.dialog.actions.map((a) => a.label) } };
          const salvage0 = s.inv.salvage, ferrite0 = s.inv.ferrite;
          await page.evaluate((i) => window.__LLW.dialogAction(i), idx(/^Trade 20 Salvage/));
          s = await S(page);
          check('trade', s.inv.salvage === salvage0 - 20 && s.inv.ferrite === ferrite0 + 12, `salvage ${salvage0} -> ${s.inv.salvage}, ferrite ${ferrite0} -> ${s.inv.ferrite}`);
          d = { dialog: s.dialog && { actions: s.dialog.actions.map((a) => a.label) } };
          await page.evaluate((i) => window.__LLW.dialogAction(i), idx(/^Join/));
          s = await S(page);
          check('join the Vanguard', s.allegiance === 'vanguard', `allegiance ${s.allegiance}`);
          await page.evaluate(() => window.__LLW.closeDialog());
        }
      }

      // Save, reload, compare.
      s = await S(page);
      const saved = await page.evaluate(() => window.__LLW.save());
      check('save', saved && saved.ok, `${saved && saved.bytes} bytes`);
      await page.reload();
      await page.waitForFunction(() => window.__LLW && (window.__LLW.ready || window.__LLW.error), null, { timeout: 180000 });
      const s2 = await S(page);
      check('reload keeps position', Math.hypot(s2.x - s.x, s2.z - s.z) < 0.6, `${s.x.toFixed(1)},${s.z.toFixed(1)} -> ${s2.x.toFixed(1)},${s2.z.toFixed(1)}`);
      check('reload keeps inventory', JSON.stringify(s2.inv) === JSON.stringify(s.inv), JSON.stringify(s2.inv));
      check('reload keeps allegiance and discoveries', s2.allegiance === s.allegiance && s.discovered.every((id) => s2.discovered.includes(id)));

      // Defect, then found a faction.
      await page.evaluate(() => window.__LLW.faction.leave());
      await page.evaluate(() => window.__LLW.give({ salvage: 80, ferrite: 60 }));
      await page.evaluate(() => window.__LLW.faction.found('Ember Pact'));
      s = await S(page);
      check('found a faction', s.player.founded && s.allegiance === 'player', `${s.player.name} founded=${s.player.founded}`);

      // Build: the menu (B), a claim beacon placed with the ghost (R turns it, E builds), an
      // extractor that snaps onto a deposit and fills while time passes, collect, save and reload.
      await page.evaluate(() => window.__LLW.give({ ferrite: 200, salvage: 200, crystal: 40 }));
      await page.keyboard.press('KeyB');
      await settle(page, 1, 1);
      s = await S(page);
      check('build menu opens with B', s.dialog && s.dialog.title === 'Build' && s.dialog.actions.length >= 2, s.dialog ? s.dialog.actions.map((a) => a.label).join(' | ') : 'no dialog');
      await shot(page, '14-build-menu');
      await page.evaluate(() => window.__LLW.dialogAction(0));
      s = await S(page);
      check('placement starts', s.placing && s.placing.kind === 'beacon' && !s.modal, JSON.stringify(s.placing));
      const spot = await page.evaluate(() => {
        const L = window.__LLW;
        for (const radius of [160, 200, 240]) {
          for (let a = 0; a < 360; a += 7) {
            const x = Math.sin(a * Math.PI / 180) * radius, z = -Math.cos(a * Math.PI / 180) * radius;
            if (L.build.check('beacon', x, z).ok && !L.territory.controlAt(x, z).owner) return { x, z };
          }
        }
        return null;
      });
      check('unclaimed ground takes a beacon', !!spot, JSON.stringify(spot));
      if (spot) {
        await page.evaluate(({ x, z }) => window.__LLW.teleport(x, z - 5.1, 0), spot);   // facing +z, the ghost stands on the spot
        await settle(page, 12, 2);
        s = await S(page);
        check('the ghost can build there', s.placing && s.placing.spot && s.placing.spot.ok, JSON.stringify(s.placing) + ' · ' + s.prompt);
        await page.keyboard.press('KeyR');
        await settle(page, 1, 1);
        const rot = (await S(page)).placing.rot;
        await page.evaluate(() => window.__LLW.camera(200, 24, 16));
        await settle(page, 2, 1);
        await shot(page, '15-beacon-ghost');
        await page.keyboard.press('KeyE');
        await settle(page, 4, 2);
        s = await S(page);
        const beacon = s.structures.find((b) => b.kind === 'beacon');
        check('E builds the beacon', beacon && !s.placing && Math.abs(rot) > 0.7, `${JSON.stringify(beacon)} rot ${rot.toFixed(2)} · ferrite ${s.inv.ferrite}`);
        check('the beacon claims the ground', s.territory.owner === 'player', `owner ${s.territory.owner}`);
        await page.evaluate(() => window.__LLW.teleport(window.__LLW.state().x - 9, window.__LLW.state().z - 9, Math.PI * 0.25));
        await settle(page, 4, 2);
        await page.evaluate(() => window.__LLW.camera(45, 18, 14));
        await settle(page, 3, 2);
        await shot(page, '16-beacon');
      }
      const rig = await page.evaluate(() => {
        const L = window.__LLW;
        for (const r of [60, 140, 260, 420]) {
          for (const d of L.deposits(0, 0, r)) if (L.build.check('extractor', d.x, d.z).ok) return d;
        }
        return null;
      });
      check('a deposit takes an extractor', !!rig, rig ? `${rig.id} ${rig.resource}` : 'none');
      if (rig) {
        await page.evaluate(() => window.__LLW.build.openMenu());
        await page.evaluate(() => window.__LLW.dialogAction(1));
        await page.evaluate(({ x, z }) => window.__LLW.teleport(x - 1.5, z - 5.3, 0), rig);   // 1.5 m off: it snaps
        await settle(page, 12, 2);
        s = await S(page);
        check('the extractor ghost snaps onto the deposit', s.placing && s.placing.spot && s.placing.spot.ok && Math.hypot(s.placing.spot.x - rig.x, s.placing.spot.z - rig.z) < 0.01, JSON.stringify(s.placing));
        const built = await page.evaluate(() => window.__LLW.build.confirm());
        check('the extractor is built', built.ok, JSON.stringify(built));
        await page.evaluate(() => window.__LLW.step(0.1, 300));                    // 30 game seconds
        s = await S(page);
        const ex = s.structures.find((b) => b.kind === 'extractor');
        check('the extractor fills', ex && ex.stock >= 3, JSON.stringify(ex));
        await page.evaluate(() => window.__LLW.camera(160, 20, 12));
        await settle(page, 3, 2);
        await shot(page, '17-extractor');
        const have = s.inv[rig.resource];
        await page.evaluate(({ x, z }) => window.__LLW.teleport(x, z - 3.2, 0), rig);
        await settle(page, 4, 2);
        s = await S(page);
        check('the extractor is targeted', s.target && s.target.kind === 'structure', JSON.stringify(s.target) + ' · ' + s.prompt);
        await page.keyboard.press('KeyE');
        await settle(page, 2, 1);
        s = await S(page);
        check('E collects the stockpile', s.inv[rig.resource] >= have + 3, `${rig.resource} ${have} -> ${s.inv[rig.resource]}`);
      }
      const savedBuild = await page.evaluate(() => window.__LLW.save());
      await page.reload();
      await page.waitForFunction(() => window.__LLW && (window.__LLW.ready || window.__LLW.error), null, { timeout: 180000 });
      s = await S(page);
      check('structures survive a reload', savedBuild.ok && s.structures.length === (spot ? 1 : 0) + (rig ? 1 : 0), JSON.stringify(s.structures));
      if (spot) check('the claim survives a reload', (await page.evaluate(({ x, z }) => window.__LLW.territory.controlAt(x, z).owner, spot)) === 'player');
      const ex2 = s.structures.find((b) => b.kind === 'extractor');
      if (ex2) {
        const d = await page.evaluate((id) => window.__LLW.build.dismantle(id), ex2.id);
        check('dismantle refunds half', d.ok && d.refund && d.refund.ferrite === 15, JSON.stringify(d));
      }

      // The crash site, the map and the factions panel.
      await page.evaluate(() => window.__LLW.teleport(70, -150, Math.PI * 0.85));
      await settle(page, 25, 2);
      await page.evaluate(() => window.__LLW.camera(170, 22, 18));
      await settle(page, 4, 1);
      await shot(page, '06-crash-site');
      await page.keyboard.press('KeyM');
      await settle(page, 2, 1);
      await shot(page, '07-map');
      await page.keyboard.press('Escape');
      await page.keyboard.press('KeyM');
      await settle(page, 1, 1);
      await page.keyboard.press('KeyU');
      await settle(page, 2, 1);
      await shot(page, '08-factions');
      await page.keyboard.press('KeyU');
      await settle(page, 1, 1);

      // Other biomes, and the quality tiers.
      for (const [name, x, z, yawDeg] of [['09-spire', 260, 60, 70], ['10-marsh', -260, 300, 220], ['11-obsidian', -200, -360, 330], ['12-dunes', -380, -110, 250]]) {
        await page.evaluate(({ x, z }) => window.__LLW.teleport(x, z), { x, z });
        await settle(page, 20, 2);
        await page.evaluate((y) => window.__LLW.camera(y, 16, 20), yawDeg);
        await settle(page, 3, 1);
        await shot(page, name);
      }
      for (const q of ['high', 'low', 'medium']) {
        await page.evaluate((id) => window.__LLW.setQuality(id), q);
        await settle(page, 6, 2);
        const st = await page.evaluate(() => window.__LLW.stats());
        check(`quality ${q}`, true, `calls ${st.renderer.calls}, tris ${st.renderer.triangles}, chunks ${st.chunks.loaded}`);
        if (q === 'high') await shot(page, '13-high');
      }
      check('desktop: no console errors', errors.length === 0, errors.slice(0, 5).join(' || '));
      await ctx.close();
    }

    // ---------------------------------------------------------------- phone
    if (want('phone')) {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36' });
      const page = await ctx.newPage();
      const errors = [];
      watch(page, errors);
      await boot(page);
      await settle(page, 12);
      const s = await S(page);
      check('phone picks the low tier', s.quality === 'low', s.quality);
      await page.touchscreen.tap(195, 300);
      await settle(page, 30, 2);
      const s2 = await S(page);
      check('tap to move', Math.hypot(s2.x - s.x, s2.z - s.z) > 1, `${s.x.toFixed(1)},${s.z.toFixed(1)} -> ${s2.x.toFixed(1)},${s2.z.toFixed(1)}`);
      await shot(page, '20-phone');
      check('phone: no console errors', errors.length === 0, errors.slice(0, 5).join(' || '));
      await ctx.close();
    }

    // ---------------------------------------------------------------- real time
    if (want('realtime')) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
      const page = await ctx.newPage();
      const errors = [];
      watch(page, errors);
      await boot(page, '?quality=low');
      await page.evaluate(() => window.__LLW.setIntent({ x: 0.3, z: -1, run: true }));
      await page.waitForTimeout(5000);
      const st = await page.evaluate(() => window.__LLW.stats());
      const s = await S(page);
      check('real-time loop runs', s.time > 2, `game time ${s.time.toFixed(1)} s, ${st.fps.toFixed(1)} fps in software WebGL`);
      check('realtime: no console errors', errors.length === 0, errors.slice(0, 5).join(' || '));
      await ctx.close();
    }
  } finally {
    await browser.close();
    stopServer();
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed · screenshots in ${OUT}`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((err) => { console.error(err); stopServer(); process.exitCode = 1; });
