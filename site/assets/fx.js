/* chimp.asm: loader for the home page's WebGL effects (fx-effects.js + vendor/vfx.js, VFX-JS, MIT).
   Waits for the page's load event and an idle moment, so the effects never delay the first paint,
   and loads nothing with prefers-reduced-motion or without WebGL 2. Any error is ignored: the page
   stays as plain HTML. */
(function () {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  if (reduce.matches) { return; }

  function hasWebGL2() {
    try {
      const gl = document.createElement("canvas").getContext("webgl2");
      if (!gl) { return false; }
      const lose = gl.getExtension("WEBGL_lose_context");
      if (lose) { lose.loseContext(); }
      return true;
    } catch (e) {
      return false;
    }
  }

  function go() {
    if (reduce.matches || !hasWebGL2()) { return; }
    import("./fx-effects.js").then(function (m) { return m.start(); }).catch(function () { /* stay plain */ });
  }

  function later() {
    if (window.requestIdleCallback) { window.requestIdleCallback(go, { timeout: 1500 }); } else { setTimeout(go, 200); }
  }

  if (document.readyState === "complete") { later(); } else { window.addEventListener("load", later, { once: true }); }
}());
