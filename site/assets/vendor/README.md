# Vendored libraries

## VFX-JS — `vfx.js`

- Package: `@vfx-js/core` **1.7.0** (MIT, © The VFX-JS developers; license in `LICENSE-vfx-js.txt`).
- Source: https://github.com/fand/vfx-js · docs: https://amagi.dev/vfx-js/ · npm tarball:
  https://registry.npmjs.org/@vfx-js/core/-/core-1.7.0.tgz (SHA-256 of the tarball
  `4a4845d9d1435da43b67d2d811017829eb84165266afd9f4e20cf9cf766a474b`). The package has no
  runtime dependencies.
- Used only by the home page (`../fx.js` loads `../fx-effects.js`, which imports this file after
  the first paint). Not loaded with `prefers-reduced-motion: reduce` or without WebGL 2.
- Built once, offline, as a single minified ES module that exports only `VFX`
  (esbuild 0.28.2, Node 24, in WSL):

  ```bash
  mkdir /tmp/vfxbuild && cd /tmp/vfxbuild
  npm init -y && npm i @vfx-js/core@1.7.0 esbuild@0.28.2
  printf 'export { VFX } from "@vfx-js/core";\n' > entry.js
  npx esbuild entry.js --bundle --minify --format=esm --target=es2022 --legal-comments=none --outfile=vfx.js
  ```

- Result: 146,846 bytes (44,336 with `gzip -9`), ASCII only, LF.
  SHA-256 `1a7f0df7b5f344b117eda96b6f1bca9d7755f8c0a11628d6a51687ce3148d4c2`.
- Do not edit `vfx.js` by hand: to update it, rebuild with the command above and refresh the
  version, sizes and hashes here.
- `../fx-effects.js` relies on three details of 1.7.0's `dom-to-canvas` snapshot. Check them
  again (in `lib/esm/dom-to-canvas.js` and `lib/esm/vfx-player.js` of the package) before
  updating:
  1. `add()` on an element always snapshots it with `element.cloneNode(true)` and draws the
     clone's `outerHTML` as an SVG `<foreignObject>` image; it never uses the experimental
     html-in-canvas path (`drawElementImage`), which would move the live element into a
     `<canvas>`. The snapshot fonts are added by overriding `cloneNode` on the element.
  2. The styles are copied child by child (`el1.children[i]` to `el2.children[i]`), so extra
     nodes appended at the end of the clone are harmless.
  3. The snapshot uses `window.devicePixelRatio` uncapped (there is no option for it), and an
     image that fails to decode never settles the `add`/`update` promise (no `onerror`).
  4. To cancel margin collapsing, the snapshot (`bi()` in the minified build) walks down the
     clone's `firstElementChild` chain setting `margin-top: 0` and its `lastElementChild` chain
     setting `margin-bottom: 0`, stopping at the first element with padding, a border, an
     `overflow`, or a `flex`/`grid`/`flow-root`/`inline-block` display. Since the snapshot
     `<style>` is appended last, it is now the clone's `lastElementChild` and gets the
     `margin-bottom: 0` instead of the real last child. That is harmless for the elements
     effected today: `#hero-title` and the `.stat-value` numbers have no element children, `.term`
     has a border and `overflow: hidden` (the walk stops on it), and in the header logo
     (`.brand`, `inline-flex`, which the walk does not stop on) its only element child,
     `.brand-mark`, has no bottom margin to reset. An element whose last child relies on that
     reset would need the `<style>` moved elsewhere in the clone.
