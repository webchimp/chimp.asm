/* chimp.asm: WebGL effects for the home page only, drawn with VFX-JS (vendor/vfx.js, MIT).
   Imported by fx.js after the first paint, only without prefers-reduced-motion and with WebGL 2.
   - hero title: a short glitch / RGB shift on load and on hover;
   - hero terminal: a gentle CRT look (scanlines, slight bloom, slight chromatic aberration);
   - header logo: a glitch on hover;
   - key numbers: a reveal when they scroll into view.
   The HTML stays the source of truth: the title, the terminal and the logo stay visible and the
   canvas (pointer-events: none) only draws on top of them; the numbers are hidden only until their
   reveal ends. Any error undoes everything (the page simply stays as it is).
   No network: the only fetches are this site's own fonts, already in the browser cache. */

const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)");
const DPR = Math.min(window.devicePixelRatio || 1, 2);

/* ---------- shaders (GLSL ES 3.0; VFX-JS adds #version 300 es) ---------- */

const HEADER = `
precision highp float;
uniform vec2 resolution;
uniform vec2 offset;
uniform float time;
uniform sampler2D src;
uniform float clipTop;
uniform float dpr;
out vec4 outColor;
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
vec4 tex(vec2 uv) {
  if (uv.x < 0. || uv.x > 1. || uv.y < 0. || uv.y > 1.) { return vec4(0.); }
  return texture(src, uv);
}
`;

// Title and logo. Idle (amount = 0) it draws nothing, so the real text shows. While glitching it
// paints the element's box opaque with the page background and the text with its red and blue
// channels pulled apart and a few horizontal slices shifted.
const GLITCH = HEADER + `
uniform float amount;
uniform float seed;
uniform float strength;
uniform vec3 bg;
void main() {
  vec2 uv = (gl_FragCoord.xy - offset) / resolution;
  if (amount <= 0.001 || 1. - uv.y < clipTop) { discard; }
  float px = dpr / resolution.x * strength;
  float tick = floor(time * 20.);
  float band = floor((1. - uv.y) * 6. + hash(vec2(tick, seed)) * 2.);
  float on = step(.62, hash(vec2(band, tick + seed)));
  float shift = on * (hash(vec2(band + 7., tick)) - .5) * 22. * px * amount;
  float split = (1.5 + 2.5 * hash(vec2(tick, seed + 3.))) * px * amount;
  vec2 u = vec2(uv.x + shift, uv.y);
  vec4 cr = tex(u + vec2(split, 0.));
  vec4 cg = tex(u);
  vec4 cb = tex(u - vec2(split, 0.));
  outColor = vec4(mix(bg.r, cr.r, cr.a), mix(bg.g, cg.g, cg.a), mix(bg.b, cb.b, cb.a), 1.);
}
`;

// Hero terminal. Drawn over the live terminal: it never changes the text pixels themselves, only
// darkens the background between them (scanlines, vignette) and adds a faint glow and colour
// fringes around the text, so the contrast of the text itself is untouched.
const CRT = HEADER + `
uniform vec3 bg;
float ink(vec4 c) { return c.a * smoothstep(.06, .3, distance(c.rgb, bg)); }
void main() {
  vec2 uv = (gl_FragCoord.xy - offset) / resolution;
  if (1. - uv.y < clipTop) { discard; }
  vec4 c = texture(src, uv);
  if (c.a < .5) { discard; }
  float k = ink(c);
  vec2 px = dpr / resolution;

  vec3 glow = vec3(0.);
  for (int i = 0; i < 8; i++) {
    float a = float(i) * .785398 + .39;
    vec2 d = vec2(cos(a), sin(a));
    vec4 s1 = texture(src, uv + d * px * 2.);
    vec4 s2 = texture(src, uv + d * px * 4.5);
    glow += s1.rgb * ink(s1) * .6 + s2.rgb * ink(s2) * .4;
  }
  glow = glow / 8. * .25 * (1. - k * .7);

  float ca = (.5 + 1.2 * abs(uv.x - .5)) * px.x;
  vec4 l = texture(src, uv - vec2(ca, 0.));
  vec4 r = texture(src, uv + vec2(ca, 0.));
  vec3 fringe = vec3(l.r, l.g * .15, l.b * .35) * ink(l) * (1. - k) * .28
              + vec3(r.r * .15, r.g * .45, r.b) * ink(r) * (1. - k) * .28;

  float y = (1. - uv.y) * resolution.y / dpr;
  float scan = step(2., mod(y, 3.)) * .14;
  vec2 v = (uv - .5) * vec2(1., 1.15);
  float vignette = smoothstep(.42, .78, length(v)) * .22;
  float roll = smoothstep(.0, .06, .06 - abs(fract((1. - uv.y) + time * .05) - .5)) * .018;

  float dark = (scan + vignette) * (1. - k);
  vec3 light = glow + fringe + vec3(roll);
  float a = clamp(dark + max(light.r, max(light.g, light.b)), 0., 1.);
  if (a < .002) { discard; }
  outColor = vec4(light / a, a);
}
`;

// Key numbers. The real number is hidden (opacity 0) until the reveal ends: a sweep from the left
// with a ragged, colour-split edge.
const REVEAL = HEADER + `
uniform float prog;
void main() {
  vec2 uv = (gl_FragCoord.xy - offset) / resolution;
  if (prog <= 0. || 1. - uv.y < clipTop) { discard; }
  float row = floor((1. - uv.y) * resolution.y / dpr / 3.);
  float edge = prog * 1.5 - .2 + (hash(vec2(row, floor(time * 24.))) - .5) * .15;
  if (uv.x > edge) { discard; }
  float near = 1. - smoothstep(0., .12, edge - uv.x);
  float split = near * 5. * dpr / resolution.x;
  vec4 cr = tex(uv + vec2(split, 0.));
  vec4 cg = tex(uv);
  vec4 cb = tex(uv - vec2(split, 0.));
  float a = max(cr.a, max(cg.a, cb.a));
  if (a < .01) { discard; }
  outColor = vec4(cr.r * cr.a / a, cg.g * cg.a / a, cb.b * cb.a / a, a);
}
`;

/* ---------- helpers ---------- */

function rgb(color) {
  const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/.exec(color || "");
  return m ? [m[1] / 255, m[2] / 255, m[3] / 255] : [0.04, 0.04, 0.04];
}

async function dataUrl(path) {
  const blob = await (await fetch(new URL(path, import.meta.url))).blob();
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = reject;
    fr.readAsDataURL(blob);
  });
}

/* VFX-JS draws an element from a snapshot (an SVG <foreignObject> image), and an SVG image cannot
   use the page's web fonts. So each element gets a <style> child with the same fonts as data: URLs
   under alias names (fx-geist, fx-geist-mono), and its font stacks list the alias right after the
   real family. On the page the real family is loaded, so the alias is never used or decoded; in the
   snapshot only the alias exists, so it matches the page. All of it is undone on teardown. */
function makeFonts(sans, mono) {
  const css = (fam, url) => `@font-face{font-family:"${fam}";src:url(${url}) format("woff2");font-weight:100 900;font-style:normal}`;
  const stackSans = '"Geist", "fx-geist", ui-sans-serif, system-ui, sans-serif';
  const stackMono = '"Geist Mono", "fx-geist-mono", ui-monospace, Menlo, Consolas, monospace';
  const touched = [];
  return {
    apply(el) {
      const st = document.createElement("style");
      st.setAttribute("data-fx", "");
      st.textContent = css("fx-geist", sans) + css("fx-geist-mono", mono);
      el.appendChild(st);
      const prev = el.getAttribute("style");
      el.style.setProperty("--font-sans", stackSans);
      el.style.setProperty("--font-mono", stackMono);
      if (!/Geist Mono/.test(getComputedStyle(el).fontFamily)) { el.style.setProperty("font-family", "var(--font-sans)"); }
      touched.push({ el, st, prev });
    },
    undo(el) {
      for (let i = touched.length - 1; i >= 0; i--) {
        const t = touched[i];
        if (el && t.el !== el) { continue; }
        t.st.remove();
        if (t.prev === null) { t.el.removeAttribute("style"); } else { t.el.setAttribute("style", t.prev); }
        touched.splice(i, 1);
      }
    }
  };
}

/* ---------- main ---------- */

export async function start() {
  if (reduce.matches) { return; }
  const header = document.querySelector(".site-header");
  const hero = document.querySelector(".hero");
  const title = document.getElementById("hero-title");
  const term = document.querySelector(".hero-term .term");
  const termBody = term && term.querySelector(".term-body");
  const brand = document.querySelector(".site-header .brand");
  const stats = Array.prototype.slice.call(document.querySelectorAll(".stats .stat-value"));
  if (!header || !hero || !title || !term || !termBody) { return; }

  const { VFX } = await import("./vendor/vfx.js");
  await document.fonts.ready;
  const [sans, mono] = await Promise.all([
    dataUrl("./fonts/Geist-Variable.woff2"),
    dataUrl("./fonts/GeistMono-Variable.woff2")
  ]);
  const vfx = VFX.init({ pixelRatio: DPR, autoplay: false });
  if (!vfx) { return; }   // no WebGL
  const fonts = makeFonts(sans, mono);
  const cleanups = [];
  let dead = false;

  const teardown = () => {
    if (dead) { return; }
    dead = true;
    cleanups.forEach((fn) => { try { fn(); } catch (e) { /* ignore */ } });
    try { vfx.destroy(); } catch (e) { /* ignore */ }
    fonts.undo();
    stats.forEach((el) => { el.style.removeProperty("opacity"); });
  };
  const on = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };

  try {
    const headerH = () => header.getBoundingClientRect().bottom;
    // Part of the element (in its own 0..1 top-down coordinates) hidden under the sticky header.
    const clipFor = (el) => () => {
      const r = el.getBoundingClientRect();
      return r.height > 0 ? (headerH() - r.top) / r.height : 0;
    };
    let pageBg = rgb(getComputedStyle(document.body).backgroundColor);
    let termBg = rgb(getComputedStyle(term).backgroundColor);

    /* key-number reveals (filled in below); a reveal ends by handing the number back to the HTML */
    const DUR = 900;
    const reveals = [];
    const finish = (rv) => {
      rv.done = true;
      st.revealing--;
      vfx.remove(rv.el);
      fonts.undo(rv.el);
      rv.el.style.removeProperty("opacity");
    };
    const afterRender = (now) => {
      reveals.forEach((rv) => { if (!rv.done && rv.start >= 0 && now - rv.start >= DUR) { finish(rv); } });
    };

    /* render loop: only while something needs it */
    const st = { hero: false, busyUntil: 0, revealing: 0, scrolled: false };
    let raf = 0;
    let last = 0;
    const wanted = (now) => !document.hidden && (st.hero || st.revealing > 0 || now < st.busyUntil);
    const tick = (now) => {
      raf = 0;
      if (dead) { return; }
      if (!wanted(now)) { vfx.render(); return; }   // one last frame clears any glitch, then stop
      const fast = st.revealing > 0 || now < st.busyUntil;
      if (fast || st.scrolled || now - last >= 33) {   // the CRT alone runs at ~30 fps
        vfx.render();
        last = now;
        st.scrolled = false;
        afterRender(now);
      }
      raf = requestAnimationFrame(tick);
    };
    const kick = () => { if (!raf && !dead) { raf = requestAnimationFrame(tick); } };
    cleanups.push(() => { if (raf) { cancelAnimationFrame(raf); } });
    on(window, "scroll", () => { st.scrolled = true; if (wanted(performance.now())) { kick(); } }, { passive: true });
    on(window, "resize", kick);
    on(document, "visibilitychange", kick);

    /* glitch envelope shared by title and logo */
    const glitch = () => {
      let start = -1e9;
      let seed = 0;
      return {
        fire(now) {
          if (now - start < 900) { return; }
          start = now;
          seed = Math.random() * 100;
          st.busyUntil = Math.max(st.busyUntil, now + 520);
          kick();
        },
        amount() {
          const t = (performance.now() - start) / 1000;
          if (t < 0 || t > 0.45) { return 0; }
          return t < 0.3 ? 1 : 1 - (t - 0.3) / 0.15;
        },
        seed: () => seed
      };
    };

    /* hero title */
    const g1 = glitch();
    fonts.apply(title);
    await vfx.add(title, {
      shader: GLITCH, overlay: true,
      uniforms: { amount: g1.amount, seed: g1.seed, strength: 1, bg: () => pageBg, clipTop: clipFor(title), dpr: DPR }
    });
    if (finePointer.matches) { on(title, "mouseenter", () => g1.fire(performance.now())); }

    /* hero terminal */
    fonts.apply(term);
    // Touch screens draw overlay scrollbars that the snapshot would draw as a solid bar (and the
    // CRT would make it glow); there the terminal still scrolls sideways, just without a bar.
    if (!finePointer.matches) {
      termBody.style.setProperty("scrollbar-width", "none");
      cleanups.push(() => termBody.style.removeProperty("scrollbar-width"));
    }
    await vfx.add(term, {
      shader: CRT, overlay: true,
      uniforms: { bg: () => termBg, clipTop: clipFor(term), dpr: DPR }
    });
    // The snapshot is a still image: take a new one while the session types itself, when the
    // terminal scrolls sideways and when the theme changes (at most every 400 ms).
    let pending = 0;
    let lastShot = 0;
    const refresh = () => {
      if (pending || dead) { return; }
      pending = window.setTimeout(() => {
        pending = 0;
        lastShot = performance.now();
        vfx.update(term).catch(teardown);
        kick();
      }, Math.max(0, 400 - (performance.now() - lastShot)));
    };
    cleanups.push(() => window.clearTimeout(pending));
    const mo = new MutationObserver(refresh);
    mo.observe(termBody, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class"] });
    cleanups.push(() => mo.disconnect());
    on(termBody, "scroll", refresh, { passive: true });
    const themeMo = new MutationObserver(() => {
      termBg = rgb(getComputedStyle(term).backgroundColor);
      pageBg = rgb(getComputedStyle(document.body).backgroundColor);
      refresh();
    });
    themeMo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-term"] });
    cleanups.push(() => themeMo.disconnect());

    /* header logo: glitch on hover (mouse and trackpad only) */
    if (brand && finePointer.matches) {
      const g2 = glitch();
      fonts.apply(brand);
      await vfx.add(brand, {
        shader: GLITCH, overlay: true,
        uniforms: { amount: g2.amount, seed: g2.seed, strength: 0.45, bg: () => pageBg, clipTop: -1, dpr: DPR }
      });
      on(brand, "mouseenter", () => g2.fire(performance.now()));
    }

    /* key numbers: reveal the ones that are still below the fold */
    const vh = window.innerHeight;
    for (let i = 0; i < stats.length; i++) {
      const el = stats[i];
      if (el.getBoundingClientRect().top < vh) { continue; }   // already seen: leave it alone
      const rv = { el, start: -1, delay: (i % 5) * 80, done: false };
      fonts.apply(el);
      await vfx.add(el, {
        shader: REVEAL,
        uniforms: {
          prog: () => (rv.start < 0 ? 0 : Math.min(1, Math.max(0, (performance.now() - rv.start) / DUR))),
          clipTop: clipFor(el), dpr: DPR
        }
      });
      reveals.push(rv);
    }
    if (reveals.length) {
      const io = new IntersectionObserver((entries) => {
        const now = performance.now();
        entries.forEach((en) => {
          const rv = reveals.find((x) => x.el === en.target);
          if (!rv || !en.isIntersecting || rv.start >= 0) { return; }
          rv.start = now + rv.delay;
          st.revealing++;
          io.unobserve(en.target);
        });
        kick();
      }, { threshold: 0.6 });
      reveals.forEach((rv) => io.observe(rv.el));
      cleanups.push(() => io.disconnect());
    }

    /* keep rendering only while the hero is on screen (or a glitch / reveal is running) */
    const heroIo = new IntersectionObserver((entries) => {
      st.hero = entries[entries.length - 1].isIntersecting;
      kick();
    }, { rootMargin: "64px 0px" });
    heroIo.observe(hero);
    cleanups.push(() => heroIo.disconnect());

    if (title.getBoundingClientRect().bottom > 0 && title.getBoundingClientRect().top < vh) { g1.fire(performance.now()); }
    kick();
  } catch (e) {
    teardown();
  }
}
