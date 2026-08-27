#!/usr/bin/env node
/**
 * "A control that opens on hover is measured rather than reported UNKNOWN."
 *
 * That claim is about a real pointer in a real browser, so a scripted test
 * double cannot settle it — the double answers whatever it was told to. This
 * drives headless Chrome over CDP against a page served on localhost and
 * checks the sweep's actual verdicts.
 *
 * The page is ours on purpose, and the reason is worth writing down. The
 * capsule that ordered this work named brazilnut.ai's Features / Integrations /
 * Use Cases as hover menus. Measured 2026-08-27, they are not: they are
 * scroll-to-section buttons whose only hover behaviour is a Tailwind text
 * colour (`hover:text-foreground`). stripe.com genuinely has hover mega-menus,
 * but its triggers open on click as well, so the sweep measures them on the
 * click and the hover rescue — a fallback — never runs. Neither third-party
 * page exercises this path, so the fixture below does: a CSS-only `:hover`
 * menu with no click handler at all, which is the exact shape that looks
 * identical to a dead button from a click-only sweep.
 *
 * The negative control matters as much as the measurement. A second trigger on
 * the same page does nothing on either click or hover, and it must come back
 * UNMEASURED. Without it, a rescue that "passed everything" would look like a
 * rescue that works.
 *
 * Usage: node scripts/prove-hover.mjs   (expects `npm run build` first, and a
 * Chrome listening on --remote-debugging-port=9222)
 */
import http from 'node:http';
import { CdpDriver } from '../dist/prove/cdp.js';
import { sweep } from '../dist/prove/sweep.js';

const PAGE = `<!doctype html><meta charset="utf-8"><title>hover fixture</title>
<style>
  body { font: 16px system-ui; margin: 0; padding: 40px; }
  nav { display: flex; gap: 24px; }
  .item { position: relative; }
  /* No click handler anywhere. The panel exists only while a pointer rests on
     the trigger, which is precisely what a click-only sweep cannot see. */
  .panel {
    position: absolute; top: 100%; left: 0; width: 420px; height: 260px;
    background: #fff; border: 1px solid #333; padding: 16px;
    visibility: hidden; opacity: 0;
  }
  .item:hover .panel { visibility: visible; opacity: 1; }
</style>
<nav>
  <span class="item">
    <button id="products">Products</button>
    <div class="panel"><h2>Everything in Products</h2><p>Opened by hover alone.</p></div>
  </span>
  <span class="item">
    <button id="solutions">Solutions</button>
    <div class="panel"><h2>Everything in Solutions</h2><p>Opened by hover alone.</p></div>
  </span>
  <span class="item" id="toggleitem">
    <button id="toggle">Toggle</button>
    <div class="panel"><h2>Everything in Toggle</h2><p>Opens on hover, shuts on click.</p></div>
  </span>
  <button id="inert">Inert</button>
</nav>
<script>
  // Open on hover, shut on click. A real and common shape, and the ONLY one
  // that the hover rescue is the sole way to measure: the sweep's click moves
  // the pointer on (which opens the panel) and then presses (which shuts it),
  // so by the time anything is measured the page looks untouched.
  document.getElementById('toggleitem').addEventListener('click', function () {
    this.classList.add('shut');
  });
  document.getElementById('toggleitem').addEventListener('mouseleave', function () {
    this.classList.remove('shut');
  });
</script>
<style>#toggleitem.shut .panel { visibility: hidden; opacity: 0; }</style>`;

const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(PAGE);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;

let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  if (!ok) failures++;
};

const driver = new CdpDriver({});
try {
  const report = await sweep({ driver, url });
  const by = (name) => report.affordances.find((a) => a.name === name);
  const un = (name) => (report.unmeasured ?? []).find((a) => a.name === name);

  // A menu that opens on pointer-over and STAYS open is measured on the click
  // path, and correctly so: a real click moves the pointer onto the control
  // before it presses, which is what opens the panel. The sweep cannot tell
  // that apart from a press-driven menu, and does not pretend to — see the
  // README's limitations.
  for (const name of ['Products', 'Solutions']) {
    const a = by(name);
    check(
      `${name} is measured, not reported unmeasured`,
      a !== undefined,
      a === undefined ? un(name)?.reason : undefined,
    );
    const h = a?.measurement === undefined ? 0 : Math.round(a.measurement.visible.height);
    check(`${name}'s panel was really on screen`, h > 100, `${h}px tall`);
  }

  // The shape that ONLY the rescue can reach: opens on hover, shuts on click.
  // The sweep's click opens it and then immediately shuts it, so the page
  // looks untouched and a click-only sweep reports a dead button.
  {
    const a = by('Toggle');
    check(
      'a menu that shuts on click is still measured',
      a !== undefined,
      a === undefined ? un('Toggle')?.reason : undefined,
    );
    check('and it is recorded as hover-activated, not click', a?.activation === 'hover', a?.activation);
    const h = a?.measurement === undefined ? 0 : Math.round(a.measurement.visible.height);
    check("and its panel was really on screen", h > 100, `${h}px tall`);
  }

  // The negative control. A rescue that passes everything is not a rescue.
  check('the inert control is still reported unmeasured', by('Inert') === undefined);
  check(
    'and it says hovering revealed nothing perceptible',
    /nothing perceptible/.test(un('Inert')?.reason ?? ''),
    un('Inert')?.reason?.slice(0, 90),
  );

  check('the denominator is still whole', report.affordanceCount === 4, `count=${report.affordanceCount}`);
} finally {
  await driver.close();
  server.close();
}

console.log(failures === 0 ? '\nhover rescue: verified against a real browser' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
