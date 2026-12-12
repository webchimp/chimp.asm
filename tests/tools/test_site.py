"""Pruebas del sitio estático (site/): árbol bilingüe, enlaces, metadatos, lista de la búsqueda,
HTML bien formado, diagramas, peso y codificación. Solo biblioteca estándar, sin red ni modelo:
corre con el Python de Windows (python -m pytest -q tests/tools/test_site.py) y en la suite de WSL."""
import gzip
import hashlib
import re
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urlsplit

REPO = Path(__file__).resolve().parents[2]
SITE = REPO / "site"
BASE = "https://webchimp.github.io/chimp.asm/"
GITHUB_EDIT = "https://github.com/webchimp/chimp.asm/blob/main/site/"
LANGS = ("en", "es")
LOCALES = {"en": "en_US", "es": "es_MX"}

# Páginas de cada idioma, en el orden de lectura (anterior / siguiente). Debe coincidir con PAGES
# de site/assets/site.js y con los archivos.
PAGES = [
    "index.html",
    "docs/index.html",
    "docs/guide/install.html",
    "docs/guide/cli.html",
    "docs/guide/chat.html",
    "docs/guide/agent.html",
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
    "docs/validation/benchmarks.html",
]
DOCS = [p for p in PAGES if p.startswith("docs/")]

# Secciones (ids de <h2>) que cada página debe tener ya escrita; las agregan las tareas de
# contenido. Una página de esta lista no puede conservar el marcador data-stub.
REQUIRED_IDS = {
    "index.html": ["stats", "benchmarks", "how-it-works", "credits"],
    "docs/index.html": ["what-it-is", "quick-start", "docs-map", "limits"],
    "docs/guide/install.html": ["requirements", "clone", "nasm", "python-env", "model", "llama-cpp",
                                "build-and-convert", "tests", "wsl"],
    "docs/guide/cli.html": ["synopsis", "options", "defaults", "validation-rules", "exit-codes",
                            "info-and-tokenize", "bench-and-dump", "serve"],
    "docs/guide/chat.html": ["start-chat", "commands", "template", "thinking", "kv-cache", "full-context", "pipes"],
    "docs/guide/agent.html": ["what-it-is", "requirements", "install", "first-session", "interface", "tools",
                              "permissions", "background-jobs", "terminal-sessions", "context", "sessions",
                              "commands", "config", "limits"],
    "docs/guide/sampling.html": ["modes", "greedy", "temperature", "top-p", "seed", "determinism"],
    "docs/guide/troubleshooting.html": ["cpu", "model-file", "memory", "threads", "context", "ctrl-c",
                                        "long-prompts", "tokenization"],
    "docs/architecture/forward.html": ["overview", "embedding", "attention-block", "moe-block", "logits", "arena",
                                       "kv-cache", "memory-traffic"],
    "docs/architecture/moe.html": ["router", "top-k", "renormalization", "experts", "weighted-sum", "expert-layout",
                                   "validation"],
    "docs/architecture/attention.html": ["heads", "qk-norm", "rope", "kv-layout", "attention-math", "parallelism"],
    "docs/architecture/threads.html": ["pool", "jobs", "split", "barriers", "determinism", "thread-count"],
    "docs/architecture/kernels.html": ["block-formats", "q8k", "q4k-dot", "q6k-dot", "matmul", "throughput"],
    "docs/format/asmbin.html": ["overview", "header", "tokenizer-section", "tensor-table", "weights",
                                "loader-checks"],
    "docs/format/converter.html": ["usage", "checks", "tokenizer-check", "layout", "atomic-write", "other-tools"],
    "docs/format/tokenizer.html": ["pipeline", "utf8", "pretokenizer", "unicode-classes", "bpe", "special-tokens",
                                   "limits"],
    "docs/validation/levels.html": ["overview", "level-1", "level-2", "level-3", "determinism", "running-tests"],
    "docs/validation/benchmarks.html": ["setup", "m4", "kernels", "m5", "differences", "history", "reproduce"],
}

VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"}
TEXT_EXT = {".html", ".css", ".js", ".svg", ".xml", ".txt"}
HOME_BUDGET = 200_000      # bytes transferidos (texto con gzip) de la portada
SITE_BUDGET = 1_000_000    # bytes transferidos de todo site/


class Page(HTMLParser):
    """Recorre una página: errores de anidamiento, atributos y lo que revisan las pruebas."""

    def __init__(self, text):
        super().__init__(convert_charrefs=True)
        self.stack, self.errors, self.ids, self.refs = [], [], [], []
        self.meta, self.alternates, self.links = {}, {}, []
        self.lang = self.title = self.canonical = None
        self.headings = []          # (tag, id, dentro de <article>)
        self.toc, self.nav_links, self.nav_current = [], [], []
        self.pager = {}
        self.h1 = 0
        self.lang_switch = None
        self.edit = None
        self.has_breadcrumbs = False
        self.stub = False
        self._open = {}             # zona ("article", "toc", "nav", "title") -> profundidad de la pila
        self._title = []
        self.feed(text)
        self.close()
        for tag in self.stack:
            self.errors.append(f"<{tag}> sin cerrar")

    def _zone(self, tag, a):
        if tag == "article":
            return "article"
        if tag == "aside" and "toc" in (a.get("class") or "").split():
            return "toc"
        if tag == "nav" and a.get("id") == "docs-nav":
            return "nav"
        if tag == "title" and "svg" not in self.stack:
            return "title"
        return None

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        self._tag(tag, a)
        if tag not in VOID:
            zone = self._zone(tag, a)
            if zone and zone not in self._open:
                self._open[zone] = len(self.stack)
            self.stack.append(tag)

    def handle_startendtag(self, tag, attrs):
        self._tag(tag, dict(attrs))

    def handle_endtag(self, tag):
        if tag in VOID:
            return
        if not self.stack or self.stack[-1] != tag:
            self.errors.append(f"</{tag}> no cierra <{self.stack[-1] if self.stack else '-'}>")
            if tag in self.stack:
                while self.stack and self.stack.pop() != tag:
                    pass
            return
        self.stack.pop()
        for zone, depth in list(self._open.items()):
            if depth == len(self.stack):
                del self._open[zone]
                if zone == "title":
                    self.title = "".join(self._title).strip()

    def handle_data(self, data):
        if "title" in self._open:
            self._title.append(data)

    def _tag(self, tag, a):
        if "id" in a:
            self.ids.append(a["id"])
        if "data-stub" in a:
            self.stub = True
        if tag == "html":
            self.lang = a.get("lang")
        for attr in ("href", "src", "data"):
            if a.get(attr):
                self.refs.append((tag, attr, a[attr], a))
        if tag == "meta":
            key = a.get("name") or a.get("property")
            if key:
                self.meta[key] = a.get("content", "")
        if tag == "link":
            rel = a.get("rel", "")
            if rel == "canonical":
                self.canonical = a.get("href")
            if rel == "alternate" and a.get("hreflang"):
                self.alternates[a["hreflang"]] = a.get("href")
        if tag in ("h1", "h2", "h3"):
            if tag == "h1":
                self.h1 += 1
            self.headings.append((tag, a.get("id"), "article" in self._open))
        if tag == "a":
            href = a.get("href", "")
            if "toc" in self._open:
                self.toc.append(href)
            if "nav" in self._open:
                self.nav_links.append(href)
                if a.get("aria-current") == "page":
                    self.nav_current.append(href)
            if "data-lang-switch" in a:
                self.lang_switch = href
            if a.get("rel") in ("prev", "next"):
                self.pager[a["rel"]] = href
            if "data-edit" in a:
                self.edit = href
        if tag == "nav" and a.get("class") == "breadcrumbs":
            self.has_breadcrumbs = True


def site_files():
    return sorted(p for p in SITE.rglob("*") if p.is_file())


def html_pages():
    return [p for p in site_files() if p.suffix == ".html"]


_cache = {}


def parse(path):
    if path not in _cache:
        _cache[path] = Page(path.read_text(encoding="utf-8"))
    return _cache[path]


def rel(path):
    return path.relative_to(SITE).as_posix()


def lang_files(lang):
    base = SITE / lang
    return sorted(p.relative_to(base).as_posix() for p in base.rglob("*.html"))


def resolve(page_path, ref):
    """Archivo de site/ al que apunta una referencia relativa (sin #fragmento), o None."""
    parts = urlsplit(ref)
    if parts.scheme or ref.startswith("//") or not parts.path:
        return None
    return (page_path.parent / unquote(parts.path)).resolve()


def is_external(ref):
    return bool(urlsplit(ref).scheme) or ref.startswith("//")


def test_page_tree_is_identical_in_both_languages():
    for lang in LANGS:
        assert lang_files(lang) == sorted(PAGES), f"site/{lang}/ no tiene exactamente las páginas de PAGES"
    assert (SITE / "index.html").is_file() and (SITE / "404.html").is_file()


def test_search_page_list_matches_files():
    js = (SITE / "assets" / "site.js").read_text(encoding="utf-8")
    m = re.search(r"const PAGES = \[(.*?)\];", js, re.S)
    assert m, "site.js no define const PAGES = [...]"
    assert re.findall(r'"([^"]+)"', m.group(1)) == PAGES


def test_internal_links_resolve():
    bad = []
    for path in html_pages():
        page = parse(path)
        for tag, attr, ref, _ in page.refs:
            if is_external(ref) or ref.startswith(("mailto:", "data:")):
                continue
            if path.name == "404.html" and path.parent == SITE:
                # GitHub Pages sirve 404.html en cualquier ruta: sus enlaces son absolutos al sitio
                if not ref.startswith("/chimp.asm/"):
                    bad.append(f"{rel(path)}: {ref} (404.html usa rutas /chimp.asm/...)")
                elif not (SITE / unquote(urlsplit(ref).path[len("/chimp.asm/"):])).is_file():
                    bad.append(f"{rel(path)}: {ref}")
                continue
            if ref.startswith("/"):
                bad.append(f"{rel(path)}: {ref} (ruta absoluta; usa una relativa)")
                continue
            frag = urlsplit(ref).fragment
            target = resolve(path, ref) if urlsplit(ref).path else path
            if target is None or not target.is_file() or SITE.resolve() not in target.parents:
                bad.append(f"{rel(path)}: {attr}={ref}")
                continue
            # una página aún en esqueleto (data-stub) no tiene sus secciones: su #fragmento se revisa
            # cuando la escriba su tarea de contenido
            if frag and target.suffix == ".html" and not parse(target).stub and unquote(frag) not in parse(target).ids:
                bad.append(f"{rel(path)}: {ref} (no existe el id)")
    css = (SITE / "assets" / "site.css").read_text(encoding="utf-8")
    assert "@import" not in css
    for ref in re.findall(r"url\(\s*['\"]?([^'\")]+)", css):
        target = SITE / "assets" / unquote(ref)
        if is_external(ref) or not target.is_file():
            bad.append(f"assets/site.css: url({ref})")
    assert not bad, "enlaces rotos:\n" + "\n".join(bad)


def test_no_external_resources():
    """Nada se descarga de otro sitio: scripts, estilos, fuentes, imágenes e iconos son locales."""
    bad = []
    for path in html_pages():
        for tag, attr, ref, a in parse(path).refs:
            loads = tag in ("script", "img", "source", "iframe", "video", "audio", "embed", "object", "image", "use")
            loads = loads or (tag == "link" and a.get("rel") not in ("canonical", "alternate"))
            if loads and is_external(ref):
                bad.append(f"{rel(path)}: <{tag} {attr}={ref}>")
    for name in ("site.js", "site.css"):
        if re.search(r"https?://", (SITE / "assets" / name).read_text(encoding="utf-8")):
            bad.append(f"assets/{name} contiene una URL externa")
    assert not bad, "\n".join(bad)


def test_head_metadata():
    for lang in LANGS:
        other = "es" if lang == "en" else "en"
        titles = set()
        for page_name in PAGES:
            path = SITE / lang / page_name
            page = parse(path)
            where = f"{lang}/{page_name}"
            url = BASE + where
            assert page.lang == lang, f"{where}: <html lang>"
            assert page.title and page.title.endswith("chimp.asm"), f"{where}: <title> debe terminar en chimp.asm"
            assert page.title not in titles, f"{where}: <title> repetido"
            titles.add(page.title)
            desc = page.meta.get("description", "")
            assert 50 <= len(desc) <= 170, f"{where}: description de {len(desc)} caracteres (50 a 170)"
            assert page.canonical == url, f"{where}: canonical"
            assert page.alternates == {"en": BASE + "en/" + page_name, "es": BASE + "es/" + page_name,
                                       "x-default": BASE + "en/" + page_name}, f"{where}: hreflang"
            assert page.meta.get("og:url") == url, f"{where}: og:url"
            assert page.meta.get("og:title") and page.meta.get("og:description"), f"{where}: og:title/description"
            assert page.meta.get("og:image") == BASE + "assets/og.png", f"{where}: og:image"
            assert page.meta.get("og:locale") == LOCALES[lang], f"{where}: og:locale"
            assert page.meta.get("twitter:card") == "summary_large_image", f"{where}: twitter:card"
            assert page.meta.get("twitter:image") == BASE + "assets/og.png", f"{where}: twitter:image"
            assert page.lang_switch, f"{where}: falta el enlace data-lang-switch"
            assert resolve(path, page.lang_switch) == (SITE / other / page_name).resolve(), \
                f"{where}: el cambio de idioma no lleva a la misma página"


def test_html_is_well_formed():
    bad = []
    for path in html_pages():
        text = path.read_text(encoding="utf-8")
        page = parse(path)
        if not text.startswith("<!doctype html>\n"):
            bad.append(f"{rel(path)}: debe empezar con <!doctype html>")
        bad += [f"{rel(path)}: {e}" for e in page.errors]
        dup = sorted({i for i in page.ids if page.ids.count(i) > 1})
        if dup:
            bad.append(f"{rel(path)}: ids repetidos {dup}")
        if path.parent != SITE:
            if not re.search(r"<header[ >]", text) or not re.search(r'<main id="content"', text):
                bad.append(f"{rel(path)}: faltan <header> o <main id=\"content\">")
            if 'class="skip" href="#content"' not in text:
                bad.append(f"{rel(path)}: falta el enlace para saltar al contenido")
    assert not bad, "\n".join(bad)


def test_docs_structure():
    """Migas, un solo h1, menú con la página actual, "En esta página" = h2/h3 del artículo,
    anterior / siguiente en el orden de PAGES y "Editar en GitHub" a su propio archivo."""
    bad = []
    for lang in LANGS:
        for n, page_name in enumerate(DOCS):
            path = SITE / lang / page_name
            page = parse(path)
            where = f"{lang}/{page_name}"
            if page.h1 != 1:
                bad.append(f"{where}: {page.h1} <h1>")
            if not page.has_breadcrumbs:
                bad.append(f"{where}: faltan las migas (nav.breadcrumbs)")
            targets = {resolve(path, h) for h in page.nav_links}
            if targets != {(SITE / lang / d).resolve() for d in DOCS}:
                bad.append(f"{where}: el menú lateral no enlaza exactamente las páginas de docs")
            if [resolve(path, h) for h in page.nav_current] != [path.resolve()]:
                bad.append(f"{where}: aria-current=page del menú no es esta página")
            sub = [(t, i) for t, i, inside in page.headings if inside and t in ("h2", "h3")]
            for t, i in sub:
                if not i or not re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", i):
                    bad.append(f"{where}: <{t}> sin id válido ({i})")
            if page.toc != ["#" + i for _, i in sub]:
                bad.append(f"{where}: 'En esta página' no coincide con los h2/h3 del artículo")
            want_prev = DOCS[n - 1] if n > 0 else None
            want_next = DOCS[n + 1] if n + 1 < len(DOCS) else None
            for key, want in (("prev", want_prev), ("next", want_next)):
                got = page.pager.get(key)
                if (got is None) != (want is None) or (got and resolve(path, got) != (SITE / lang / want).resolve()):
                    bad.append(f"{where}: enlace {key} debe ir a {want}")
            if page.edit != GITHUB_EDIT + f"{lang}/{page_name}":
                bad.append(f"{where}: 'Editar en GitHub' debe ser {GITHUB_EDIT}{lang}/{page_name}")
    for page_name in PAGES:
        ids = [[i for t, i, _ in parse(SITE / lg / page_name).headings if t in ("h2", "h3")] for lg in LANGS]
        if ids[0] != ids[1]:
            bad.append(f"{page_name}: los ids de h2/h3 difieren entre en y es")
    assert not bad, "\n".join(bad)


def test_required_sections():
    bad = []
    for page_name, ids in REQUIRED_IDS.items():
        for lang in LANGS:
            page = parse(SITE / lang / page_name)
            h2 = [i for t, i, _ in page.headings if t == "h2"]
            missing = [i for i in ids if i not in h2]
            if missing:
                bad.append(f"{lang}/{page_name}: faltan las secciones {missing}")
            if page.stub:
                bad.append(f"{lang}/{page_name}: conserva data-stub")
    assert not bad, "\n".join(bad)


def test_diagrams():
    """Cada diagrama existe en los dos idiomas, es XML válido y accesible, sus ids llevan el
    prefijo de su archivo y cada página lo incluye tal cual (copia exacta del archivo)."""
    bad = []
    names = {}
    for lang in LANGS:
        folder = SITE / "assets" / "diagrams" / lang
        files = sorted(folder.glob("*.svg")) if folder.is_dir() else []
        names[lang] = [f.name for f in files]
        pages_text = [(SITE / lang / p).read_text(encoding="utf-8") for p in PAGES]
        sources = {}
        for f in files:
            src = f.read_text(encoding="utf-8").strip()
            sources[src] = f.name
            try:
                svg = ET.fromstring(src)
            except ET.ParseError as e:
                bad.append(f"{rel(f)}: XML inválido ({e})")
                continue
            ns = "{http://www.w3.org/2000/svg}"
            if svg.tag != ns + "svg" or svg.get("role") != "img" or not svg.get("aria-labelledby"):
                bad.append(f"{rel(f)}: la raíz debe ser <svg xmlns=... role=\"img\" aria-labelledby=...>")
            title = svg.find(ns + "title")
            if title is None or not (title.text or "").strip():
                bad.append(f"{rel(f)}: falta <title>")
            stem = f.stem + "-"
            for el in svg.iter():
                if el.get("id") and not el.get("id").startswith(stem):
                    bad.append(f"{rel(f)}: id '{el.get('id')}' sin el prefijo {stem}")
            for ref in (svg.get("aria-labelledby") or "").split():
                if not any(el.get("id") == ref for el in svg.iter()):
                    bad.append(f"{rel(f)}: aria-labelledby apunta a '{ref}', que no existe")
            if not any(src in text for text in pages_text):
                bad.append(f"{rel(f)}: ninguna página de {lang}/ lo incluye tal cual")
        for p, text in zip(PAGES, pages_text):
            for block in re.findall(r"<svg\b[^>]*\brole=\"img\"[\s\S]*?</svg>", text):
                if block.strip() not in sources:
                    bad.append(f"{lang}/{p}: un <svg role=\"img\"> no es copia exacta de un archivo de assets/diagrams/{lang}/")
    if names["en"] != names["es"]:
        bad.append(f"diagramas distintos: en={names['en']} es={names['es']}")
    assert not bad, "\n".join(bad)


def transferred(path):
    data = path.read_bytes()
    return len(gzip.compress(data, 9)) if path.suffix in TEXT_EXT else len(data)


def test_weight_budget():
    assets = SITE / "assets"
    for lang in LANGS:
        # lo que la portada descarga antes del evento load; fx.js carga los efectos (fx-effects.js y
        # vendor/vfx.js) después, y esos cuentan en el total del sitio
        home = [SITE / lang / "index.html", assets / "site.css", assets / "site.js", assets / "favicon.svg",
                assets / "fonts" / "Geist-Variable.woff2", assets / "fonts" / "GeistMono-Variable.woff2"]
        home += [assets / "fx.js"] if (assets / "fx.js").is_file() else []
        size = sum(transferred(p) for p in home)
        assert size < HOME_BUDGET, f"portada {lang}: {size} bytes transferidos (máximo {HOME_BUDGET})"
    total = sum(transferred(p) for p in site_files())
    assert total < SITE_BUDGET, f"site/: {total} bytes transferidos (máximo {SITE_BUDGET})"


def test_text_encoding():
    files = [p for p in site_files() if p.suffix in TEXT_EXT]
    files += [Path(__file__)] + sorted((REPO / ".github").rglob("*.yml"))
    bad = []
    for p in files:
        data = p.read_bytes()
        if data.startswith(b"\xef\xbb\xbf"):
            bad.append(f"{p}: BOM")
        if b"\r" in data:
            bad.append(f"{p}: CR")
        if chr(0xC3) in data.decode("utf-8"):
            bad.append(f"{p}: mojibake (U+00C3)")
    assert not bad, "\n".join(bad)


# Etiquetas que el sitio puede usar (HTML y SVG en minúsculas). Una etiqueta fuera de la lista casi
# siempre es texto sin escapar, como `<think>` escrito sin &lt; &gt;.
KNOWN_TAGS = set("""a abbr article aside b blockquote body br button caption circle code col colgroup dd defs details
dialog div dl dt ellipse em figcaption figure footer form g h1 h2 h3 h4 h5 h6 head header hr html i input kbd li line
link main mark marker meta nav ol p path polygon polyline pre rect script section small span strong style sub summary
sup svg table tbody td text textpath tfoot th thead title tr tspan u ul use
desc img lineargradient radialgradient stop clippath symbol noscript time cite samp var del ins q s label""".split())


class TextAudit(HTMLParser):
    """Busca etiquetas desconocidas, `<` literal en el texto y la información del botón de búsqueda."""

    def __init__(self, text):
        # sin convertir las referencias: &lt; llega a handle_entityref y no a handle_data, así que
        # solo un `<` escrito tal cual en el texto cuenta como sin escapar
        super().__init__(convert_charrefs=False)
        self.unknown, self.lt_in_text = [], []
        self.search_btn = None      # {"aria-label": ..., "text": ...}
        self._in_btn = False
        self._skip = 0
        self.feed(text)
        self.close()

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag not in KNOWN_TAGS:
            self.unknown.append(tag)
        if tag in ("script", "style"):
            self._skip += 1
        if tag == "button" and "data-search-open" in a:
            self.search_btn = {"aria-label": (a.get("aria-label") or "").strip(), "text": ""}
            self._in_btn = True

    def handle_endtag(self, tag):
        if tag in ("script", "style"):
            self._skip -= 1
        if tag == "button":
            self._in_btn = False

    def handle_data(self, data):
        if self._skip:
            return
        if "<" in data:
            self.lt_in_text.append(f"{self.getpos()}: {data.strip()[:60]}")
        if self._in_btn:
            self.search_btn["text"] += data


def _markup_free(text):
    """El HTML sin comentarios, scripts, estilos ni etiquetas, para buscar `&` sueltos."""
    text = re.sub(r"<!--.*?-->", "", text, flags=re.S)
    text = re.sub(r"<(script|style)\b.*?</\1>", "", text, flags=re.S)
    return re.sub(r"<[^>]*>", "", text)


def test_text_is_escaped():
    """Un `&` o un `<` escritos tal cual en el texto rompen la página: deben ir como &amp; y &lt;."""
    bad = []
    for path in html_pages():
        text = path.read_text(encoding="utf-8")
        audit = TextAudit(text)
        bad += [f"{rel(path)}: etiqueta desconocida <{t}> (¿texto sin escapar?)" for t in sorted(set(audit.unknown))]
        bad += [f"{rel(path)}: '<' sin escapar en el texto: {s!r}" for s in audit.lt_in_text]
        for m in re.finditer(r"&(?!(?:[A-Za-z][A-Za-z0-9]*|#[0-9]+|#[xX][0-9A-Fa-f]+);)", _markup_free(text)):
            around = _markup_free(text)[max(0, m.start() - 20):m.end() + 20].replace("\n", " ")
            bad.append(f"{rel(path)}: '&' sin escapar en el texto: ...{around}...")
    assert not bad, "\n".join(bad)


def test_search_button_has_accessible_name():
    """El botón de búsqueda debe tener nombre accesible también cuando la etiqueta se oculta en móvil."""
    bad = []
    for path in html_pages():
        btn = TextAudit(path.read_text(encoding="utf-8")).search_btn
        if btn is None:
            if path.parent != SITE and path.name != "404.html":
                bad.append(f"{rel(path)}: falta el botón [data-search-open]")
        elif not (btn["aria-label"] or btn["text"].strip()):
            bad.append(f"{rel(path)}: el botón de búsqueda no tiene nombre accesible")
    # La etiqueta se oculta solo a la vista en móvil; con display:none el botón se quedaría sin nombre.
    css = (SITE / "assets" / "site.css").read_text(encoding="utf-8")
    for m in re.finditer(r"\.search-label\s*\{([^}]*)\}", css):
        if re.search(r"display\s*:\s*none", m.group(1)):
            bad.append("site.css: .search-label usa display:none (el botón pierde su nombre accesible)")
    assert not bad, "\n".join(bad)


def test_saved_theme_is_applied_before_paint():
    """Cada página aplica el tema guardado con un script en línea del <head> (sin parpadeo)."""
    snippets = set()
    for path in html_pages():
        text = path.read_text(encoding="utf-8")
        if '<script src="' not in text:
            continue
        head = text.split("</head>")[0]
        m = re.search(r"<script>(try\{var t=localStorage.*?)</script>", head)
        assert m, f"{rel(path)}: falta el script del tema guardado en <head>"
        assert head.index(m.group(0)) < head.index('<script src="'), f"{rel(path)}: el script del tema va antes de site.js"
        snippets.add(m.group(1))
    assert len(snippets) == 1, "el script del tema guardado debe ser idéntico en todas las páginas"
    # Los temas del script en línea deben ser los mismos que THEMES en site.js.
    js = (SITE / "assets" / "site.js").read_text(encoding="utf-8")
    themes_js = re.findall(r'"([a-z-]+)"', re.search(r"const THEMES = \[([^\]]*)\]", js).group(1))
    themes_inline = re.findall(r'"([a-z-]+)"', re.search(r"if\(\[([^\]]*)\]", snippets.pop()).group(1))
    assert themes_inline == themes_js, f"temas del script en línea {themes_inline} != THEMES de site.js {themes_js}"


# URL que pueden aparecer en los scripts de efectos sin que se descargue nada: espacios de nombres
# XML y el crédito de un shader de VFX-JS (un comentario GLSL dentro de una cadena de vfx.js).
FX_URL_OK = {"http://www.w3.org/2000/svg", "http://www.w3.org/1999/xhtml",
             "https://www.interactiveshaderformat.com/sketches/234"}


def test_effects_scope_and_vendor():
    """Los efectos WebGL son solo de la portada, no traen nada de otro sitio y vendor/vfx.js es el
    archivo descrito en vendor/README.md (mismo SHA-256)."""
    assets = SITE / "assets"
    bad = []
    fx = (assets / "fx.js").resolve()
    users = []
    for path in html_pages():
        targets = {resolve(path, ref) for tag, attr, ref, _ in parse(path).refs if tag == "script" and attr == "src"}
        if fx in targets:
            users.append(rel(path))
        for name in ("fx-effects.js", "vendor/vfx.js"):
            if (assets / name).resolve() in targets:
                bad.append(f"{rel(path)}: carga {name} directamente (solo lo carga fx.js)")
    if users != ["en/index.html", "es/index.html"]:
        bad.append(f"fx.js debe cargarse solo en en/index.html y es/index.html, no en {users}")
    for p in sorted(assets.glob("fx*.js")) + sorted((assets / "vendor").glob("*.js")):
        for url in re.findall(r"https?://[^\s\"'`)<>]+", p.read_text(encoding="utf-8")):
            if url not in FX_URL_OK:
                bad.append(f"{rel(p)}: URL externa {url}")
    readme = (assets / "vendor" / "README.md").read_text(encoding="utf-8")
    m = re.search(r"Result:.*?SHA-256 `([0-9a-f]{64})`", readme, re.S)
    digest = hashlib.sha256((assets / "vendor" / "vfx.js").read_bytes()).hexdigest()
    if not m or m.group(1) != digest:
        bad.append(f"vendor/vfx.js: SHA-256 {digest} no coincide con el de vendor/README.md")
    assert not bad, "\n".join(bad)


def test_all_pages_written():
    assert sorted(REQUIRED_IDS) == sorted(PAGES), "cada página de PAGES necesita su entrada en REQUIRED_IDS"
    stubs = [rel(p) for p in html_pages() if parse(p).stub]
    assert not stubs, f"páginas con data-stub: {stubs}"


def test_sitemap_and_share_image():
    ns = {"s": "http://www.sitemaps.org/schemas/sitemap/0.9", "x": "http://www.w3.org/1999/xhtml"}
    urls = ET.parse(SITE / "sitemap.xml").getroot().findall("s:url", ns)
    locs = [u.find("s:loc", ns).text for u in urls]
    assert locs == [BASE + f"{lang}/{p}" for lang in LANGS for p in PAGES], "sitemap.xml: <loc> en el orden de LANGS x PAGES"
    for u, loc in zip(urls, locs):
        page = loc[len(BASE) + 3:]
        alts = {link.get("hreflang"): link.get("href") for link in u.findall("x:link", ns)}
        assert alts == {"en": BASE + "en/" + page, "es": BASE + "es/" + page}, f"sitemap.xml: alternativas de {loc}"
    robots = (SITE / "robots.txt").read_text(encoding="utf-8")
    assert "Sitemap: " + BASE + "sitemap.xml" in robots.splitlines(), "robots.txt debe apuntar a sitemap.xml"
    png = (SITE / "assets" / "og.png").read_bytes()
    assert png[:8] == b"\x89PNG\r\n\x1a\n", "og.png no es PNG"
    assert png[16:24] == (1200).to_bytes(4, "big") + (630).to_bytes(4, "big"), "og.png debe medir 1200x630"
