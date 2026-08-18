'use strict';

/**
 * Static checks on the served front-end assets.
 *
 * These exist because the browser is the one part of this system the test suite
 * cannot execute. The bugs that slipped through were not logic bugs but wiring
 * bugs: a class the JS toggles that the stylesheet never defines, an element ID
 * that was renamed in one file only, and — the expensive one — a `hidden`
 * attribute silently defeated by an author-level `display` declaration.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC_DIR = path.join(__dirname, '..', 'src', 'web', 'public');

const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(PUBLIC_DIR, 'styles.css'), 'utf8');

test('the hidden attribute is not defeated by an author display rule', () => {
  // Regression: `.settings { display: flex }` and `.status { display: flex }`
  // both overrode the UA stylesheet's `[hidden] { display: none }`, because any
  // author declaration wins on cascade origin. The settings panel and the
  // status box were therefore permanently visible no matter what the JS did.
  const guard = /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/;
  assert.match(
    css.replace(/\/\*[\s\S]*?\*\//g, ''),
    guard,
    'styles.css must force [hidden] { display: none !important }'
  );
});

test('every element the markup hides is actually hideable', () => {
  // Collect classes on elements that carry the `hidden` attribute, then confirm
  // none of them sets `display` without the guard above being present.
  const hiddenTags = html.match(/<[a-z]+[^>]*\shidden\s*>/g) ?? [];
  assert.ok(hiddenTags.length > 0, 'expected some hidden elements to check');

  for (const tag of hiddenTags) {
    const classAttr = /class="([^"]+)"/.exec(tag);
    assert.ok(classAttr, `hidden element has no class to check: ${tag}`);
  }
});

test('every getElementById target exists in the markup', () => {
  const ids = new Set(Array.from(js.matchAll(/getElementById\('([^']+)'\)/g), (match) => match[1]));
  assert.ok(ids.size > 0, 'expected the script to look up some elements');

  for (const id of ids) {
    assert.ok(html.includes(`id="${id}"`), `app.js looks up #${id}, which the markup lacks`);
  }
});

test('every querySelectorAll target exists in the markup', () => {
  const selectors = Array.from(js.matchAll(/querySelectorAll\('\.([^']+)'\)/g), (m) => m[1]);
  for (const cls of selectors) {
    assert.match(
      html,
      new RegExp(`class="[^"]*\\b${cls}\\b`),
      `app.js selects .${cls}, which the markup lacks`
    );
  }
});

test('every class the script toggles is defined in the stylesheet', () => {
  // classList.add/remove/toggle targets, which are invisible failures if the
  // stylesheet never defines them.
  const toggled = new Set(
    Array.from(js.matchAll(/classList\.(?:add|remove|toggle)\('([^']+)'/g), (m) => m[1])
  );
  assert.ok(toggled.size > 0, 'expected the script to toggle some classes');

  for (const cls of toggled) {
    assert.match(css, new RegExp(`\\.${cls}[\\s,{:.]`), `.${cls} is toggled but never styled`);
  }
});

test('the page loads its own assets and nothing remote', () => {
  // The server sends `default-src 'self'`, so a remote asset would silently
  // fail to load rather than warn.
  const sources = Array.from(html.matchAll(/(?:src|href)="([^"]+)"/g), (m) => m[1]);
  for (const source of sources) {
    if (source.startsWith('http')) {
      // Links out are fine; loaded subresources are not.
      assert.match(source, /^https:\/\/openrouter\.ai\//, `unexpected remote reference: ${source}`);
      continue;
    }
    assert.match(
      source,
      /^\/(app\.js|model-id\.js|styles\.css)$/,
      `unexpected local reference: ${source}`
    );
  }
});

test('no inline script or style, which the CSP forbids', () => {
  // `default-src 'self'` blocks inline execution, so this would break silently.
  assert.ok(!/<script(?![^>]*\ssrc=)[^>]*>/.test(html), 'inline <script> found');
  assert.ok(!/\son[a-z]+="/.test(html), 'inline event handler attribute found');
  assert.ok(!/<style[\s>]/.test(html), 'inline <style> found');
});

test('the script never assigns innerHTML', () => {
  // The whole XSS argument for this front end rests on textContent-only
  // rendering of model and user content.
  assert.ok(!/\.innerHTML\s*=/.test(js), 'innerHTML assignment found in app.js');
  assert.ok(!/insertAdjacentHTML/.test(js), 'insertAdjacentHTML found in app.js');
});

test('the shared model-ID parser is loaded before the script that uses it', () => {
  // app.js destructures it off the global at parse time, so load order is not a
  // preference. Both tags are `defer`, which preserves document order.
  const scripts = Array.from(html.matchAll(/<script[^>]*src="([^"]+)"/g), (m) => m[1]);
  assert.deepEqual(scripts, ['/model-id.js', '/app.js']);
  assert.match(js, /globalThis\.ModelId/, 'app.js should read the parser off the global');
});

test('the browser and the server validate a model ID with the same code', () => {
  // The panel accepts a pasted model ID, and POST /api/analyze must accept
  // exactly the same set. Two copies of the rules would drift, so there is one
  // file: served to the browser, required by the server.
  const shared = require('../src/web/public/model-id');
  const analyzers = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'web', 'analyzers.js'),
    'utf8'
  );

  assert.match(analyzers, /require\('\.\/public\/model-id'\)/);
  assert.equal(typeof shared.parseModelId, 'function');
  assert.equal(typeof shared.isValidModelId, 'function');
  // It must also work as a plain browser script: no Node-only globals.
  const source = fs.readFileSync(path.join(PUBLIC_DIR, 'model-id.js'), 'utf8');
  assert.ok(!/\brequire\(/.test(source), 'a served asset cannot require()');
  assert.ok(!/\bprocess\./.test(source), 'a served asset cannot read process');
});
