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
