/* chimp.asm: terminal theme, copy buttons, Ctrl/Cmd+K search, mobile menu, language switch,
   hero typing animation and "On this page" highlight. No dependencies, no network except
   fetching this site's own pages for the search index. */
(function () {
  "use strict";

  // Pages of each language, relative to its root (site/en/ or site/es/). tests/tools/test_site.py
  // checks that this list matches the files.
  const PAGES = [
    "index.html",
    "docs/index.html",
    "docs/guide/install.html",
    "docs/guide/cli.html",
    "docs/guide/chat.html",
    "docs/guide/sampling.html",
    "docs/guide/troubleshooting.html",
    "docs/architecture/forward.html",
    "docs/architecture/moe.html",
    "docs/architecture/attention.html",
    "docs/architecture/threads.html",
    "docs/architecture/kernels.html",
    "docs/format/asmbin.html",
    "docs/format/converter.html",
    "docs/format/tokenizer.html",
    "docs/validation/levels.html",
    "docs/validation/benchmarks.html"
  ];
  const THEMES = ["tokyo-night", "dracula", "catppuccin-mocha", "gruvbox-dark"];
  const TEXT = {
    es: {
      copy: "Copiar", copied: "Copiado", copyFail: "No se pudo copiar",
      loading: "Cargando el índice…", empty: "Escribe para buscar en la documentación.",
      none: "Sin resultados.", offline: "La búsqueda necesita abrir el sitio por HTTP, no como archivo local."
    },
    en: {
      copy: "Copy", copied: "Copied", copyFail: "Could not copy",
      loading: "Loading the index…", empty: "Type to search the documentation.",
      none: "No results.", offline: "Search needs the site served over HTTP, not opened as a local file."
    }
  };
  const root = document.documentElement;
  const lang = root.lang === "es" ? "es" : "en";
  const t = TEXT[lang];
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function store(key, value) {
    try { if (value === undefined) { return localStorage.getItem(key); } localStorage.setItem(key, value); } catch (e) { /* private mode */ }
    return null;
  }

  // ---- terminal theme ----
  function setTheme(name) {
    if (THEMES.indexOf(name) < 0) { return; }
    root.setAttribute("data-term", name);
    document.querySelectorAll("[data-term-pick]").forEach(function (b) {
      b.setAttribute("aria-pressed", String(b.getAttribute("data-term-pick") === name));
    });
  }
  setTheme(store("chimp.term") || root.getAttribute("data-term") || THEMES[0]);
  document.querySelectorAll("[data-theme-picker]").forEach(function (picker) {
    picker.hidden = false;
    picker.addEventListener("click", function (ev) {
      const b = ev.target.closest("[data-term-pick]");
      if (!b) { return; }
      const name = b.getAttribute("data-term-pick");
      setTheme(name);
      store("chimp.term", name);
    });
  });

  // ---- copy buttons ----
  const live = document.createElement("p");
  live.className = "sr-only";
  live.setAttribute("aria-live", "polite");
  document.body.appendChild(live);

  function copyText(pre) {
    const clone = pre.cloneNode(true);
    clone.querySelectorAll(".p, .o").forEach(function (el) { el.remove(); });
    return clone.textContent.replace(/\n+$/, "");
  }
  function writeClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) { return navigator.clipboard.writeText(text); }
    return new Promise(function (resolve, reject) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      if (ok) { resolve(); } else { reject(new Error("copy")); }
    });
  }
  document.querySelectorAll("pre[data-copy]").forEach(function (pre) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "copy-btn";
    btn.textContent = t.copy;
    btn.addEventListener("click", function () {
      writeClipboard(copyText(pre)).then(function () {
        btn.textContent = t.copied;
        live.textContent = t.copied;
      }, function () {
        btn.textContent = t.copyFail;
        live.textContent = t.copyFail;
      });
      setTimeout(function () { btn.textContent = t.copy; }, 1600);
    });
    pre.parentNode.appendChild(btn);
  });

  // ---- mobile docs menu (works without JS through :target; this adds aria-expanded) ----
  const menuBtn = document.querySelector("[data-menu-toggle]");
  const docsNav = document.getElementById("docs-nav");
  if (menuBtn && docsNav) {
    const setOpen = function (open) {
      docsNav.classList.toggle("is-open", open);
      menuBtn.setAttribute("aria-expanded", String(open));
      document.body.style.overflow = open ? "hidden" : "";
    };
    menuBtn.addEventListener("click", function (ev) {
      ev.preventDefault();
      setOpen(!docsNav.classList.contains("is-open"));
    });
    docsNav.addEventListener("click", function (ev) { if (ev.target.closest("a")) { setOpen(false); } });
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" && docsNav.classList.contains("is-open")) { setOpen(false); menuBtn.focus(); }
    });
  }

  // ---- language switch: same page, same section ----
  document.querySelectorAll("[data-lang-switch]").forEach(function (a) {
    a.addEventListener("click", function () {
      store("chimp.lang", a.getAttribute("hreflang"));
      if (location.hash) { a.setAttribute("href", a.getAttribute("href").split("#")[0] + location.hash); }
    });
  });

  // ---- "On this page": highlight the section in view ----
  const tocLinks = Array.prototype.slice.call(document.querySelectorAll(".toc a[href^='#']"));
  if (tocLinks.length && "IntersectionObserver" in window) {
    const byId = {};
    tocLinks.forEach(function (a) { byId[decodeURIComponent(a.getAttribute("href").slice(1))] = a; });
    const obs = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (!en.isIntersecting || !byId[en.target.id]) { return; }
        tocLinks.forEach(function (a) { a.removeAttribute("aria-current"); });
        byId[en.target.id].setAttribute("aria-current", "true");
      });
    }, { rootMargin: "-10% 0px -75% 0px" });
    Object.keys(byId).forEach(function (id) { const h = document.getElementById(id); if (h) { obs.observe(h); } });
  }

  // ---- hero terminal: types the session once ----
  const typing = document.querySelector("[data-typing]");
  if (typing && !reduceMotion) {
    const lines = Array.prototype.slice.call(typing.querySelectorAll(".ln"));
    const jobs = lines.map(function (ln) {
      const typed = ln.querySelector("[data-type]");
      const full = typed ? typed.textContent : "";
      if (typed) { typed.textContent = ""; }
      ln.classList.add("is-hidden");
      return { ln: ln, typed: typed, full: full };
    });
    const caret = document.createElement("span");
    caret.className = "caret";
    caret.setAttribute("aria-hidden", "true");
    let i = 0;
    const next = function () {
      if (i >= jobs.length) { return; }
      const job = jobs[i++];
      job.ln.classList.remove("is-hidden");
      if (!job.typed) { setTimeout(next, 260); return; }
      job.typed.appendChild(caret);
      let k = 0;
      const step = function () {
        if (k < job.full.length) {
          caret.before(job.full.charAt(k++));
          setTimeout(step, 28 + Math.random() * 40);
        } else {
          setTimeout(function () {
            job.typed.textContent = job.full;
            if (i < jobs.length) { next(); } else { job.typed.appendChild(caret); }
          }, 420);
        }
      };
      setTimeout(step, 200);
    };
    setTimeout(next, 400);
  }

  // ---- search (Ctrl+K / Cmd+K) ----
  const dialog = document.querySelector("[data-search-dialog]");
  const openers = document.querySelectorAll("[data-search-open]");
  if (!dialog || typeof dialog.showModal !== "function") { return; }
  const input = dialog.querySelector("input");
  const list = dialog.querySelector(".search-results");
  const status = dialog.querySelector(".search-status");
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  document.querySelectorAll("[data-kbd]").forEach(function (k) { k.textContent = isMac ? "⌘K" : "Ctrl K"; });
  openers.forEach(function (b) { b.hidden = false; b.addEventListener("click", openSearch); });

  const langRoot = new URL(root.getAttribute("data-root") || "./", location.href);
  let index = null;
  let loading = null;
  let selected = -1;

  function fold(s) {
    return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  }
  function loadIndex() {
    if (loading) { return loading; }
    loading = Promise.all(PAGES.map(function (page) {
      const url = new URL(page, langRoot);
      return fetch(url).then(function (r) { return r.ok ? r.text() : ""; }).then(function (html) {
        const doc = new DOMParser().parseFromString(html, "text/html");
        const main = doc.querySelector("main article") || doc.querySelector("main");
        if (!main) { return []; }
        const h1 = main.querySelector("h1");
        const pageTitle = h1 ? h1.textContent.trim() : doc.title;
        const recs = [];
        let cur = { url: url.href, page: pageTitle, head: "", text: "" };
        recs.push(cur);
        main.querySelectorAll("h2[id], h3[id], p, li, td, figcaption").forEach(function (el) {
          if (/^H[23]$/.test(el.tagName)) {
            cur = { url: url.href + "#" + el.id, page: pageTitle, head: el.textContent.replace(/#$/, "").trim(), text: "" };
            recs.push(cur);
          } else if (!el.closest("nav") && !(el.tagName === "LI" && el.querySelector("p"))) {
            cur.text += " " + el.textContent.replace(/\s+/g, " ").trim();
          }
        });
        recs.forEach(function (r) { r.key = fold(r.page + " " + r.head + " " + r.text); });
        return recs;
      });
    })).then(function (all) {
      index = [].concat.apply([], all);
      return index;
    });
    return loading;
  }
  function escapeHtml(s) {
    return s.replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[c]; });
  }
  function snippet(rec, terms) {
    const text = rec.text.trim();
    const pos = fold(text).indexOf(terms[0]);
    const start = Math.max(0, pos - 40);
    let s = (start > 0 ? "…" : "") + text.slice(start, start + 140) + (text.length > start + 140 ? "…" : "");
    s = escapeHtml(s);
    terms.forEach(function (term) {
      if (!term) { return; }
      const re = new RegExp("(" + term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ")", "ig");
      s = s.replace(re, "<mark>$1</mark>");
    });
    return s;
  }
  function render() {
    const terms = fold(input.value.trim()).split(/\s+/).filter(Boolean);
    list.innerHTML = "";
    selected = -1;
    if (!terms.length) { status.textContent = t.empty; status.hidden = false; return; }
    const hits = index.filter(function (r) {
      return terms.every(function (term) { return r.key.indexOf(term) >= 0; });
    }).map(function (r) {
      const head = fold(r.page + " " + r.head);
      let score = 0;
      terms.forEach(function (term) { score += head.indexOf(term) >= 0 ? 3 : 1; });
      return { r: r, score: score };
    }).sort(function (a, b) { return b.score - a.score; }).slice(0, 12);
    status.hidden = hits.length > 0;
    status.textContent = hits.length ? "" : t.none;
    hits.forEach(function (h, n) {
      const li = document.createElement("li");
      li.id = "sr-" + n;
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", "false");
      const title = h.r.head ? h.r.page + " › " + h.r.head : h.r.page;
      li.innerHTML = "<a href=\"" + escapeHtml(h.r.url) + "\" tabindex=\"-1\"><span class=\"r-title\">" +
        escapeHtml(title) + "</span><span class=\"r-snip\">" + snippet(h.r, terms) + "</span></a>";
      list.appendChild(li);
    });
    if (hits.length) { move(0); }
  }
  function move(n) {
    const items = list.querySelectorAll("[role=option]");
    if (!items.length) { return; }
    selected = (n + items.length) % items.length;
    items.forEach(function (li, k) { li.setAttribute("aria-selected", String(k === selected)); });
    input.setAttribute("aria-activedescendant", items[selected].id);
    items[selected].scrollIntoView({ block: "nearest" });
  }
  function openSearch() {
    if (dialog.open) { return; }
    dialog.showModal();
    input.value = "";
    list.innerHTML = "";
    input.focus();
    if (location.protocol === "file:") { status.textContent = t.offline; status.hidden = false; return; }
    status.textContent = t.loading;
    status.hidden = false;
    loadIndex().then(render, function () { status.textContent = t.offline; });
  }
  input.addEventListener("input", function () { if (index) { render(); } });
  input.addEventListener("keydown", function (ev) {
    if (ev.key === "ArrowDown") { ev.preventDefault(); move(selected + 1); }
    else if (ev.key === "ArrowUp") { ev.preventDefault(); move(selected - 1); }
    else if (ev.key === "Enter") {
      const a = list.querySelector("[aria-selected=true] a");
      if (a) { ev.preventDefault(); dialog.close(); location.href = a.href; }
    }
  });
  list.addEventListener("click", function (ev) { if (ev.target.closest("a")) { dialog.close(); } });
  dialog.addEventListener("click", function (ev) { if (ev.target === dialog) { dialog.close(); } });
  document.addEventListener("keydown", function (ev) {
    if ((ev.key === "k" || ev.key === "K") && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); openSearch(); }
    else if (ev.key === "/" && !dialog.open && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) {
      ev.preventDefault();
      openSearch();
    }
  });
}());
