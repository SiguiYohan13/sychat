/* SY Chat - show/hide password, device notifications, translator, image viewer.
 * Loaded before chat_app.js. No inline styles/handlers (strict CSP).
 */
(() => {
    "use strict";

    const $ = (id) => document.getElementById(id);

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function load(key) { try { return localStorage.getItem(key); } catch (_) { return null; } }
    function save(key, value) { try { localStorage.setItem(key, value); } catch (_) {} }

    async function post(path, body) {
        const { csrfToken } = await (await fetch("/api/csrf")).json();
        const response = await fetch(path, {
            method: "POST",
            headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
            body: JSON.stringify(body)
        });
        if (!response.ok) throw new Error(`Request failed (${response.status})`);
        return response.status === 204 ? null : response.json();
    }

    /* ---- Show / hide password ---------------------------------------- */

    function addPasswordToggles() {
        document.querySelectorAll('input[type="password"]').forEach((input) => {
            const wrap = el("div", "pw-wrap");
            input.before(wrap);

            const button = el("button", "pw-toggle", "👁️");
            button.type = "button";
            wrap.append(input, button);

            const set = (visible) => {
                input.type = visible ? "text" : "password";
                button.textContent = visible ? "🙈" : "👁️";
                const label = visible ? "Hide password" : "Show password";
                button.setAttribute("aria-label", label);
                button.setAttribute("aria-pressed", String(visible));
                button.title = label;
            };

            set(false);
            /* keep the keyboard open on phones */
            button.addEventListener("pointerdown", (event) => event.preventDefault());
            button.addEventListener("click", () => set(input.type === "password"));
            /* hide again once the form is closed or sent */
            document.addEventListener("click", () => setTimeout(() => {
                if (!input.offsetParent) set(false);
            }, 500));
        });
    }

    /* ---- Device notifications ---------------------------------------- */

    const pushSupported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

    function toBytes(base64) {
        const raw = atob(base64.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (base64.length % 4)) % 4));
        return Uint8Array.from(raw, (c) => c.charCodeAt(0));
    }

    async function subscribe() {
        const registration = await navigator.serviceWorker.register("/sw.js");
        await navigator.serviceWorker.ready;

        const response = await fetch("/api/push/key");
        if (!response.ok) return;
        const { publicKey } = await response.json();
        if (!publicKey) return;

        const subscription = await registration.pushManager.getSubscription() ||
            await registration.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: toBytes(publicKey)
            });

        await post("/api/push/subscribe", {
            ...subscription.toJSON(),
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
        });
    }

    function say(message) {
        const note = el("div", "sy-note", message);
        note.setAttribute("role", "status");
        document.body.appendChild(note);
        setTimeout(() => note.remove(), 7000);
    }

    async function enableAlerts() {
        if (!pushSupported) {
            say("On iPhone or iPad: tap Share, then “Add to Home Screen”, open SY Chat from that icon and try again.");
            return;
        }

        /* Must run directly from a tap (Safari and Firefox require it). */
        const permission = await Notification.requestPermission();

        if (permission !== "granted") {
            say("Notifications are blocked. Allow them in your browser settings for this site.");
            return;
        }

        try {
            await subscribe();
            save("sy_alerts", "on");
            $("alerts-banner")?.remove();
            say("Device notifications are on.");
        } catch (error) {
            console.warn(error);
            say("Could not turn on notifications on this device.");
        }
    }

    function offerAlerts() {
        if (!pushSupported || $("alerts-banner") || load("sy_alerts") === "no") return;
        if (Notification.permission !== "default") return;

        const banner = el("div", "sy-banner");
        banner.id = "alerts-banner";
        const yes = el("button", "sy-banner-yes", "Turn on");
        const no = el("button", "sy-banner-no", "Not now");
        yes.type = no.type = "button";
        yes.addEventListener("click", enableAlerts);
        no.addEventListener("click", () => { save("sy_alerts", "no"); banner.remove(); });
        banner.append(el("span", "", "Get notified about messages, meetings and events?"), yes, no);
        document.body.appendChild(banner);
    }

    window.syExtras = {
        onLogin() {
            if (pushSupported && Notification.permission === "granted") {
                subscribe().catch((error) => console.warn(error));
            } else {
                offerAlerts();
            }
        },

        /* Only on a real "Log out": a shared device must stop receiving alerts. */
        async onLogout() {
            $("alerts-banner")?.remove();
            if (!pushSupported) return;
            try {
                const registration = await navigator.serviceWorker.getRegistration();
                const subscription = await registration?.pushManager.getSubscription();
                if (!subscription) return;
                await post("/api/push/unsubscribe", { endpoint: subscription.endpoint });
                await subscription.unsubscribe();
            } catch (error) {
                console.warn(error);
            }
        }
    };

    /* ---- Brand and translator ---------------------------------------- */

    const BRAND = /(SY[ -]?Chat)/i;
    const SKIP = [
        '[translate="no"]', "[data-unit]", "script", "style", "textarea", "svg", "pre", "option",
        "#current-user-display", "#current-room-display", "#admin-members-list",
        "#meeting-grid", "#meeting-room-name", "#profile-avatar-preview",
        ".file-name", ".link-button-label", ".link-button-host", ".avatar-circle"
    ].join(",");

    const units = new Set();                 // text nodes / attributes to translate
    const known = new WeakMap();             // node -> { original, shown }
    const results = new Map();               // "lang\noriginal" -> translation
    let translatorReady = false;
    let timer = null;

    const choice = () => load("sy_lang") || "auto";

    function targetLanguage() {
        if (!translatorReady || choice() === "off") return null;
        return choice() === "auto" ? (navigator.language || "en").slice(0, 2).toLowerCase() : choice();
    }

    function brandSpan(text) {
        const span = el("span", "brand notranslate", text);
        span.setAttribute("translate", "no");
        return span;
    }

    /* Writes text into a unit; "SY Chat" always sits in a non-selectable span. */
    function write(unit, text) {
        if (unit.attr) {
            unit.node.setAttribute(unit.attr, text);
        } else if (BRAND.test(text) || unit.node.dataset?.unit === "brand") {
            unit.node.replaceChildren(...text.split(BRAND).filter(Boolean)
                .map((part) => BRAND.test(part) ? brandSpan(part) : document.createTextNode(part)));
        } else {
            unit.node.nodeValue = text;
        }
        unit.shown = text;
    }

    function collect(root) {
        if (root.nodeType === Node.TEXT_NODE) return addText(root);
        if (root.nodeType !== Node.ELEMENT_NODE) return;

        [root, ...root.querySelectorAll("[placeholder],[title]")].forEach((node) => {
            if (node.closest?.('[translate="no"],#current-user-display,.file-name')) return;
            for (const attr of ["placeholder", "title"]) {
                const value = node.getAttribute?.(attr);
                if (value) addUnit(node, attr, value);
            }
        });

        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const found = [];
        while (walker.nextNode()) found.push(walker.currentNode);
        found.forEach(addText);
    }

    function addText(node) {
        const parent = node.parentElement;
        const text = node.nodeValue;
        if (!parent || !/\p{L}{2}/u.test(text) || parent.closest(SKIP)) return;

        if (BRAND.test(text)) {
            const holder = el("span");
            holder.dataset.unit = "brand";
            node.replaceWith(holder);
            const unit = { node: holder, original: text, shown: text };
            units.add(unit);
            known.set(holder, unit);
            write(unit, text);
            return;
        }

        addUnit(node, null, text);
    }

    const attrUnits = new WeakMap();

    function addUnit(node, attr, value) {
        if (attr) {
            const byName = attrUnits.get(node) || attrUnits.set(node, {}).get(node);
            if (byName[attr]) {
                if (byName[attr].shown !== value) byName[attr].original = byName[attr].shown = value;
                return;
            }
            units.add(byName[attr] = { node, attr, original: value, shown: value });
            return;
        }

        const existing = known.get(node);
        if (existing) {
            if (existing.shown !== value) existing.original = existing.shown = value;
            return;
        }
        const unit = { node, original: value, shown: value };
        known.set(node, unit);
        units.add(unit);
    }

    function schedule() {
        clearTimeout(timer);
        timer = setTimeout(translatePage, 300);
    }

    let running = false;

    async function translatePage() {
        if (running) return schedule();
        running = true;

        try {
            const lang = targetLanguage();
            const wanted = new Set();

            for (const unit of units) {
                if (!unit.node.isConnected) { units.delete(unit); continue; }

                const isMessage = !unit.attr && unit.node.parentElement?.closest(".msg-text,.notif-text");
                /* The interface is already in English: only translate what people wrote. */
                const skip = !lang || (lang === "en" && !isMessage);
                const trimmed = unit.original.trim();
                const translated = skip ? null : results.get(`${lang}\n${trimmed}`);
                const next = translated ? unit.original.replace(trimmed, () => translated) : unit.original;

                if (next !== unit.shown) write(unit, next);
                /* nothing to translate in the name alone */
                const hasWords = /\p{L}{2}/u.test(trimmed.replace(/SY[ -]?Chat/gi, ""));
                if (!skip && !translated && hasWords && trimmed.length <= 2000) wanted.add(trimmed);
            }

            let batch = [];
            let size = 0;
            /* Before login the server only accepts the interface texts. */
            const allowed = document.body.classList.contains("logged-in") ? null : new Set(
                [...units]
                    .filter((u) => (u.node.nodeType === 3 ? u.node.parentElement : u.node).closest("#auth-modal"))
                    .map((u) => u.original.trim()));

            for (const text of wanted) {
                if (allowed && !allowed.has(text)) continue;
                /* stay below the server's 32 KB body limit */
                if (batch.length === 40 || size + text.length > 6000) break;
                batch.push(text);
                size += text.length;
            }

            if (!batch.length) return;

            const { translations } = await post("/api/translate", { texts: batch, target: lang });
            batch.forEach((text, i) => results.set(`${lang}\n${text}`, translations[i]));
            schedule();
        } catch (error) {
            console.warn("Translation:", error.message);
        } finally {
            running = false;
        }
    }

    const LANGUAGE_NAMES = {
        en: "English", fr: "Français", es: "Español", de: "Deutsch", it: "Italiano", pt: "Português",
        nl: "Nederlands", pl: "Polski", ru: "Русский", uk: "Українська", tr: "Türkçe",
        ar: "العربية", zh: "中文", ja: "日本語", ko: "한국어"
    };

    function languagePicker() {
        const select = el("select", "sy-lang notranslate");
        select.setAttribute("translate", "no");
        select.setAttribute("aria-label", "Language");

        [["auto", "🌐 Automatic"], ["off", "🌐 Original"], ...Object.entries(LANGUAGE_NAMES)]
            .forEach(([value, label]) => {
                const option = el("option", "", label);
                option.value = value;
                select.appendChild(option);
            });

        select.value = choice();
        select.addEventListener("click", (event) => event.stopPropagation());
        select.addEventListener("change", () => {
            save("sy_lang", select.value);
            document.querySelectorAll(".sy-lang").forEach((s) => { s.value = select.value; });
            schedule();
        });
        return select;
    }

    async function startTranslator() {
        try {
            translatorReady = Boolean((await (await fetch("/api/translate/config")).json()).enabled);
        } catch (_) {
            translatorReady = false;
        }
        if (!translatorReady) return;

        $("dropdown-menu")?.prepend(languagePicker());
        $("login-form")?.appendChild(languagePicker());
        $("create-form")?.appendChild(languagePicker());
        schedule();
    }

    /* ---- Image viewer and downloads ---------------------------------- */

    const EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

    async function downloadImage(src, name) {
        try {
            const response = await fetch(src.replace("?inline=1", ""));
            if (!response.ok) throw new Error(String(response.status));
            const blob = await response.blob();
            const link = el("a");
            link.href = URL.createObjectURL(blob);
            const extension = EXTENSIONS[blob.type] || "img";
            link.download = /\.(png|jpe?g|gif|webp)$/i.test(name) ? name : `${name}.${extension}`;
            document.body.appendChild(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(link.href), 10000);
        } catch (_) {
            say("Could not download this image.");
        }
    }

    function openViewer(image) {
        const name = image.alt && image.alt !== "GIF" ? image.alt : "sychat-image";
        const view = el("div", "sy-viewer");
        const picture = el("img", "sy-viewer-image");
        picture.src = image.src;
        picture.alt = name;

        const download = el("button", "sy-viewer-button", "⬇ Download");
        const close = el("button", "sy-viewer-button", "✕ Close");
        download.type = close.type = "button";
        download.addEventListener("click", () => downloadImage(image.src, name));
        close.addEventListener("click", () => view.remove());
        view.addEventListener("click", (event) => { if (event.target === view) view.remove(); });

        const bar = el("div", "sy-viewer-bar");
        bar.append(download, close);
        view.append(picture, bar);
        document.body.appendChild(view);
    }

    const VIEWABLE = "#chat-messages img, img.notif-image, #profile-avatar-preview img";

    document.addEventListener("click", (event) => {
        const image = event.target.closest?.(VIEWABLE);
        if (!image) return;
        event.preventDefault();
        event.stopPropagation();
        openViewer(image);
    }, true);

    document.addEventListener("keydown", (event) => {
        if (event.key === "Escape") document.querySelector(".sy-viewer")?.remove();
    });

    /* ---- Start -------------------------------------------------------- */

    function start() {
        addPasswordToggles();

        const item = el("button", "sy-menu-button", "🔔 Device alerts");
        item.type = "button";
        item.addEventListener("click", enableAlerts);
        /* added after chat_app.js has wired the menu entries */
        setTimeout(() => $("dropdown-menu")?.prepend(item), 0);

        collect(document.body);

        new MutationObserver((changes) => {
            for (const change of changes) {
                if (change.type === "childList") change.addedNodes.forEach(collect);
                else if (change.type === "characterData") addText(change.target);
                else collect(change.target);
            }
            schedule();
        }).observe(document.body, {
            childList: true, subtree: true, characterData: true,
            attributes: true, attributeFilter: ["placeholder", "title", "class"]
        });

        startTranslator();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", start, { once: true });
    } else {
        start();
    }
})();
