// Snapshotter: rasterizes an SVG subtree into a 2D canvas, frame after frame, as cheaply as possible.
// Part of the in-browser PresPlay video recorder library (not packaged with normal PresPlay).
// Load after Snap.
//
// Markup is cached per element (WeakMap) and invalidated by one MutationObserver, so a frame in which
// little changed re-serializes only the changed elements and their ancestors, and a frame in which nothing
// changed is skipped. The output is equivalent to Element#svgEncapsulate(root, w, h, true, ...) with the
// standaloneMarkup style baking of element_extensions.js.

Snap.plugin(function (Snap, Element, Paper, glob) {
    "use strict";

    const SVG_NS = "http://www.w3.org/2000/svg";
    const XLINK_NS = "http://www.w3.org/1999/xlink";
    const XML_NS = "http://www.w3.org/XML/1998/namespace";
    const XMLNS_NS = "http://www.w3.org/2000/xmlns/";
    const XHTML_NS = "http://www.w3.org/1999/xhtml";

    // SVG elements whose href / xlink:href names a resource to inline.
    const INLINE_HREF_TAGS = ["image", "feImage"];

    // url(...) in CSS: double-quoted, single-quoted or unquoted.
    const CSS_URL = /url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)"'\s]*))\s*\)/gi;

    // A url() target as written in CSS, with backslash escapes removed.
    function cssUnescape(str) {
        return str.replace(/\\([0-9a-fA-F]{1,6})\s?/g, (m, hex) => String.fromCodePoint(parseInt(hex, 16)))
            .replace(/\\(.)/g, "$1");
    }

    // A value placed inside CSS url("..."): backslash, quote and line breaks escaped.
    function cssString(str) {
        return "\"" + str.replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/\n/g, "\\a ")
            .replace(/\r/g, "\\d ") + "\"";
    }

    // Copied from element_extensions.js (standaloneMarkup); keep the two lists in step.
    // Properties a stylesheet commonly sets on SVG content. A standalone copy (an image) cannot see
    // stylesheets outside the svg; their effect is copied from the computed style instead.
    const BAKED_STYLE_PROPERTIES = ["fill", "fill-opacity", "fill-rule", "stroke", "stroke-width",
        "stroke-opacity", "stroke-dasharray", "stroke-linecap", "stroke-linejoin", "opacity", "display",
        "visibility", "font-family", "font-size", "font-weight", "font-style", "text-anchor"];

    // A paint server must stay a local reference (#id) in the standalone copy (as in standaloneMarkup).
    function localPaintServer(value) {
        return value.replace(/url\((["']?)[^#"')]*#/g, "url($1#");
    }

    function escapeText(str) {
        return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }

    function escapeAttr(str) {
        return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
            .replace(/\t/g, "&#9;").replace(/\n/g, "&#10;").replace(/\r/g, "&#13;");
    }

    function cdata(css) {
        return "<![CDATA[" + css.split("]]>").join("]]]]><![CDATA[>") + "]]>";
    }

    // Root children that draw nothing by themselves. They are copied into every layer's image (as they are
    // into the full frame) instead of being layers.
    const HEADER_TAGS = ["defs", "style", "title", "desc", "metadata", "script", "linearGradient", "radialGradient",
        "pattern", "filter", "clipPath", "mask", "marker", "symbol"];

    // Computed properties that may reference another element with url(#id).
    const URL_PROPERTIES = ["filter", "clip-path", "mask", "fill", "stroke", "marker-start", "marker-mid",
        "marker-end"];

    // Elements whose content renders isolated (into its own image), so blending inside cannot reach the layers
    // below.
    const ISOLATED_SELECTOR = "pattern, mask, clipPath, marker, filter";

    // A computed style that blends with the content below (layers composited separately would differ).
    function blends(style) {
        const blend = style.getPropertyValue("mix-blend-mode");
        return (!!blend && blend !== "normal") || style.getPropertyValue("isolation") === "isolate";
    }

    function isHeader(node) {
        return node.namespaceURI === SVG_NS && HEADER_TAGS.includes(node.localName);
    }

    // Adds the fragment ids named by url(...#id) in a CSS value to `out`.
    function urlIds(value, out) {
        if (!value || value.indexOf("url(") < 0) return;
        value.replace(/url\(\s*["']?([^"')]*)/g, (m, url) => {
            const i = url.indexOf("#");
            if (i >= 0 && i < url.length - 1) out.add(url.slice(i + 1));
            return m;
        });
    }

    // Adds the ids an element's attributes reference (href="#id", url(#id) in any attribute) to `out`.
    function attrRefs(el, out) {
        const attrs = el.attributes;
        if (!attrs) return;
        for (let i = 0; i < attrs.length; i++) {
            const attr = attrs[i];
            if (attr.localName === "href") {
                if (el.localName !== "a" && attr.value[0] === "#" && attr.value.length > 1) out.add(attr.value.slice(1));
            } else {
                urlIds(attr.value, out);
            }
        }
    }

    // A filter whose primitives read the content beneath the element (a separate layer cannot provide it).
    function readsBackground(filter) {
        const background = /^Background(Image|Alpha)$/;
        return [filter, ...filter.querySelectorAll("*")].some((p) =>
            background.test((p.getAttribute("in") || "").trim()) || background.test((p.getAttribute("in2") || "").trim()));
    }

    function hasClass(node) {
        const cls = node.getAttribute && node.getAttribute("class");
        return !!(cls && cls.trim());
    }

    /**
     * Create a snapshotter for `root`: draws the root's children, as a standalone SVG of the given size and
     * viewBox, into a 2D canvas context. Call `prepare()` once, then `capture(ctx)` per frame.
     *
     * Change tracking: one MutationObserver on the root subtree, the defs and the SVG's `<style>` blocks
     * (present at `prepare()`). A mutation invalidates the cached markup of the changed node and its ancestors;
     * an attribute change also invalidates descendants with a `class` (their baked computed styles may inherit
     * from it); a change in defs or a `<style>` block invalidates everything. Page stylesheets are not observed.
     *
     * Layer cache (`layers`, default true): the root's element children are layers (children that draw nothing
     * by themselves, such as defs, style or a gradient, are copied into every layer instead). Each visible layer
     * is rasterized alone, in a standalone SVG with the same size, viewBox, defs and style blocks as the full
     * frame (plus the `<style>` blocks of the other layers), and kept as an ImageBitmap; a frame draws the
     * background and then the layer bitmaps in document order. Only layers that changed are rasterized again: a
     * change inside a layer marks that layer; a change in defs, in a `<style>` block, in a non-drawing root child
     * or in an attribute of the root marks every layer. Hidden layers (`display:none`, `opacity:0`,
     * `visibility:hidden` without a visible descendant) are skipped. A frame is drawn as one image instead (and
     * counted in `stats.fullFrames`) when compositing the layers separately would not be exact: a visible layer or
     * one of its descendants has a computed `mix-blend-mode` other than normal or `isolation: isolate`, uses a
     * filter reading `BackgroundImage`/`BackgroundAlpha`, or references (`href="#id"`, `url(#id)`, also through
     * referenced defs) an element in another layer.
     *
     * Resources: an SVG decoded as an image loads nothing external, so `href`/`xlink:href` on `<image>` and
     * `<feImage>`, `src` on HTML `<img>` and `url(...)` in `style` attributes and `<style>` blocks (including
     * `@font-face`) are replaced by `data:` URIs. URLs resolve against `document.baseURI`; local `#id` and existing
     * `data:` URIs are left alone. Each URL is fetched once per snapshotter; `prepare()` fetches the URLs present
     * then, and a capture awaits URLs first seen in its frame. A failed URL is left out of the markup and adds
     * `"Could not inline <url>: <reason>"` to `warnings` once.
     *
     * @function Snap.snapshotter
     * @param {Snap.Element} root Element whose children are captured.
     * @param {{width: number, height: number, viewBox: {x: number, y: number, width: number, height: number},
     *     background: (string|null), defs: (Snap.Element|Element|Array|undefined), layers: boolean,
     *     redrawUnchanged: boolean}} options
     *     `width`/`height`: output pixels. `viewBox`: the area to capture, in root user units (default
     *     0 0 width height). `background`: CSS colour drawn under the frame, or null (transparent; the default).
     *     `defs`: defs element(s) to include, default `Snap._.getSomeDefs(root.paper)`. `layers` (default true):
     *     layer caching (see above). `redrawUnchanged` (default false): when a frame is skipped, draw the
     *     previous frame again; otherwise the context is left untouched (it is drawn anyway if `ctx` differs from
     *     the previous capture's).
     * @returns {{prepare: function(): Promise<void>, capture: function(CanvasRenderingContext2D):
     *     Promise<{changed: boolean}>, dispose: function(): void, warnings: string[],
     *     canvas: (OffscreenCanvas|HTMLCanvasElement), context: CanvasRenderingContext2D,
     *     stats: {frames: number, skipped: number, serializedElements: number, rasterizedLayers: number,
     *     decodedFrames: number, fullFrames: number, fetches: number}}}
     *     `stats` counts since `prepare()`: `frames` captures, `skipped` captures without a change,
     *     `serializedElements` elements whose markup was rebuilt (cache hits are not counted),
     *     `rasterizedLayers` layer images decoded (layer mode), `decodedFrames` whole-frame images decoded (with
     *     `layers: false`, or the layer fallback), `fullFrames` frames drawn as one image because the layer check
     *     failed (layer mode only), `fetches` resources fetched. `canvas` is a width x height
     *     canvas (OffscreenCanvas when available) created on first access, `context` its 2D context.
     */
    Snap.snapshotter = function (root, options) {
        options = options || {};
        if (!root || !root.node) throw new Error("snapshotter: root must be a Snap element");
        const width = Math.max(1, Math.round(options.width));
        const height = Math.max(1, Math.round(options.height));
        if (!(width > 0 && height > 0)) throw new Error("snapshotter: width and height are required");
        const viewBox = options.viewBox || {x: 0, y: 0, width, height};
        const background = options.background == null ? null : options.background;
        const redrawUnchanged = !!options.redrawUnchanged;
        const useLayers = options.layers !== false;
        // Internal (tests): markup passes per frame before pending resources stop being awaited.
        const maxResolvePasses = Math.max(1, Math.round(options._maxResolvePasses) || 5);
        const rootNode = root.node;
        const doc = rootNode.ownerDocument;
        const win = doc.defaultView;

        let defsNodes = options.defs || Snap._.getSomeDefs(root.paper || root);
        defsNodes = (Array.isArray(defsNodes) ? defsNodes : [defsNodes])
            .map((d) => d && (d.node || d)).filter(Boolean);

        // The outermost svg; its <style> blocks outside root and defs are carried over (as svgEncapsulate does).
        let rootSvg = rootNode;
        while (rootSvg.ownerSVGElement) rootSvg = rootSvg.ownerSVGElement;

        // Scratch element to merge baked properties into an existing style attribute, as standaloneMarkup does
        // on its clone.
        const scratch = doc.createElementNS(SVG_NS, "g");
        const serializer = new win.XMLSerializer();

        // Namespace prefixes used by serialized attributes; declared on the outer <svg>.
        const prefixes = new Map([[XLINK_NS, "xlink"]]);

        let cache = new WeakMap();
        let styleNodes = [];
        let observer = null;
        let prepared = false;
        let disposed = false;
        let dirty = true;
        // The images or bitmaps the last frame was drawn from, in order; null before the first frame.
        let lastFrame = null;
        let lastCtx = null;
        let queue = Promise.resolve();

        // Resource inlining. `resolved` holds finished URLs (data: URI, or null when it failed), `inflight` the
        // fetches still running. Both live as long as the snapshotter, so each URL is fetched once.
        const resolved = new Map();
        const inflight = new Map();
        // Per markup pass: elements serialized while one of their URLs was pending, and the fetches to await.
        // Their markup (and their ancestors') is dropped once the fetches end, so markup with an unresolved URL
        // never stays in the cache.
        let pendingNodes = new Set();
        let pendingFetches = new Set();
        let pendingHrefs = new Set();
        // Elements whose cached markup still holds a URL that was pending when a frame stopped waiting (the pass
        // limit), and those URLs. The next capture rebuilds the elements; a URL finishing marks the frame dirty.
        const staleNodes = new Set();
        const staleHrefs = new Set();

        const warnings = [];
        const stats = {frames: 0, skipped: 0, serializedElements: 0, rasterizedLayers: 0, decodedFrames: 0,
            fullFrames: 0, fetches: 0};

        function resetStats() {
            stats.frames = stats.skipped = stats.serializedElements = stats.rasterizedLayers = stats.decodedFrames =
                stats.fullFrames = stats.fetches = 0;
        }

        // Layer cache: layer node -> entry. `version` goes up whenever the layer may have changed; the bitmap is
        // current when `bmVersion === version`, the check result `info` when `infoVersion === version`.
        // `structureVersion` goes up when elements are added or removed or an id changes (cross-layer references).
        let layers = new Map();
        let structureVersion = 0;

        function prefixFor(attr) {
            let prefix = prefixes.get(attr.namespaceURI);
            if (!prefix) {
                prefix = attr.prefix && attr.prefix !== "xlink" && attr.prefix !== "xml" && attr.prefix !== "xmlns"
                    && ![...prefixes.values()].includes(attr.prefix) ? attr.prefix : "ns" + prefixes.size;
                prefixes.set(attr.namespaceURI, prefix);
            }
            return prefix;
        }

        // ---- resource inlining ----

        // fetch -> Blob -> FileReader data: URI. A failure is cached as null and warned once.
        function load(href) {
            stats.fetches++;
            const p = win.fetch(href)
                .then((response) => {
                    if (!response.ok) throw new Error("HTTP " + response.status);
                    return response.blob();
                })
                .then((blob) => new Promise((resolve, reject) => {
                    const reader = new win.FileReader();
                    reader.onload = () => resolve(reader.result);
                    reader.onerror = () => reject(reader.error || new Error("could not read the response"));
                    reader.readAsDataURL(blob);
                }))
                .then((dataUrl) => {
                    if (disposed) return;
                    resolved.set(href, dataUrl);
                }, (e) => {
                    if (disposed) return;
                    resolved.set(href, null);
                    warnings.push("Could not inline " + href + ": " + (e && e.message || e));
                })
                .then(() => {
                    if (disposed) return;
                    inflight.delete(href);
                    if (staleHrefs.delete(href)) dirty = true;
                });
            inflight.set(href, p);
            return p;
        }

        // The data: URI for a resource URL as written in the document (resolved against the document base).
        // Returns `raw` unchanged for a local #id, an existing data: URI or an empty value; null when the resource
        // could not be fetched; undefined while it is pending (`node` is then recorded for re-serialization).
        function inlineUrl(raw, node) {
            const url = raw.trim();
            if (!url || url[0] === "#" || /^data:/i.test(url)) return raw;
            let href;
            try {
                href = new win.URL(url, doc.baseURI).href;
            } catch (e) {
                href = url;
                if (!resolved.has(href)) {
                    resolved.set(href, null);
                    warnings.push("Could not inline " + href + ": invalid URL");
                }
            }
            if (resolved.has(href)) return resolved.get(href);
            pendingFetches.add(inflight.get(href) || load(href));
            pendingHrefs.add(href);
            pendingNodes.add(node);
            return undefined;
        }

        // CSS with every external url(...) replaced by its data: URI. A failed resource becomes url(""); a
        // pending one is left as written (its node is re-serialized once it resolves).
        function inlineCss(css, node) {
            if (!css || css.toLowerCase().indexOf("url(") < 0) return css;
            return css.replace(CSS_URL, (match, dq, sq, bare) => {
                const raw = cssUnescape(dq !== undefined ? dq : sq !== undefined ? sq : bare || "");
                // A reference with a fragment names an element (a paint server, a filter), not a file to embed;
                // fetching it could pull in the whole page.
                if (raw.indexOf("#") >= 0) return match;
                const value = inlineUrl(raw, node);
                if (value === undefined || value === raw) return match;
                return "url(" + cssString(value === null ? "" : value) + ")";
            });
        }

        // Inline the resources of a detached clone in place (a foreignObject unit). Pending URLs are recorded
        // against `owner`, the original node whose cached markup holds the clone.
        function inlineClone(clone, owner) {
            const all = [clone, ...clone.querySelectorAll("*")];
            for (const el of all) {
                const ns = el.namespaceURI;
                if (ns === SVG_NS && INLINE_HREF_TAGS.includes(el.localName)) {
                    for (const attrNs of [null, XLINK_NS]) {
                        const raw = el.getAttributeNS(attrNs, "href");
                        if (raw === null) continue;
                        const value = inlineUrl(raw, owner);
                        if (value === null) el.removeAttributeNS(attrNs, "href");
                        else if (value !== undefined && value !== raw) el.setAttributeNS(attrNs, "href", value);
                    }
                } else if (ns === XHTML_NS && el.localName === "img") {
                    const raw = el.getAttribute("src");
                    if (raw !== null) {
                        const value = inlineUrl(raw, owner);
                        if (value === null) el.removeAttribute("src");
                        else if (value !== undefined && value !== raw) el.setAttribute("src", value);
                        // srcset would win over src, and cannot load inside an image.
                        if (value !== undefined) el.removeAttribute("srcset");
                    }
                }
                const style = el.getAttribute("style");
                if (style) {
                    const css = inlineCss(style, owner);
                    if (css !== style) el.setAttribute("style", css);
                }
                if (el.localName === "style") {
                    const css = el.textContent;
                    const inlined = inlineCss(css, owner);
                    if (inlined !== css) el.textContent = inlined;
                }
            }
        }

        // Style attribute value with the baked computed properties merged in.
        function bakedStyle(node) {
            const computed = win.getComputedStyle(node);
            const own = node.getAttribute("style");
            if (own === null) scratch.removeAttribute("style"); else scratch.setAttribute("style", own);
            for (const prop of BAKED_STYLE_PROPERTIES) {
                const value = computed.getPropertyValue(prop);
                if (!value) continue;
                scratch.style.setProperty(prop, localPaintServer(value));
            }
            return scratch.getAttribute("style") || "";
        }

        // A node serialized as one unit: foreignObject (and non-SVG content), via XMLSerializer on a clone with
        // classed elements baked, exactly as standaloneMarkup does.
        function serializeUnit(node) {
            const clone = node.cloneNode(true);
            const originals = [node, ...node.querySelectorAll("[class]")];
            const copies = [clone, ...clone.querySelectorAll("[class]")];
            for (let i = 0; i < originals.length; i++) {
                if (!hasClass(originals[i]) || !copies[i].style) continue;
                const computed = win.getComputedStyle(originals[i]);
                for (const prop of BAKED_STYLE_PROPERTIES) {
                    const value = computed.getPropertyValue(prop);
                    if (!value) continue;
                    copies[i].style.setProperty(prop, localPaintServer(value));
                }
            }
            inlineClone(clone, node);
            return serializer.serializeToString(clone);
        }

        function serializeChildren(node, skip) {
            let res = "";
            const children = node.childNodes;
            const css = node.localName === "style";
            for (let i = 0; i < children.length; i++) {
                const child = children[i];
                if (child.nodeType === 1) {
                    if (skip && skip.includes(child)) continue;
                    res += serializeElement(child);
                } else if (child.nodeType === 3) {
                    res += escapeText(css ? inlineCss(child.nodeValue, node) : child.nodeValue);
                } else if (child.nodeType === 4) {
                    res += cdata(css ? inlineCss(child.nodeValue, node) : child.nodeValue);
                }
            }
            return res;
        }

        function serializeElement(node) {
            const cached = cache.get(node);
            if (cached !== undefined) return cached;
            stats.serializedElements++;
            let res;
            if (node.namespaceURI !== SVG_NS || node.localName === "foreignObject") {
                res = serializeUnit(node);
            } else {
                const tag = node.localName;
                const hrefTag = INLINE_HREF_TAGS.includes(tag);
                const baked = hasClass(node) ? bakedStyle(node) : null;
                res = "<" + tag;
                const attrs = node.attributes;
                for (let i = 0; i < attrs.length; i++) {
                    const attr = attrs[i];
                    const ns = attr.namespaceURI;
                    if (ns === XMLNS_NS || (!ns && (attr.name === "xmlns" || attr.name.startsWith("xmlns:")))) continue;
                    let name;
                    if (!ns) name = attr.localName;
                    else if (ns === XML_NS) name = "xml:" + attr.localName;
                    else name = prefixFor(attr) + ":" + attr.localName;
                    let value = (baked !== null && !ns && attr.localName === "style") ? baked : attr.value;
                    if (!ns && attr.localName === "style") {
                        value = inlineCss(value, node);
                    } else if (hrefTag && attr.localName === "href" && (!ns || ns === XLINK_NS)) {
                        const inlined = inlineUrl(value, node);
                        if (inlined === null) continue; // could not be fetched: the reference is left out
                        if (inlined !== undefined) value = inlined;
                    }
                    res += " " + name + "=\"" + escapeAttr(value) + "\"";
                }
                if (baked && node.getAttribute("style") === null) {
                    res += " style=\"" + escapeAttr(inlineCss(baked, node)) + "\"";
                }
                const inner = serializeChildren(node);
                res += inner ? ">" + inner + "</" + tag + ">" : "/>";
            }
            cache.set(node, res);
            return res;
        }

        function defsMarkup() {
            let res = "";
            for (const d of defsNodes) {
                const markup = serializeElement(d);
                res += d.localName === "defs" ? markup : "<defs>" + markup + "</defs>";
            }
            return res;
        }

        function collectStyleNodes() {
            const found = rootSvg.querySelectorAll ? rootSvg.querySelectorAll("style") : [];
            return Array.from(found).filter((s) =>
                !rootNode.contains(s) && !defsNodes.some((d) => d.contains(s)));
        }

        function stylesMarkup() {
            let res = "";
            for (const s of styleNodes) {
                let markup = cache.get(s);
                if (markup === undefined) {
                    const css = s.textContent;
                    markup = css && css.trim() ? "<style>" + cdata(inlineCss(css, s)) + "</style>" : "";
                    cache.set(s, markup);
                }
                res += markup;
            }
            return res;
        }

        // The standalone document around `body`. The caller serializes the body first: it may register new
        // namespace prefixes for the opening tag.
        function svgDocument(body) {
            let open = "<svg xmlns=\"" + SVG_NS + "\"";
            prefixes.forEach((prefix, ns) => {
                open += " xmlns:" + prefix + "=\"" + escapeAttr(ns) + "\"";
            });
            open += " x=\"0\" y=\"0\" width=\"" + width + "\" height=\"" + height + "\" viewBox=\"" +
                viewBox.x + " " + viewBox.y + " " + viewBox.width + " " + viewBox.height + "\">";
            return open + body + "</svg>";
        }

        function frameMarkup() {
            return svgDocument(defsMarkup() + stylesMarkup() + serializeChildren(rootNode, defsNodes));
        }

        // One layer as a standalone document: the full frame's defs, styles and non-drawing root children, the
        // <style> blocks of the other layers (they apply to the whole document, in document order) and the layer.
        function layerMarkup(layer) {
            let body = defsMarkup() + stylesMarkup();
            const children = rootNode.childNodes;
            for (let i = 0; i < children.length; i++) {
                const child = children[i];
                if (child.nodeType !== 1 || defsNodes.includes(child)) continue;
                if (child === layer || isHeader(child)) {
                    body += serializeElement(child);
                } else if (child.querySelector("style")) {
                    const styles = child.querySelectorAll("style");
                    for (let j = 0; j < styles.length; j++) body += serializeElement(styles[j]);
                }
            }
            return svgDocument(body);
        }

        // The markup built by `build` (a full frame or one layer) with every resource resolved. URLs first seen in a pass are awaited; the elements that
        // used them are then invalidated (with their ancestors) and the frame is assembled again, which
        // re-serializes only those elements. Markup with a pending URL therefore never stays in the cache.
        //
        // Mutations that arrive while fetches run are taken in before the next pass, so they are part of this
        // frame; `dirty` is restored to its value at entry before each pass (later mutations set it again). A layer
        // pass (`layerPass`) leaves `dirty` set: the frame's other layers may not include those mutations.
        // If the pass limit is reached with URLs still pending, the elements that used them are kept as stale.
        async function resolvedMarkup(build, layerPass) {
            const dirtyAtEntry = dirty;
            for (let pass = 0; ; pass++) {
                // Records still queued must reach the markup cache (and the layer versions) before they are read.
                processRecords(observer.takeRecords());
                pendingNodes = new Set();
                pendingFetches = new Set();
                pendingHrefs = new Set();
                if (!layerPass) dirty = dirtyAtEntry;
                const markup = build();
                if (!pendingFetches.size) return markup;
                if (pass + 1 >= maxResolvePasses) {
                    // The DOM kept bringing new URLs (or the limit is low): stop waiting, rebuild these later.
                    pendingNodes.forEach((n) => staleNodes.add(n));
                    pendingHrefs.forEach((h) => {
                        if (inflight.has(h)) staleHrefs.add(h);
                    });
                    return markup;
                }
                const nodes = pendingNodes;
                await Promise.all(pendingFetches);
                if (disposed) throw new Error("snapshotter: disposed");
                for (const node of nodes) invalidateUp(node);
            }
        }

        // Rebuild the elements left with a pending URL by an earlier frame.
        function flushStale() {
            if (!staleNodes.size) return;
            staleNodes.forEach((n) => {
                invalidateUp(n);
                markLayersOf(n);
            });
            staleNodes.clear();
            dirty = true;
        }

        // ---- change tracking ----

        // The child of root that contains node; root for root itself; null outside root.
        function topChild(node) {
            if (node === rootNode) return rootNode;
            while (node && node.parentNode !== rootNode) node = node.parentNode;
            return node || null;
        }

        function markLayer(node) {
            const entry = layers.get(node);
            if (entry) entry.version++;
        }

        function markAllLayers() {
            layers.forEach((entry) => entry.version++);
        }

        // Mark the layers whose image may depend on node: its own layer, or all of them for anything else.
        function markLayersOf(node) {
            const top = rootNode.contains(node) ? topChild(node) : null;
            if (top && top !== rootNode && !isHeader(top)) markLayer(top); else markAllLayers();
        }

        // An element that has or contains an id (adding or removing it can change what a reference resolves to).
        function hasId(node) {
            return node.nodeType === 1 && (node.hasAttribute("id") || !!node.querySelector("[id]"));
        }

        // Layer bookkeeping for one mutation record (not a global invalidation). `removed` holds the nodes removed
        // from root earlier in the same batch: a node removed and added back in one batch (a move) was observed
        // the whole time, so its bitmap stays valid.
        function trackLayers(record, el, removed) {
            if (record.type === "attributes" ? record.attributeName === "id" :
                record.type === "childList" && (Array.prototype.some.call(record.addedNodes, hasId) ||
                    Array.prototype.some.call(record.removedNodes, hasId))) {
                structureVersion++;
            }
            const top = topChild(el);
            if (!top) {
                markAllLayers(); // outside root: defs passed in options
            } else if (top !== rootNode) {
                if (isHeader(top)) markAllLayers(); else markLayer(top);
            } else if (record.type === "attributes") {
                markAllLayers(); // every layer inherits from root
            } else if (record.type === "childList") {
                record.removedNodes.forEach((n) => {
                    removed.add(n);
                    if (n.nodeType === 1 && isHeader(n)) markAllLayers();
                });
                record.addedNodes.forEach((n) => {
                    if (n.nodeType !== 1) return;
                    if (isHeader(n)) markAllLayers();
                    else if (!removed.has(n)) markLayer(n);
                });
            }
        }

        function invalidateAll() {
            cache = new WeakMap();
        }

        // Drop the cached markup of node and its ancestors, up to (not including) stop, default root.
        // A cached ancestor is returned without visiting its children, so the whole chain must go.
        function invalidateUp(node, stop) {
            stop = stop || rootNode;
            while (node && node !== stop && node !== rootNode) {
                cache.delete(node);
                node = node.parentNode;
            }
        }

        function invalidateSubtree(node) {
            if (node.nodeType !== 1) return;
            cache.delete(node);
            const all = node.querySelectorAll("*");
            for (let i = 0; i < all.length; i++) cache.delete(all[i]);
        }

        // A <style> element, or an element containing one: its CSS may change any classed element's bake.
        function hasStyle(node) {
            return node.nodeType === 1 && (node.localName === "style" || !!node.querySelector("style"));
        }

        function touchesStyle(record, el) {
            if (el.closest && el.closest("style")) return true;
            if (record.type !== "childList") return false;
            for (const n of record.addedNodes) if (hasStyle(n)) return true;
            for (const n of record.removedNodes) if (hasStyle(n)) return true;
            return false;
        }

        function processRecords(records) {
            const removed = new Set();
            for (const record of records) {
                dirty = true;
                const target = record.target;
                const el = target.nodeType === 1 ? target : target.parentNode;
                if (!el) continue;
                // A change in defs or in any <style> block (outside root, or inside it) invalidates everything.
                if (defsNodes.some((d) => d.contains(target)) || styleNodes.some((s) => s.contains(target)) ||
                    touchesStyle(record, el)) {
                    invalidateAll();
                    markAllLayers();
                    structureVersion++;
                    continue;
                }
                invalidateUp(el);
                if (useLayers) trackLayers(record, el, removed);
                if (record.type === "attributes") {
                    // Classed descendants may inherit a baked value from el; their cached ancestors between
                    // them and el (an unclassed group, a foreignObject unit) must be rebuilt as well.
                    const classed = el.querySelectorAll("[class]");
                    for (let i = 0; i < classed.length; i++) invalidateUp(classed[i], el);
                } else if (record.type === "childList") {
                    record.addedNodes.forEach(invalidateSubtree);
                }
            }
        }

        // ---- decode and draw ----

        // Markup -> Blob -> object URL -> Image.decode(). Chrome taints the canvas when an SVG image loaded
        // from a blob: URL contains a foreignObject (then getImageData and VideoFrame fail), but not when the
        // same markup comes from a data: URL, so such frames go through a data: URL instead.
        // `counter`: the stats field to count the decode in (`rasterizedLayers` or `decodedFrames`).
        async function decode(markup, counter) {
            const useBlob = markup.indexOf("<foreignObject") < 0;
            const url = useBlob
                ? win.URL.createObjectURL(new win.Blob([markup], {type: "image/svg+xml"}))
                : "data:image/svg+xml;charset=utf-8," + win.encodeURIComponent(markup);
            try {
                const img = new win.Image();
                img.src = url;
                await img.decode();
                stats[counter]++;
                return img;
            } catch (e) {
                throw new Error("snapshotter: the frame image could not be decoded");
            } finally {
                if (useBlob) win.URL.revokeObjectURL(url);
            }
        }

        // Draws the background, then each image or bitmap of `frame` in order (source-over).
        function draw(ctx, frame) {
            ctx.save();
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.globalAlpha = 1;
            ctx.globalCompositeOperation = "source-over";
            ctx.clearRect(0, 0, width, height);
            if (background) {
                ctx.fillStyle = background;
                ctx.fillRect(0, 0, width, height);
            }
            for (const img of frame) ctx.drawImage(img, 0, 0, width, height);
            ctx.restore();
        }

        // ---- layers ----

        function elementById(id) {
            const sel = "#" + win.CSS.escape(id);
            const found = rootSvg.querySelector(sel);
            if (found) return found;
            for (const d of defsNodes) {
                const inDefs = d.getAttribute("id") === id ? d : d.querySelector(sel);
                if (inDefs) return inDefs;
            }
            return null;
        }

        // The layer check, from computed styles: `hidden`, `exact` (no blending, isolation or background filter)
        // and `refs`, the ids referenced outside the layer (directly or through referenced elements). Costs a
        // computed style per element, so it runs only when the layer changed.
        function layerInfo(layer) {
            const cs = win.getComputedStyle(layer);
            if (cs.display === "none" || parseFloat(cs.opacity) === 0) return {hidden: true, exact: true, refs: []};
            let visible = cs.visibility === "visible";
            let exact = true;
            const ids = new Set();
            const all = [layer, ...layer.querySelectorAll("*")];
            for (const el of all) {
                const s = el === layer ? cs : win.getComputedStyle(el);
                if (!visible && s.visibility === "visible") visible = true;
                if (blends(s)) exact = false;
                for (const prop of URL_PROPERTIES) urlIds(s.getPropertyValue(prop), ids);
                attrRefs(el, ids);
            }
            if (!visible) return {hidden: true, exact: true, refs: []};
            // Every id referenced outside the layer is kept, resolved or not: an id that resolves later (into
            // another layer) must be checked again when the structure changes.
            const refs = [];
            const seen = new Set();
            const todo = [...ids];
            while (todo.length) {
                const id = todo.pop();
                if (seen.has(id)) continue;
                seen.add(id);
                const target = elementById(id);
                if (target && layer.contains(target)) continue; // scanned above
                refs.push(id);
                if (!target) continue;
                if (target.localName === "filter" && readsBackground(target)) exact = false;
                // Content drawn in place (use, and what it references) blends with what lies below; content of a
                // pattern, mask, clipPath, marker or filter renders isolated.
                const isolated = !!target.closest(ISOLATED_SELECTOR);
                const more = new Set();
                for (const el of [target, ...target.querySelectorAll("*")]) {
                    attrRefs(el, more);
                    if (exact && !isolated && !el.closest(ISOLATED_SELECTOR) && blends(win.getComputedStyle(el))) {
                        exact = false;
                    }
                }
                more.forEach((m) => todo.push(m));
            }
            return {hidden: false, exact, refs};
        }

        // True when the layer references an element of another layer (it would be missing from the layer image).
        function crossesLayers(layer, entry) {
            const key = structureVersion + ":" + entry.infoVersion;
            if (entry.crossKey === key) return entry.cross;
            let cross = false;
            for (const id of entry.info.refs) {
                const target = elementById(id);
                const top = target && rootNode.contains(target) ? topChild(target) : null;
                if (top && top !== layer && top !== rootNode && !isHeader(top)) {
                    cross = true;
                    break;
                }
            }
            entry.crossKey = key;
            entry.cross = cross;
            return cross;
        }

        // A decoded layer image as an ImageBitmap of width x height, rasterized by drawImage into a canvas exactly
        // as a full frame is. createImageBitmap(img) is not used directly: Chrome resamples embedded raster images
        // differently there, and marks the bitmap cross-origin when the SVG contains a foreignObject (even from a
        // data: URL) although drawImage(img) does not taint. The canvas gets the target context's
        // willReadFrequently: a software canvas and an accelerated one resample images differently.
        function toBitmap(img, ctx) {
            const attrs = ctx.getContextAttributes ? ctx.getContextAttributes() : null;
            const settings = {willReadFrequently: !!(attrs && attrs.willReadFrequently)};
            if (win.OffscreenCanvas) {
                const canvas = new win.OffscreenCanvas(width, height);
                canvas.getContext("2d", settings).drawImage(img, 0, 0, width, height);
                return Promise.resolve(canvas.transferToImageBitmap());
            }
            const canvas = doc.createElement("canvas");
            canvas.width = width;
            canvas.height = height;
            canvas.getContext("2d", settings).drawImage(img, 0, 0, width, height);
            return win.createImageBitmap(canvas);
        }

        function closeBitmap(entry) {
            if (entry.bitmap) entry.bitmap.close();
            entry.bitmap = null;
            entry.bmVersion = 0;
        }

        function clearLayers() {
            layers.forEach(closeBitmap);
            layers = new Map();
        }

        // The frame as layer bitmaps in document order, rasterizing the layers that changed; null when the layer
        // check fails and the frame must be drawn as one image.
        async function layeredFrame(ctx) {
            const nodes = [];
            const children = rootNode.children;
            for (let i = 0; i < children.length; i++) {
                const child = children[i];
                if (!defsNodes.includes(child) && !isHeader(child)) nodes.push(child);
            }
            const present = new Set(nodes);
            layers.forEach((entry, node) => {
                if (!present.has(node)) {
                    closeBitmap(entry);
                    layers.delete(node);
                }
            });
            const visible = [];
            for (const node of nodes) {
                let entry = layers.get(node);
                if (!entry) {
                    entry = {version: 1, bmVersion: 0, bitmap: null, info: null, infoVersion: 0, crossKey: null,
                        cross: false};
                    layers.set(node, entry);
                }
                if (entry.infoVersion !== entry.version) {
                    entry.info = layerInfo(node);
                    entry.infoVersion = entry.version;
                }
                if (entry.info.hidden) closeBitmap(entry); else visible.push(node);
            }
            for (const node of visible) {
                const entry = layers.get(node);
                if (!entry.info.exact || crossesLayers(node, entry)) return null;
            }
            // Rasterize the changed layers. The new bitmaps replace the old ones only when all are done.
            const built = [];
            try {
                for (const node of visible) {
                    const entry = layers.get(node);
                    if (entry.bitmap && entry.bmVersion === entry.version) continue;
                    let version = 0;
                    const markup = await resolvedMarkup(() => {
                        version = entry.version; // the changes recorded so far are in this markup
                        return layerMarkup(node);
                    }, true);
                    built.push({entry, version, bitmap: await toBitmap(await decode(markup, "rasterizedLayers"), ctx)});
                    if (disposed) throw new Error("snapshotter: disposed");
                }
            } catch (e) {
                built.forEach((b) => b.bitmap.close());
                throw e;
            }
            for (const b of built) {
                if (b.entry.bitmap) b.entry.bitmap.close();
                b.entry.bitmap = b.bitmap;
                b.entry.bmVersion = b.version;
            }
            return visible.map((node) => layers.get(node).bitmap);
        }

        async function doCapture(ctx) {
            if (disposed) throw new Error("snapshotter: disposed");
            if (!prepared) throw new Error("snapshotter: call prepare() before capture()");
            processRecords(observer.takeRecords());
            flushStale();
            stats.frames++;
            if (!dirty && lastFrame) {
                stats.skipped++;
                if (redrawUnchanged || ctx !== lastCtx) draw(ctx, lastFrame);
                lastCtx = ctx;
                return {changed: false};
            }
            dirty = false;
            let frame;
            try {
                frame = useLayers ? await layeredFrame(ctx) : null;
                if (!frame) {
                    if (useLayers) stats.fullFrames++;
                    frame = [await decode(await resolvedMarkup(frameMarkup, false), "decodedFrames")];
                }
            } catch (e) {
                dirty = true; // the frame was not drawn: a retry must not report {changed: false}
                throw e;
            }
            if (disposed) throw new Error("snapshotter: disposed");
            draw(ctx, frame);
            lastFrame = frame;
            lastCtx = ctx;
            return {changed: true};
        }

        // Output canvas (width x height) for callers that need a drawing target without creating DOM themselves
        // (the recorder). Created on first use: an OffscreenCanvas when available, as the layer bitmaps are.
        let outCanvas = null;
        let outContext = null;

        function outputCanvas() {
            if (!outCanvas) {
                if (win.OffscreenCanvas) {
                    outCanvas = new win.OffscreenCanvas(width, height);
                } else {
                    outCanvas = doc.createElement("canvas");
                    outCanvas.width = width;
                    outCanvas.height = height;
                }
                outContext = outCanvas.getContext("2d");
            }
            return outCanvas;
        }

        const shot = {
            warnings,
            stats,
            /**
             * A canvas of `width` x `height` pixels to capture into (an OffscreenCanvas when the browser has one,
             * otherwise a detached canvas element), created on first access. Usable as a `VideoFrame` source.
             * @type {(OffscreenCanvas|HTMLCanvasElement)}
             */
            get canvas() {
                return outputCanvas();
            },
            /**
             * The 2D context of {@link canvas} (default attributes), for `capture(shot.context)`.
             * @type {(OffscreenCanvasRenderingContext2D|CanvasRenderingContext2D)}
             */
            get context() {
                outputCanvas();
                return outContext;
            },
            /**
             * Start observing changes and reset the caches and `stats`.
             * @returns {Promise<void>}
             */
            prepare() {
                if (disposed) return Promise.reject(new Error("snapshotter: disposed"));
                if (observer) observer.disconnect();
                styleNodes = collectStyleNodes();
                observer = new win.MutationObserver(processRecords);
                const opts = {attributes: true, childList: true, characterData: true, subtree: true};
                observer.observe(rootNode, opts);
                defsNodes.forEach((d) => {
                    if (!rootNode.contains(d)) observer.observe(d, opts);
                });
                styleNodes.forEach((s) => observer.observe(s, opts));
                invalidateAll();
                clearLayers();
                structureVersion++;
                resetStats();
                dirty = true;
                lastFrame = null;
                lastCtx = null;
                prepared = true;
                // Fetch the resources referenced now (this also fills the markup cache for the first frame).
                const run = queue.then(() => resolvedMarkup(frameMarkup, false)).then(() => undefined);
                queue = run.catch(() => undefined);
                return run;
            },
            /**
             * Draw the current state into `ctx` (scaled to the context's top-left width x height pixels).
             * Captures are serialized. Rejects after `dispose()`.
             * @param {CanvasRenderingContext2D} ctx
             * @returns {Promise<{changed: boolean}>} `changed` is false when nothing changed since the last capture.
             */
            capture(ctx) {
                const run = queue.then(() => doCapture(ctx));
                queue = run.catch(() => undefined);
                return run;
            },
            /**
             * Disconnect the observer and release caches, images and layer bitmaps. Later captures reject.
             */
            dispose() {
                disposed = true;
                if (observer) observer.disconnect();
                observer = null;
                cache = new WeakMap();
                resolved.clear();
                inflight.clear();
                staleNodes.clear();
                staleHrefs.clear();
                clearLayers();
                lastFrame = null;
                lastCtx = null;
                outCanvas = null;
                outContext = null;
            }
        };
        return shot;
    };
});
