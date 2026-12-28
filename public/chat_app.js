/* SY Chat Web - client
 * Written for index.html + server.ts (REST + WebSocket ticket auth).
 * No inline styles/handlers: compatible with the server's strict CSP.
 */
(() => {
    "use strict";

    /* ------------------------------------------------------------------ */
    /* Constants / state                                                  */
    /* ------------------------------------------------------------------ */

    const LAST_ROOM_KEY = "sy_last_room";
    const USERNAME_RE = /^[A-Za-z0-9_]+(?: [A-Za-z0-9_]+)?$/;
    const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;

    const MAX_TEXT = 2000;
    const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
    const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
    const AVATAR_MAX_BYTES = 512 * 1024;
    const AVATAR_SIZE = 256;
    const FILE_MAX_BYTES = 25 * 1024 * 1024;
    const MAX_AUDIO_SECONDS = 60;
    const MAX_VIDEO_SECONDS = 30;
    const MAX_RECONNECT_ATTEMPTS = 6;

    const GIF_CATEGORIES = [
        "Trending", "Funny", "Reactions", "Love", "Sad", "Celebration", "Cool"
    ];

    /* Media stored in Backblaze B2 is served by our own server at /api/files/<id>?inline=1 */
    const FILE_URL_RE = /^\/api\/files\/\d+\?inline=1$/;
    const IMAGE_DATA_RE = /^data:image\/(?:png|jpe?g|gif|webp);base64,/i;
    const AUDIO_DATA_RE = /^data:audio\/(?:webm|ogg|mp4|mpeg|wav|aac|x-m4a)(?:;[^,;]*)*;base64,/i;
    const VIDEO_DATA_RE = /^data:video\/(?:webm|mp4|ogg|quicktime)(?:;[^,;]*)*;base64,/i;

    const state = {
        csrf: "",
        user: null,              // { username, isAdmin }
        room: "",
        canManage: false,        // room owner or global admin
        socket: null,
        closingSocket: false,
        reconnectTimer: null,
        reconnectAttempts: 0,
        needsResync: false,
        banTimer: null,
        seen: new Set(),
        notifications: [],
        report: null,            // { reportedUser, text }
        uploadKind: "image",
        gifCategory: GIF_CATEGORIES[0],
        gifQuery: "",
        gifRequestId: 0,
        gifSearchTimer: null,
        recorder: null,          // voice recorder
        recorderChunks: [],
        recorderTimer: null,
        recorderStartedAt: 0,
        cameraStream: null,
        cameraMode: "photo",
        cameraRecorder: null,
        cameraChunks: [],
        cameraTimer: null,
        cameraStartedAt: 0,
        cameraDiscard: false,
        cameraPurpose: "message", // "message" | "avatar"
        avatarVersion: Date.now(),
        adminTag: null,
        attach: { mode: "file", file: null, objectUrl: "", sending: false },
        meeting: {
            configured: true,         // false when the server has no LiveKit settings
            count: 0,                 // people in the meeting right now
            participants: [],
            joined: false,
            joining: false,
            room: null,               // LiveKit Room while connected
            micOn: false,
            camOn: false,
            sharing: false,
            libPromise: null,
            pollTimer: null,
            tiles: new Map()          // identity -> { tile, video, attached }
        },
        openReports: 0,
        eventTimer: null,
        siteReports: 0,           // open reports site-wide (global admins)
        dashTimer: null,
        birthDate: undefined      // undefined = not loaded, null = not set
    };

    /* ------------------------------------------------------------------ */
    /* Small helpers                                                      */
    /* ------------------------------------------------------------------ */

    const $ = (id) => document.getElementById(id);

    function show(node) { node?.classList.remove("hidden"); }
    function hide(node) { node?.classList.add("hidden"); }

    function setError(node, message) {
        if (!node) return;
        node.textContent = message || "";
        if (message) show(node); else hide(node);
    }

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
    }

    function buttonByText(root, text) {
        if (!root) return null;
        const needle = text.toLowerCase();
        return [...root.querySelectorAll("button")].find(
            (b) => b.textContent.trim().toLowerCase().includes(needle)
        ) || null;
    }

    function buttonsByText(root, text) {
        if (!root) return [];
        const needle = text.toLowerCase();
        return [...root.querySelectorAll("button")].filter(
            (b) => b.textContent.trim().toLowerCase().includes(needle)
        );
    }

    function on(node, eventName, handler) {
        node?.addEventListener(eventName, handler);
    }

    function toast(message) {
        const frame = el(
            "div",
            "p-[2px] rounded-xl bg-gradient-to-r from-blue-600 via-red-500 to-yellow-400 shadow-xl"
        );
        Object.assign(frame.style, {
            position: "fixed",
            left: "50%",
            bottom: "90px",
            transform: "translateX(-50%)",
            zIndex: "200",
            maxWidth: "90vw"
        });
        frame.appendChild(
            el("div", "bg-slate-900 text-white text-xs font-medium px-4 py-2.5 rounded-xl", message)
        );
        document.body.appendChild(frame);
        setTimeout(() => frame.remove(), 3500);
    }

    /* Date and time of a message, in the format of the device. */
    function formatMessageDate(value) {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return "";
        return date.toLocaleString([], { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
    }

    function formatDateTime(value) {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return "";
        return date.toLocaleString();
    }

    function blobToDataUrl(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ""));
            reader.onerror = () => reject(reader.error || new Error("Could not read file."));
            reader.readAsDataURL(blob);
        });
    }

    function pickMime(candidates) {
        if (typeof MediaRecorder === "undefined") return "";
        return candidates.find((m) => MediaRecorder.isTypeSupported(m)) || "";
    }

    function formatClock(seconds) {
        const m = String(Math.floor(seconds / 60)).padStart(2, "0");
        const s = String(seconds % 60).padStart(2, "0");
        return `${m}:${s}`;
    }

    function isGiphyUrl(value) {
        try {
            const url = new URL(String(value));
            return url.protocol === "https:" &&
                (url.hostname === "giphy.com" || url.hostname.endsWith(".giphy.com"));
        } catch (_) {
            return false;
        }
    }

    function rememberRoom(name) {
        try { localStorage.setItem(LAST_ROOM_KEY, name); } catch (_) {}
    }

    function forgetRoom() {
        try { localStorage.removeItem(LAST_ROOM_KEY); } catch (_) {}
    }

    function lastRoom() {
        try { return localStorage.getItem(LAST_ROOM_KEY) || ""; } catch (_) { return ""; }
    }

    /* ------------------------------------------------------------------ */
    /* API                                                                */
    /* ------------------------------------------------------------------ */

    async function loadCsrf() {
        const response = await fetch("/api/csrf", { credentials: "same-origin" });
        if (!response.ok) throw new Error("Could not initialize the security token.");
        const data = await response.json();
        state.csrf = String(data.csrfToken || data.token || "");
    }

    async function api(path, options = {}, retried = false) {
        const method = String(options.method || "GET").toUpperCase();
        const headers = new Headers(options.headers || {});

        if (options.body !== undefined && !headers.has("Content-Type")) {
            headers.set("Content-Type", "application/json");
        }
        if (method !== "GET") headers.set("X-CSRF-Token", state.csrf);

        const response = await fetch(path, {
            ...options,
            method,
            headers,
            credentials: "same-origin"
        });

        let data = null;
        if (response.status !== 204) {
            data = await response.json().catch(() => null);
        }

        if (!response.ok) {
            if (response.status === 403 && data?.error === "Invalid CSRF token." && !retried) {
                await loadCsrf();
                return api(path, options, true);
            }

            const error = new Error(
                response.status === 429
                    ? "Too many requests. Please wait a moment and try again."
                    : data?.error || `Request failed (${response.status}).`
            );
            error.status = response.status;
            error.data = data;
            throw error;
        }

        return data;
    }

    function post(path, body) {
        return api(path, { method: "POST", body: JSON.stringify(body ?? {}) });
    }

    /* ------------------------------------------------------------------ */
    /* Avatars                                                            */
    /* ------------------------------------------------------------------ */

    function avatarUrl(username, version) {
        const base = `/api/avatars/${encodeURIComponent(username)}`;
        return version ? `${base}?v=${version}` : base;
    }

    const AVATAR_COLORS = [
        "bg-amber-600", "bg-blue-600", "bg-emerald-600", "bg-cyan-600",
        "bg-pink-600", "bg-purple-600", "bg-orange-600", "bg-yellow-600",
        "bg-brown-600", "bg-beige-600", "bg-emerald-700"
    ];

    function avatarColorClass(username) {
        let hash = 0;
        for (const ch of String(username)) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
        return AVATAR_COLORS[hash % AVATAR_COLORS.length];
    }

    function makeAvatar(username, size, version, isAdmin) {
        const ring = el(
            "span",
            "bg-gradient-to-r from-blue-600 via-red-500 to-yellow-400 rounded-full shrink-0"
        );
        Object.assign(ring.style, { display: "inline-flex", padding: "2px" });

        const circle = el(
            "span",
            `${avatarColorClass(username)} rounded-full overflow-hidden relative text-white font-bold`
        );
        Object.assign(circle.style, {
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            width: size + "px",
            height: size + "px",
            fontSize: Math.max(9, Math.round(size * 0.5)) + "px",
            lineHeight: "1"
        });
        circle.textContent = (username || "?")[0].toUpperCase();

        const img = el("img");
        img.alt = "";
        Object.assign(img.style, {
            position: "absolute",
            inset: "0",
            width: "100%",
            height: "100%",
            objectFit: "cover"
        });
        on(img, "load", () => { circle.textContent = ""; circle.appendChild(img); });
        on(img, "error", () => img.remove());
        img.src = avatarUrl(username, version);

        if (isAdmin) {
            ring.classList.add("admin-avatar");
            ring.dataset.admin = "1";
        }

        ring.appendChild(circle);
        return ring;
    }

    function renderProfileAvatar() {
        const preview = $("profile-avatar-preview");
        if (!preview || !state.user) return;

        const username = state.user.username;
        const initial = $("profile-avatar-initial") || el("span");
        initial.id = "profile-avatar-initial";
        initial.textContent = username[0].toUpperCase();
        show(initial);

        preview.className =
            "profile-avatar-preview bg-gradient-to-r from-blue-600 via-red-500 to-yellow-400 rounded-full p-[3px] gradient-glow";
        preview.style.display = "inline-flex";

        const circle = el(
            "div",
            `${avatarColorClass(username)} rounded-full overflow-hidden relative flex items-center justify-center text-white font-bold`
        );
        Object.assign(circle.style, { width: "96px", height: "96px", fontSize: "40px" });
        circle.appendChild(initial);
        preview.replaceChildren(circle);

        const img = el("img");
        img.alt = "";
        Object.assign(img.style, {
            position: "absolute",
            inset: "0",
            width: "100%",
            height: "100%",
            objectFit: "cover"
        });
        on(img, "load", () => hide(initial));
        on(img, "error", () => img.remove());
        img.src = avatarUrl(username, state.avatarVersion);
        circle.appendChild(img);
    }

    async function loadImageSource(blob) {
        if (typeof createImageBitmap === "function") {
            return createImageBitmap(blob);
        }

        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(blob);
            const img = new Image();
            img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
            img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Could not read the image.")); };
            img.src = url;
        });
    }

    function canvasToBlob(canvas, type, quality) {
        return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
    }

    /* Center-crops any image source to a square and encodes it. */
    async function squareAvatarBlob(source) {
        const width = source.videoWidth || source.width;
        const height = source.videoHeight || source.height;
        const side = Math.min(width, height);

        const canvas = document.createElement("canvas");
        canvas.width = AVATAR_SIZE;
        canvas.height = AVATAR_SIZE;

        const context = canvas.getContext("2d");
        /* JPG has no transparency: use a white background. */
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, AVATAR_SIZE, AVATAR_SIZE);
        context.drawImage(
            source,
            (width - side) / 2, (height - side) / 2, side, side,
            0, 0, AVATAR_SIZE, AVATAR_SIZE
        );

        return canvasToBlob(canvas, "image/jpeg", 0.88);
    }

    async function uploadAvatarBlob(blob) {
        if (!blob || !blob.size) throw new Error("Could not prepare the image.");
        if (blob.size > AVATAR_MAX_BYTES) throw new Error("Image is too large (max 512 KB).");

        await api("/api/profile/avatar", {
            method: "PUT",
            headers: { "Content-Type": blob.type },
            body: blob
        });

        state.avatarVersion = Date.now();
        renderUserHeader();
        renderProfileAvatar();
        toast("Avatar updated.");
    }

    async function handleAvatarFile(event) {
        const input = event.target;
        const file = input.files?.[0];
        input.value = "";

        if (!file) return;

        try {
            if (!/^image\/(png|jpe?g|gif|webp)$/i.test(file.type)) {
                throw new Error("Use a PNG, JPEG, WebP or GIF image.");
            }

            if (file.type === "image/gif") {
                /* Keep the animation: a GIF is sent as it is. */
                if (file.size > AVATAR_MAX_BYTES) {
                    throw new Error("GIF is too large (max 512 KB).");
                }
                await uploadAvatarBlob(file);
                return;
            }

            const source = await loadImageSource(file);
            await uploadAvatarBlob(await squareAvatarBlob(source));
        } catch (error) {
            toast(error.message || "Could not update the avatar.");
        }
    }

    async function removeAvatar() {
        try {
            await api("/api/profile/avatar", { method: "DELETE" });
            state.avatarVersion = Date.now();
            renderUserHeader();
            renderProfileAvatar();
            toast("Avatar removed.");
        } catch (error) {
            toast(error.message || "Could not remove the avatar.");
        }
    }

    /* ------------------------------------------------------------------ */
    /* Session / authentication                                           */
    /* ------------------------------------------------------------------ */

    function showAuth(message) {
        show($("auth-modal"));
        hide($("room-modal"));
        showLoginForm();
        if (message) setError($("login-user-error"), message);
    }

    function showLoginForm() {
        show($("login-form"));
        hide($("create-form"));
    }

    function showCreateForm() {
        hide($("login-form"));
        show($("create-form"));
    }

    /* ------------------------------------------------------------------ */
    /* Count badges (notifications + reports) and event highlight         */
    /* ------------------------------------------------------------------ */

    const menuRefs = { notifications: null, events: null, dashboard: null };

    function badgeText(count) {
        return count > 99 ? "99+" : String(count);
    }

    function setCountBadge(host, count, extraClass) {
        if (!host) return;

        host.querySelector(":scope > [data-count-badge]")?.remove();

        if (count > 0) {
            const badge = el("span", "count-badge" + (extraClass ? " " + extraClass : ""), badgeText(count));
            badge.dataset.countBadge = "1";
            badge.setAttribute("aria-label", `${count} pending`);
            host.appendChild(badge);
        }
    }

    function updateBadges() {
        const notificationCount = state.notifications.length;
        const reportCount = state.canManage && state.room ? state.openReports : 0;

        setCountBadge($("current-user-display"), notificationCount + reportCount);
        setCountBadge(menuRefs.notifications, notificationCount, "count-badge-menu");
        setCountBadge($("admin-menu-option"), reportCount, "count-badge-menu");

        /* Site-wide Dashboard entry (global admins only) */
        const dashboardItem = menuRefs.dashboard;

        if (dashboardItem) {
            const isSiteAdmin = Boolean(state.user?.isAdmin);

            if (isSiteAdmin) {
                show(dashboardItem);
                dashboardItem.classList.add("flex");
            } else {
                hide(dashboardItem);
                dashboardItem.classList.remove("flex");
            }

            setCountBadge(dashboardItem, isSiteAdmin ? state.siteReports : 0, "count-badge-menu");
        }
    }

    async function refreshSiteStats() {
        if (!state.user?.isAdmin) return;

        try {
            const stats = await api("/api/admin/stats");
            state.siteReports = Number(stats?.open_reports) || 0;
            updateBadges();
        } catch (_) {
            /* not critical */
        }
    }

    async function refreshReportCount() {
        if (!state.canManage || !state.room) {
            state.openReports = 0;
            updateBadges();
            return;
        }

        const room = state.room;

        try {
            const data = await api(`/api/rooms/${encodeURIComponent(room)}/manage/summary`);

            if (room === state.room) {
                state.openReports = Number(data?.openReports) || 0;
                updateBadges();
            }
        } catch (_) {
            /* not critical */
        }
    }

    function eventSeenKey() {
        return `sy_event_seen_${state.user?.username || ""}`;
    }

    function updateEventHighlight() {
        let seenToday = false;

        try {
            seenToday = localStorage.getItem(eventSeenKey()) === todayInputValue();
        } catch (_) {}

        const active =
            Boolean(state.user) &&
            !seenToday &&
            computeEventSummary(state.birthDate || null, state.user.username, new Date()).greetings.length > 0;

        $("current-user-display")?.classList.toggle("has-event", active);
        menuRefs.events?.classList.toggle("event-highlight", active);
    }

    function markEventSeen() {
        try {
            localStorage.setItem(eventSeenKey(), todayInputValue());
        } catch (_) {}

        updateEventHighlight();
    }

    async function loadBirthDate() {
        try {
            const data = await api("/api/profile/birthdate");
            state.birthDate = data?.birthDate || null;
        } catch (_) {
            /* keep undefined: holidays still work */
        }

        updateEventHighlight();
    }

    function makeAdminBadge() {
        return el("span", "admin-badge", "Admin");
    }

    function updateAdminMenu() {
        const adminItem = $("admin-menu-option");

        if (adminItem) {
            if (state.canManage && state.room) {
                show(adminItem);
                adminItem.classList.add("flex");
            } else {
                hide(adminItem);
                adminItem.classList.remove("flex");
            }
        }

        /* Room owner: Admin badge next to the username in the header */
        const display = $("current-user-display");
        if (display) {
            display.querySelector("[data-owner-badge]")?.remove();

            if (state.canManage && state.room) {
                const badge = makeAdminBadge();
                badge.dataset.ownerBadge = "1";
                display.appendChild(badge);
            }
        }

        updateBadges();
    }

    function renderUserHeader() {
        const username = state.user?.username || "";
        const display = $("current-user-display");
        if (display) {
            display.replaceChildren(
                ...(username
                    ? [makeAvatar(username, 18, state.avatarVersion), document.createTextNode(username)]
                    : [])
            );
        }

        renderProfileAvatar();

        updateAdminMenu();
    }

    async function onAuthenticated(me) {
        state.user = { username: me.username, isAdmin: Boolean(me.isAdmin) };
        state.avatarVersion = Date.now();

        hide($("auth-modal"));
        document.body.classList.add("logged-in");
        renderUserHeader();
        window.syExtras?.onLogin();

        clearInterval(state.banTimer);
        state.banTimer = setInterval(checkSession, 30000);

        loadNotifications();
        updateEventHighlight();
        loadBirthDate();

        clearInterval(state.eventTimer);
        state.eventTimer = setInterval(updateEventHighlight, 60000);

        clearInterval(state.dashTimer);
        state.dashTimer = null;

        if (state.user.isAdmin) {
            refreshSiteStats();
            state.dashTimer = setInterval(refreshSiteStats, 60000);
        }

        const saved = lastRoom();
        if (saved && ROOM_RE.test(saved)) {
            try {
                const joined = await post("/api/rooms/join", { name: saved });
                await enterRoom(saved, Boolean(joined?.canManage));
                return;
            } catch (_) {
                forgetRoom();
            }
        }

        showRoomModal();
    }

    async function submitAuth(mode) {
        const isLogin = mode === "login";
        const userInput = $(isLogin ? "login-username" : "create-username");
        const passInput = $(isLogin ? "login-password" : "create-password");
        const userError = $(isLogin ? "login-user-error" : "create-user-error");
        const passError = $(isLogin ? "login-pass-error" : "create-pass-error");
        const button = $(isLogin ? "login-btn" : "create-btn");

        setError(userError, "");
        setError(passError, "");

        const username = (userInput?.value || "").trim();
        const password = String(passInput?.value || "");

        if (username.length < 4 || username.length > 20 || !USERNAME_RE.test(username)) {
            setError(userError, "4-20 characters: letters, numbers, underscore (one space allowed).");
            return;
        }

        if (password.length < 8 || password.length > 128) {
            setError(passError, "Password must be 8 to 128 characters.");
            return;
        }

        if (button) button.disabled = true;

        try {
            const data = await post(
                isLogin ? "/api/auth/login" : "/api/auth/register",
                { username, password }
            );

            if (data?.csrfToken) state.csrf = String(data.csrfToken);
            if (passInput) passInput.value = "";

            await onAuthenticated(data);
        } catch (error) {
            setError(passError, error.message || "Request failed.");
        } finally {
            if (button) button.disabled = false;
        }
    }

    function cleanupSession() {
        clearInterval(state.banTimer);
        state.banTimer = null;
        clearInterval(state.eventTimer);
        state.eventTimer = null;
        clearInterval(state.dashTimer);
        state.dashTimer = null;
        state.siteReports = 0;
        state.openReports = 0;

        endMeetingLocal();
        stopMeetingPolling();
        closeSocket();
        stopVoiceRecording(true);
        closeCamera();
        closeAttach();

        state.user = null;
        state.birthDate = undefined;
        state.room = "";
        state.canManage = false;
        state.seen.clear();
        state.notifications = [];

        $("chat-messages")?.replaceChildren();
        const roomDisplay = $("current-room-display");
        if (roomDisplay) roomDisplay.textContent = "";
        const userDisplay = $("current-user-display");
        if (userDisplay) userDisplay.replaceChildren();

        document.body.classList.remove("logged-in");

        [
            "room-modal", "report-modal", "notifications-modal", "profile-modal",
            "gif-library-modal", "admin-modal", "camera-modal", "events-modal", "attach-modal"
        ].forEach((id) => hide($(id)));

        hide($("dropdown-menu"));
        $("upload-menu")?.classList.remove("visible");
    }

    async function logout(message) {
        if (!message) await window.syExtras?.onLogout();

        try {
            await post("/api/auth/logout", {});
        } catch (_) {
            /* session may already be gone */
        }

        cleanupSession();
        forgetRoom();

        try { await loadCsrf(); } catch (_) {}

        showAuth(message);
    }

    async function checkSession() {
        try {
            const me = await api("/api/me");
            if (me?.banned) {
                await logout(me.banMessage || "Your account is banned.");
            }
        } catch (error) {
            if (error.status === 401) {
                await logout("Your session has expired. Please log in again.");
            }
        }
    }

    /* ------------------------------------------------------------------ */
    /* Rooms                                                              */
    /* ------------------------------------------------------------------ */

    function showRoomModal() {
        setError($("room-error"), "");
        show($("room-modal"));
        $("room-name-input")?.focus();
    }

    async function joinRoom() {
        const input = $("room-name-input");
        const name = String(input?.value || "").trim().toLowerCase();

        setError($("room-error"), "");

        if (!name) {
            setError($("room-error"), "Please enter a room name.");
            return;
        }

        if (!ROOM_RE.test(name)) {
            setError($("room-error"), "Use letters, numbers, - and _ only (max 64).");
            return;
        }

        try {
            const joined = await post("/api/rooms/join", { name });
            if (input) input.value = "";
            await enterRoom(name, Boolean(joined?.canManage));
        } catch (error) {
            setError($("room-error"), error.message || "Could not join the room.");
        }
    }

    async function enterRoom(name, canManage = false) {
        state.room = name;
        state.meeting.count = 0;
        state.meeting.participants = [];
        updateMeetingButton();
        startMeetingPolling();
        state.canManage = canManage;
        state.openReports = 0;
        updateAdminMenu();
        refreshReportCount();
        state.seen.clear();
        state.needsResync = false;

        $("chat-messages")?.replaceChildren();
        const roomDisplay = $("current-room-display");
        if (roomDisplay) roomDisplay.textContent = "#" + name;

        hide($("room-modal"));
        rememberRoom(name);

        await loadHistory();
        await connectSocket();
    }

    function leaveRoom(showSelection = true) {
        const wasInRoom = Boolean(state.room);

        leaveMeeting();
        stopMeetingPolling();
        state.meeting.count = 0;
        state.meeting.participants = [];
        updateMeetingButton();

        state.room = "";
        state.canManage = false;
        state.openReports = 0;
        updateAdminMenu();
        state.seen.clear();
        closeSocket();
        stopVoiceRecording(true);

        $("chat-messages")?.replaceChildren();
        const roomDisplay = $("current-room-display");
        if (roomDisplay) roomDisplay.textContent = "";

        hide($("admin-modal"));
        hide($("gif-library-modal"));
        $("upload-menu")?.classList.remove("visible");

        if (wasInRoom) forgetRoom();
        if (showSelection && state.user) showRoomModal();
    }

    async function loadHistory() {
        if (!state.room) return;

        try {
            const data = await api(`/api/rooms/${encodeURIComponent(state.room)}/messages`);
            const messages = Array.isArray(data?.messages) ? data.messages : [];
            messages.forEach(appendMessage);
        } catch (error) {
            toast(error.message || "Could not load messages.");
        }
    }

    /* ------------------------------------------------------------------ */
    /* WebSocket                                                          */
    /* ------------------------------------------------------------------ */

    function setConnectionLabel(text) {
        const title = $("header-title-text") || $("header-title");
        if (title) title.textContent = text ? `SY Chat - ${text}` : "SY Chat";
    }

    function closeSocket() {
        clearTimeout(state.reconnectTimer);
        state.reconnectTimer = null;

        const socket = state.socket;
        state.socket = null;

        if (socket) {
            state.closingSocket = true;
            try { socket.close(); } catch (_) {}
            state.closingSocket = false;
        }

        setConnectionLabel("");
    }

    async function connectSocket() {
        const room = state.room;
        if (!room) return;

        clearTimeout(state.reconnectTimer);
        setConnectionLabel("connecting...");

        let ticket = "";

        try {
            const data = await post("/api/ws-ticket", {});
            ticket = String(data?.ticket || "");
        } catch (error) {
            if (error.status === 403 || error.status === 401) {
                await logout(error.message);
                return;
            }
            scheduleReconnect();
            return;
        }

        if (!ticket || room !== state.room) return;

        const protocol = location.protocol === "https:" ? "wss:" : "ws:";
        const socket = new WebSocket(
            `${protocol}//${location.host}/ws?ticket=${encodeURIComponent(ticket)}`
        );

        state.socket = socket;

        socket.addEventListener("open", () => {
            socket.send(JSON.stringify({ type: "join", room }));
            sendVisibility();
        });

        socket.addEventListener("message", (event) => handleSocketMessage(event.data));

        socket.addEventListener("close", () => {
            if (state.socket === socket) {
                state.socket = null;
            }
            if (state.closingSocket || room !== state.room) return;
            setConnectionLabel("reconnecting...");
            scheduleReconnect();
        });

        socket.addEventListener("error", () => { /* close handler does the work */ });
    }

    /* The server skips device notifications for the room you are looking at. */
    function sendVisibility() {
        const socket = state.socket;
        if (socket?.readyState !== WebSocket.OPEN) return;
        socket.send(JSON.stringify({ type: "visibility", visible: document.visibilityState === "visible" }));
    }

    document.addEventListener("visibilitychange", sendVisibility);

    function scheduleReconnect() {
        if (!state.room || !state.user) return;

        if (state.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
            setConnectionLabel("offline");
            toast("Connection lost. Re-enter the room to reconnect.");
            return;
        }

        state.reconnectAttempts += 1;
        state.needsResync = true;

        const delay = Math.min(1000 * 2 ** state.reconnectAttempts, 15000);
        clearTimeout(state.reconnectTimer);
        state.reconnectTimer = setTimeout(connectSocket, delay);
    }

    function handleSocketMessage(raw) {
        let payload;

        try {
            payload = JSON.parse(raw);
        } catch (_) {
            return;
        }

        switch (payload?.type) {
            case "joined":
                state.reconnectAttempts = 0;
                setConnectionLabel("");
                if (state.needsResync) {
                    state.needsResync = false;
                    loadHistory();
                }
                break;

            case "message":
                if (payload.message) appendMessage(payload.message);
                break;

            case "meeting_changed":
                handleMeetingChanged(payload);
                break;

            case "notification":
                toast(String(payload.text || "New notification"));
                loadNotifications();
                break;

            case "banned":
                logout(`You have been banned until ${formatDateTime(payload.until)}.`);
                break;

            case "room_deleted":
                toast(String(payload.text || "This room was deleted."));
                leaveRoom(true);
                break;

            case "kicked":
                toast(String(payload.text || "You were banned from this room."));
                leaveRoom(true);
                break;

            case "new_report":
                if (state.canManage && payload.room === state.room) {
                    toast("A new report was submitted in this room.");
                    refreshReportCount();
                    if (!$("admin-modal")?.classList.contains("hidden")) refreshAdmin();
                }
                break;

            case "error":
                toast(String(payload.error || "Chat error."));
                break;

            default:
                break;
        }
    }

    function sendMessage(text, metadata) {
        const socket = state.socket;

        if (!socket || socket.readyState !== WebSocket.OPEN || !state.room) {
            toast("Not connected to the chat yet.");
            return false;
        }

        const payload = { type: "message", room: state.room, text: text || "" };
        if (metadata) payload.metadata = metadata;

        socket.send(JSON.stringify(payload));
        return true;
    }

    /* ------------------------------------------------------------------ */
    /* Message rendering                                                  */
    /* ------------------------------------------------------------------ */

    /* ------------------------------------------------------------------ */
    /* Files, links and downloads                                         */
    /* ------------------------------------------------------------------ */

    function formatBytes(bytes) {
        const n = Number(bytes) || 0;
        if (n < 1024) return `${n} B`;
        if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
        return `${(n / 1024 / 1024).toFixed(1)} MB`;
    }

    function fileKind(mime, name) {
        const ext = (String(name).split(".").pop() || "").toLowerCase();
        const type = String(mime || "");

        if (type.startsWith("image/")) return { icon: "🖼️", label: "Image" };
        if (type.startsWith("video/")) return { icon: "🎞️", label: "Video" };
        if (type.startsWith("audio/")) return { icon: "🎵", label: "Audio" };
        if (type === "application/pdf" || ext === "pdf") return { icon: "📕", label: "PDF document" };
        if (["doc", "docx", "odt", "rtf"].includes(ext)) return { icon: "📝", label: "Document" };
        if (["xls", "xlsx", "ods", "csv"].includes(ext)) return { icon: "📊", label: "Spreadsheet" };
        if (["ppt", "pptx", "odp"].includes(ext)) return { icon: "📽️", label: "Presentation" };
        if (["zip", "rar", "7z", "tar", "gz"].includes(ext)) return { icon: "🗜️", label: "Archive" };
        if (["txt", "md", "log", "json", "xml", "yml", "yaml", "ini"].includes(ext) || type === "text/plain") {
            return { icon: "📄", label: "Text file" };
        }
        if (["js", "ts", "py", "css", "html", "sql", "sh"].includes(ext)) return { icon: "💻", label: "Code file" };
        return { icon: "📎", label: ext ? `${ext.toUpperCase()} file` : "File" };
    }

    function safeHttpUrl(value) {
        try {
            const url = new URL(String(value));

            if (url.protocol !== "https:" && url.protocol !== "http:") return null;
            if (!url.hostname.includes(".") && url.hostname !== "localhost") return null;

            return url.href.length <= 2048 ? url.href : null;
        } catch (_) {
            return null;
        }
    }

    /* "example.com" -> "https://example.com/"; anything that is not http(s) -> null */
    function normalizeUrl(input) {
        let value = String(input || "").trim();
        if (!value) return null;

        const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(value);
        const hostWithPort = /^[^/?#:]+:\d+(?:[/?#]|$)/.test(value);

        if (!hasScheme || hostWithPort) value = "https://" + value;

        return safeHttpUrl(value);
    }

    function dataUrlToBlob(dataUrl) {
        const comma = dataUrl.indexOf(",");
        const meta = dataUrl.slice(5, comma);
        const mime = meta.split(";")[0] || "application/octet-stream";
        const binary = atob(dataUrl.slice(comma + 1));
        const bytes = new Uint8Array(binary.length);

        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);

        return new Blob([bytes], { type: mime });
    }

    function downloadBlob(blob, filename) {
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");

        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();

        setTimeout(() => URL.revokeObjectURL(url), 10000);
    }

    function downloadDataUrl(dataUrl, filename) {
        try {
            downloadBlob(dataUrlToBlob(dataUrl), filename);
        } catch (_) {
            toast("Could not download this file.");
        }
    }

    const MEDIA_EXTENSIONS = {
        png: "png", jpeg: "jpg", gif: "gif", webp: "webp",
        mp4: "mp4", webm: "webm", ogg: "ogg", quicktime: "mov",
        mpeg: "mp3", wav: "wav", aac: "aac", "x-m4a": "m4a"
    };

    /* Inline (base64) media can be saved from the message footer. */
    function downloadableMedia(metadata, messageId) {
        const type = metadata?.type;
        const url = String(metadata?.url || "");

        if (["image", "video", "audio", "gif"].includes(type) && FILE_URL_RE.test(url)) {
            /* Stored in Backblaze: the server sends it as a download (no ?inline). */
            const ext = MEDIA_EXTENSIONS[String(metadata.mime || "").split("/")[1] || ""] || "bin";
            const given = String(metadata.name || "").trim();

            return {
                href: url.replace("?inline=1", ""),
                name: given || `${type}-${messageId ?? Date.now()}.${ext}`
            };
        }

        /* GIF messages sent before the copy to Backblaze */
        if (type === "gif" && isGiphyUrl(url)) {
            return { remote: url, name: `gif-${messageId ?? Date.now()}.gif` };
        }

        const valid =
            (type === "image" && IMAGE_DATA_RE.test(url)) ||
            (type === "video" && VIDEO_DATA_RE.test(url)) ||
            (type === "audio" && AUDIO_DATA_RE.test(url));

        if (!valid) return null;

        const subtype = (/^data:[a-z]+\/([a-z0-9.+-]+)/i.exec(url) || [])[1] || "";
        const ext = MEDIA_EXTENSIONS[subtype.toLowerCase()] || "bin";
        const given = String(metadata.name || "").trim();

        return {
            url,
            name: given || `${type}-${messageId ?? Date.now()}.${ext}`
        };
    }

    function buildFileCard(metadata) {
        const id = Number(metadata.fileId);
        if (!Number.isInteger(id) || id <= 0) return null;

        const name = String(metadata.name || "file").slice(0, 200);
        const mime = String(metadata.mime || "application/octet-stream");
        const base = `/api/files/${id}`;
        const kind = fileKind(mime, name);

        const card = el("div", "file-card");
        card.dataset.kind = "file";

        if (/^image\/(png|jpeg|gif|webp)$/.test(mime)) {
            const img = el("img", "file-preview-media");
            img.src = `${base}?inline=1`;
            img.alt = name;
            img.loading = "lazy";
            card.appendChild(img);
        } else if (/^video\/(mp4|webm|ogg|quicktime)$/.test(mime)) {
            const video = el("video", "file-preview-media");
            video.controls = true;
            video.preload = "metadata";
            video.playsInline = true;
            video.src = `${base}?inline=1`;
            card.appendChild(video);
        } else if (/^audio\//.test(mime)) {
            const audio = el("audio", "file-preview-audio");
            audio.controls = true;
            audio.preload = "none";
            audio.src = `${base}?inline=1`;
            card.appendChild(audio);
        } else if (typeof metadata.preview === "string" && metadata.preview) {
            card.appendChild(el("pre", "file-preview-text", metadata.preview));
        }

        const info = el("div", "file-info");
        info.appendChild(el("span", "file-icon", kind.icon));

        const text = el("div", "file-text");
        const title = el("div", "file-name", name);
        title.title = name;
        text.append(title, el("div", "dash-meta", `${kind.label} · ${formatBytes(metadata.size)}`));
        info.appendChild(text);
        card.appendChild(info);

        const actions = el("div", "file-actions");

        const download = el("a", "file-action", "⬇ Download");
        download.href = base;
        download.download = name;
        actions.appendChild(download);

        if (mime === "application/pdf") {
            const open = el("a", "file-action", "👁 Preview");
            open.href = `${base}?inline=1`;
            open.target = "_blank";
            open.rel = "noopener";
            actions.appendChild(open);
        }

        card.appendChild(actions);
        return card;
    }

    function buildLinkButton(metadata) {
        const href = safeHttpUrl(String(metadata.url || ""));
        if (!href) return null;

        const host = new URL(href).hostname.replace(/^www\./, "");
        const label = String(metadata.label || "").trim() || host;

        const link = el("a", "link-button");
        link.href = href;
        link.target = "_blank";
        link.rel = "noopener noreferrer nofollow";
        link.dataset.kind = "link";

        const icon = el("span", "link-button-icon", "🔗");
        const text = el("span", "link-button-text");
        text.append(el("span", "link-button-label", label), el("span", "link-button-host", host));

        link.append(icon, text);
        return link;
    }

    function buildMedia(metadata) {
        const type = metadata?.type;
        const url = String(metadata?.url || "");

        if (type === "file") return buildFileCard(metadata);
        if (type === "link") return buildLinkButton(metadata);

        if ((type === "gif" && (isGiphyUrl(url) || FILE_URL_RE.test(url))) || (type === "image" && (FILE_URL_RE.test(url) || IMAGE_DATA_RE.test(url)))) {
            const img = el("img", "rounded-lg object-contain");
            img.src = url;
            img.alt = type === "gif" ? "GIF" : String(metadata.name || "image");
            img.loading = "lazy";
            img.style.maxHeight = "320px";
            return img;
        }

        if (type === "video" && (FILE_URL_RE.test(url) || VIDEO_DATA_RE.test(url))) {
            const video = el("video", "rounded-lg");
            video.controls = true;
            video.preload = "metadata";
            video.playsInline = true;
            video.src = url;
            video.style.maxHeight = "320px";
            return video;
        }

        if (type === "audio" && (FILE_URL_RE.test(url) || AUDIO_DATA_RE.test(url))) {
            /* Same gradient "recorded message" player as the rest of the design. */
            const wrapper = el("div", "recorded-message");
            const inner = el("div", "recorded-message-inner");
            const audio = el("audio");
            audio.controls = true;
            audio.src = url;
            inner.appendChild(audio);
            wrapper.appendChild(inner);
            wrapper.dataset.kind = "audio";
            return wrapper;
        }

        return null;
    }

    function appendMessage(message) {
        const container = $("chat-messages");
        if (!container || !message) return;

        const id = message.id;
        if (id !== undefined && id !== null) {
            if (state.seen.has(String(id))) return;
            state.seen.add(String(id));
        }

        const username = String(message.username || "");
        const text = String(message.text || "");
        const metadata = message.metadata && typeof message.metadata === "object" ? message.metadata : {};
        const own = username === state.user?.username;

        const nearBottom =
            container.scrollHeight - container.scrollTop - container.clientHeight < 120;

        const row = el("div", own ? "flex justify-end mb-3" : "flex justify-start mb-3");
        const column = el("div", "max-w-md");
        column.style.minWidth = "0";

        const isAdminMessage = Boolean(message.is_admin);

        if (!own || isAdminMessage) {
            const sender = el(
                "div",
                own ? "flex items-center justify-end gap-2 mb-1" : "flex items-center gap-2 mb-1"
            );

            if (!own) {
                sender.append(
                    makeAvatar(username, 22, undefined, isAdminMessage),
                    Object.assign(el("span", "text-xs font-semibold text-indigo-300 notranslate", username), { translate: false })
                );
            }

            if (isAdminMessage) sender.appendChild(makeAdminBadge());
            column.appendChild(sender);
        }

        const media = buildMedia(metadata);
        const isAudio = media?.dataset?.kind === "audio";

        if (isAudio) {
            column.appendChild(media);
            if (text) {
                const caption = el("div", "msg-text text-sm text-slate-200 whitespace-pre-wrap mt-1", text);
                caption.style.overflowWrap = "anywhere";
                column.appendChild(caption);
            }
        } else {
            /* Gradient frame (blue -> red -> yellow) around an indigo bubble. */
            const frame = el(
                "div",
                "p-[2px] rounded-2xl bg-gradient-to-r from-blue-600 via-red-500 to-yellow-400 shadow-lg"
            );
            const bubble = el(
                "div",
                `${own ? "bg-indigo-600 text-white" : "bg-indigo-950 text-slate-100"} rounded-xl px-4 py-3`
            );

            if (media) {
                bubble.appendChild(media);
            }

            if (text) {
                const body = el("div", `msg-text text-sm whitespace-pre-wrap${media ? " mt-2" : ""}`, text);
                body.style.overflowWrap = "anywhere";
                bubble.appendChild(body);
            } else if (!media && metadata?.type) {
                bubble.appendChild(el("div", "text-xs text-slate-300", "[unsupported attachment]"));
            }

            frame.appendChild(bubble);
            column.appendChild(frame);
        }

        const footer = el("div", `flex items-center gap-2 mt-1${own ? " justify-end" : ""}`);
        footer.appendChild(el("span", "text-[10px] text-slate-500", formatMessageDate(message.created_at)));

        const downloadInfo = downloadableMedia(metadata, message.id);

        if (downloadInfo) {
            const download = el("button", "msg-action", "⬇ Download");
            download.type = "button";
            download.title = "Download";
            on(download, "click", () => {
                if (downloadInfo.remote) {
                    fetch(downloadInfo.remote)
                        .then((response) => response.blob())
                        .then((blob) => downloadBlob(blob, downloadInfo.name))
                        .catch(() => toast("Could not download this file."));
                } else if (downloadInfo.href) {
                    const link = document.createElement("a");
                    link.href = downloadInfo.href;
                    link.download = downloadInfo.name;
                    document.body.appendChild(link);
                    link.click();
                    link.remove();
                } else {
                    downloadDataUrl(downloadInfo.url, downloadInfo.name);
                }
            });
            footer.appendChild(download);
        }

        if (!own && username) {
            const report = el("button", "text-[10px] text-slate-400 hover:text-red-400 transition", "Report");
            report.type = "button";
            report.title = "Report this message";
            Object.assign(report.style, { background: "none", padding: "0" });
            on(report, "click", () => openReport(username, text || "[media message]"));
            footer.appendChild(report);
        }

        column.appendChild(footer);
        row.appendChild(column);
        container.appendChild(row);

        if (own || nearBottom) container.scrollTop = container.scrollHeight;
    }

    /* ------------------------------------------------------------------ */
    /* Composer                                                           */
    /* ------------------------------------------------------------------ */

    function sendTypedMessage() {
        const input = $("message-input");
        const text = String(input?.value || "").trim();

        if (!text) return;

        if (text.length > MAX_TEXT) {
            toast(`Messages are limited to ${MAX_TEXT} characters.`);
            return;
        }

        if (sendMessage(text) && input) {
            input.value = "";
            input.style.height = "auto";
        }
    }

    function autoGrowInput() {
        const input = $("message-input");
        if (!input) return;
        input.style.height = "auto";
        input.style.height = Math.min(input.scrollHeight, 128) + "px";
    }

    /* ------------------------------------------------------------------ */
    /* Uploads (image / video from files)                                 */
    /* ------------------------------------------------------------------ */

    function toggleUploadMenu() {
        const menu = $("upload-menu");
        const button = $("upload-btn");
        if (!menu) return;
        const open = menu.classList.toggle("visible");
        button?.setAttribute("aria-expanded", String(open));
    }

    function closeUploadMenu() {
        $("upload-menu")?.classList.remove("visible");
        $("upload-btn")?.setAttribute("aria-expanded", "false");
    }

    function pickFile(kind) {
        const input = $("upload-input");
        if (!input) return;
        state.uploadKind = kind;
        input.accept = kind === "video" ? "video/*" : "image/*";
        closeUploadMenu();
        input.click();
    }

    /* Images, videos and voice messages are uploaded to the server, which keeps them in Backblaze B2. */
    async function uploadChatMedia(blob, name, mime) {
        if (!state.room) throw new Error("Join a room first.");

        const uploaded = await api(
            `/api/rooms/${encodeURIComponent(state.room)}/files?name=${encodeURIComponent(name)}&type=${encodeURIComponent(mime || blob.type || "")}`,
            { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: blob }
        );

        if (!uploaded?.fileId) throw new Error("Upload failed.");

        return uploaded;
    }

    async function sendChatMedia(kind, blob, name, mime) {
        if (!state.socket || state.socket.readyState !== WebSocket.OPEN || !state.room) {
            toast("Not connected to the chat yet.");
            return false;
        }

        if (blob.size > 1024 * 1024) toast("Uploading...");

        const uploaded = await uploadChatMedia(blob, name, mime);

        return sendMessage("", { type: kind, fileId: uploaded.fileId });
    }

    function mediaExtension(mime, fallback) {
        const sub = String(mime || "").split("/")[1] || "";
        return MEDIA_EXTENSIONS[sub.toLowerCase()] || fallback;
    }

    async function handleUploadChange(event) {
        const input = event.target;
        const file = input.files?.[0];
        input.value = "";

        if (!file) return;

        const isVideo = state.uploadKind === "video";
        const limit = isVideo ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;

        if (file.size > limit) {
            toast(`File too large (max ${Math.round(limit / 1024 / 1024)} MB).`);
            return;
        }

        try {
            await sendChatMedia(
                isVideo ? "video" : "image",
                file,
                String(file.name || (isVideo ? "video" : "image")).slice(0, 120),
                file.type
            );
        } catch (error) {
            toast(error.message || "Could not upload the file.");
        }
    }

    /* ------------------------------------------------------------------ */
    /* Voice messages                                                     */
    /* ------------------------------------------------------------------ */

    async function startVoiceRecording() {
        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
            toast("Voice recording is not supported in this browser.");
            return;
        }

        let stream;

        try {
            stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        } catch (_) {
            toast("Microphone access was denied.");
            return;
        }

        const mimeType = pickMime([
            "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"
        ]);

        const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
        const baseType = (mimeType || recorder.mimeType || "audio/webm").split(";")[0];

        state.recorder = recorder;
        state.recorderChunks = [];
        state.recorder.discard = false;

        recorder.addEventListener("dataavailable", (event) => {
            if (event.data?.size) state.recorderChunks.push(event.data);
        });

        recorder.addEventListener("stop", async () => {
            stream.getTracks().forEach((track) => track.stop());
            clearInterval(state.recorderTimer);
            hide($("recording-status"));
            $("record-btn")?.classList.remove("recording-pulse");

            const chunks = state.recorderChunks;
            const discard = recorder.discard;

            state.recorder = null;
            state.recorderChunks = [];

            if (discard || !chunks.length) return;

            const blob = new Blob(chunks, { type: baseType });

            if (blob.size > MAX_IMAGE_BYTES) {
                toast("Voice message is too large.");
                return;
            }

            try {
                await sendChatMedia(
                    "audio",
                    blob,
                    `voice-message.${mediaExtension(baseType, "webm")}`,
                    baseType
                );
            } catch (error) {
                toast(error.message || "Could not send the voice message.");
            }
        });

        recorder.start();
        $("record-btn")?.classList.add("recording-pulse");
        state.recorderStartedAt = Date.now();

        const timer = $("recording-timer");
        if (timer) timer.textContent = "00:00";
        show($("recording-status"));

        state.recorderTimer = setInterval(() => {
            const seconds = Math.floor((Date.now() - state.recorderStartedAt) / 1000);
            if (timer) timer.textContent = formatClock(seconds);
            if (seconds >= MAX_AUDIO_SECONDS) stopVoiceRecording(false);
        }, 250);
    }

    function stopVoiceRecording(discard) {
        const recorder = state.recorder;
        if (!recorder) return;
        recorder.discard = Boolean(discard);
        if (recorder.state !== "inactive") recorder.stop();
    }

    function toggleVoiceRecording() {
        if (state.recorder) stopVoiceRecording(false);
        else startVoiceRecording();
    }

    /* ------------------------------------------------------------------ */
    /* Camera                                                             */
    /* ------------------------------------------------------------------ */

    function updateCameraUi() {
        const photo = $("camera-photo-btn");
        const video = $("camera-video-btn");
        const action = $("camera-action-btn");
        const recording = Boolean(state.cameraRecorder);

        if (action) {
            if (state.cameraMode === "photo") action.textContent = "Take Photo";
            else action.textContent = recording ? "Stop Recording" : "Start Recording";
        }

        [[photo, "photo"], [video, "video"]].forEach(([button, mode]) => {
            if (!button) return;
            button.classList.toggle("bg-indigo-600", state.cameraMode === mode);
            button.classList.toggle("bg-slate-700", state.cameraMode !== mode);
        });
    }

    async function startCameraStream(withAudio) {
        stopCameraStream();

        state.cameraStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: "user" },
            audio: withAudio
        });

        const preview = $("camera-preview");
        if (preview) preview.srcObject = state.cameraStream;
    }

    function stopCameraStream() {
        state.cameraStream?.getTracks().forEach((track) => track.stop());
        state.cameraStream = null;
        const preview = $("camera-preview");
        if (preview) preview.srcObject = null;
    }

    async function openCamera(purpose = "message") {
        if (!navigator.mediaDevices?.getUserMedia) {
            toast("Camera is not supported in this browser.");
            return;
        }

        state.cameraMode = "photo";
        state.cameraPurpose = purpose === "avatar" ? "avatar" : "message";
        show($("camera-modal"));
        if (state.cameraPurpose === "avatar") hide($("camera-video-btn")); else show($("camera-video-btn"));
        updateCameraUi();

        try {
            await startCameraStream(false);
        } catch (_) {
            toast("Camera access was denied.");
            closeCamera();
        }
    }

    function closeCamera() {
        if (state.cameraRecorder) {
            state.cameraDiscard = true;
            if (state.cameraRecorder.state !== "inactive") state.cameraRecorder.stop();
        }

        clearInterval(state.cameraTimer);
        hide($("camera-recording-status"));
        stopCameraStream();
        hide($("camera-modal"));
        show($("camera-video-btn"));
        state.cameraPurpose = "message";
    }

    async function setCameraMode(mode) {
        if (state.cameraRecorder || state.cameraMode === mode) return;

        state.cameraMode = mode;
        updateCameraUi();

        try {
            await startCameraStream(mode === "video");
        } catch (_) {
            toast(mode === "video" ? "Microphone/camera access was denied." : "Camera access was denied.");
            state.cameraMode = "photo";
            updateCameraUi();
        }
    }

    /* Draws the camera like a mirror, so saved pictures match the preview. */
    function drawMirrored(canvas, video) {
        const context = canvas.getContext("2d");
        context.setTransform(-1, 0, 0, 1, canvas.width, 0);
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        context.setTransform(1, 0, 0, 1, 0, 0);
    }

    /* The stream to record: mirrored video plus the microphone. */
    function mirroredStream(video, source) {
        const canvas = document.createElement("canvas");
        if (!video?.videoWidth || !canvas.captureStream) return { stream: source, stop() {} };

        const scale = Math.min(1, 1280 / video.videoWidth);
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);

        let frame = 0;
        const draw = () => {
            drawMirrored(canvas, video);
            frame = requestAnimationFrame(draw);
        };
        draw();

        const output = canvas.captureStream(30);
        source.getAudioTracks().forEach((track) => output.addTrack(track));

        return {
            stream: output,
            stop() {
                cancelAnimationFrame(frame);
                output.getVideoTracks().forEach((track) => track.stop());
            }
        };
    }

    async function takePhoto() {
        const preview = $("camera-preview");
        const canvas = $("camera-canvas");

        if (!preview?.videoWidth || !canvas) {
            toast("Camera is not ready yet.");
            return;
        }

        if (state.cameraPurpose === "avatar") {
            try {
                const mirrored = document.createElement("canvas");
                mirrored.width = preview.videoWidth;
                mirrored.height = preview.videoHeight;
                drawMirrored(mirrored, preview);
                await uploadAvatarBlob(await squareAvatarBlob(mirrored));
                closeCamera();
            } catch (error) {
                toast(error.message || "Could not update the avatar.");
            }
            return;
        }

        const scale = Math.min(1, 1280 / preview.videoWidth);
        canvas.width = Math.round(preview.videoWidth * scale);
        canvas.height = Math.round(preview.videoHeight * scale);
        drawMirrored(canvas, preview);

        const blob = await canvasToBlob(canvas, "image/jpeg", 0.8);

        if (!blob) {
            toast("Could not take the photo.");
            return;
        }

        if (blob.size > MAX_IMAGE_BYTES) {
            toast("Photo is too large.");
            return;
        }

        try {
            if (await sendChatMedia("image", blob, "photo.jpg", "image/jpeg")) {
                closeCamera();
            }
        } catch (error) {
            toast(error.message || "Could not send the photo.");
        }
    }

    function startCameraRecording() {
        if (!state.cameraStream || typeof MediaRecorder === "undefined") {
            toast("Video recording is not supported in this browser.");
            return;
        }

        const mimeType = pickMime([
            "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm", "video/mp4"
        ]);
        const baseType = (mimeType || "video/webm").split(";")[0];

        const mirrored = mirroredStream($("camera-preview"), state.cameraStream);

        const recorder = new MediaRecorder(
            mirrored.stream,
            mimeType ? { mimeType, videoBitsPerSecond: 800000 } : { videoBitsPerSecond: 800000 }
        );

        state.cameraRecorder = recorder;
        state.cameraChunks = [];
        state.cameraDiscard = false;

        recorder.addEventListener("dataavailable", (event) => {
            if (event.data?.size) state.cameraChunks.push(event.data);
        });

        recorder.addEventListener("stop", async () => {
            mirrored.stop();
            clearInterval(state.cameraTimer);
            hide($("camera-recording-status"));

            const chunks = state.cameraChunks;
            const discard = state.cameraDiscard;

            state.cameraRecorder = null;
            state.cameraChunks = [];
            updateCameraUi();

            if (discard || !chunks.length) return;

            const blob = new Blob(chunks, { type: baseType });

            if (blob.size > MAX_VIDEO_BYTES) {
                toast("Video is too large. Try a shorter recording.");
                return;
            }

            try {
                if (await sendChatMedia("video", blob, `video.${mediaExtension(baseType, "webm")}`, baseType)) {
                    closeCamera();
                }
            } catch (error) {
                toast(error.message || "Could not send the video.");
            }
        });

        recorder.start();
        state.cameraStartedAt = Date.now();
        show($("camera-recording-status"));
        updateCameraUi();

        const timer = $("camera-recording-timer");
        if (timer) timer.textContent = "00:00";

        state.cameraTimer = setInterval(() => {
            const seconds = Math.floor((Date.now() - state.cameraStartedAt) / 1000);
            if (timer) timer.textContent = formatClock(seconds);
            if (seconds >= MAX_VIDEO_SECONDS && recorder.state !== "inactive") recorder.stop();
        }, 250);
    }

    function onCameraAction() {
        if (state.cameraMode === "photo") {
            takePhoto();
        } else if (state.cameraRecorder) {
            if (state.cameraRecorder.state !== "inactive") state.cameraRecorder.stop();
        } else {
            startCameraRecording();
        }
    }

    /* ------------------------------------------------------------------ */
    /* GIF library                                                        */
    /* ------------------------------------------------------------------ */

    function openGifLibrary() {
        if (!state.room) return;
        show($("gif-library-modal"));
        renderGifTabs();
        loadGifs();
    }

    function closeGifLibrary() {
        hide($("gif-library-modal"));
    }

    function renderGifTabs() {
        const tabs = $("gif-library-tabs");
        if (!tabs) return;

        tabs.replaceChildren(
            ...GIF_CATEGORIES.map((name) => {
                const tab = el("button", "gif-library-tab", name);
                tab.type = "button";
                tab.classList.toggle("active", name === state.gifCategory);
                on(tab, "click", () => {
                    state.gifCategory = name;
                    state.gifQuery = name === GIF_CATEGORIES[0] ? "" : name;
                    const search = $("gif-library-search");
                    if (search) search.value = "";
                    renderGifTabs();
                    loadGifs();
                });
                return tab;
            })
        );
    }

    function toGif(item) {
        const images = item?.images || {};
        const previewUrl = images.fixed_height_small?.url || images.fixed_height?.url;
        const sendUrl = images.fixed_height?.url || images.original?.url;

        if (!isGiphyUrl(previewUrl) || !isGiphyUrl(sendUrl)) return null;

        return {
            title: String(item.title || "GIF").slice(0, 80),
            previewUrl,
            sendUrl
        };
    }

    function renderGifCard(gif) {
        const card = el("button", "gif-card");
        card.type = "button";
        card.title = gif.title;

        const img = el("img");
        img.src = gif.previewUrl;
        img.alt = gif.title;
        img.loading = "lazy";
        card.appendChild(img);

        on(card, "click", () => {
            if (sendMessage("", { type: "gif", url: gif.sendUrl, name: gif.title })) {
                closeGifLibrary();
            }
        });

        return card;
    }

    async function loadGifs() {
        const grid = $("gif-library-grid");
        if (!grid) return;

        const requestId = ++state.gifRequestId;
        const query = state.gifQuery.trim();

        grid.replaceChildren(el("div", "gif-loading", "Loading GIFs..."));

        const path = query
            ? `/api/gifs/search?q=${encodeURIComponent(query)}&limit=24`
            : "/api/gifs/trending?limit=24";

        try {
            const data = await api(path);
            if (requestId !== state.gifRequestId) return;

            const gifs = (Array.isArray(data?.data) ? data.data : []).map(toGif).filter(Boolean);

            grid.replaceChildren(
                ...(gifs.length ? gifs.map(renderGifCard) : [el("div", "gif-empty", "No GIFs found.")])
            );
        } catch (error) {
            if (requestId !== state.gifRequestId) return;
            grid.replaceChildren(el("div", "gif-empty", error.message || "Could not load GIFs."));
        }
    }

    function onGifSearchInput(event) {
        clearTimeout(state.gifSearchTimer);

        const value = String(event.target.value || "");

        state.gifSearchTimer = setTimeout(() => {
            state.gifQuery = value;
            state.gifCategory = value.trim() ? "" : GIF_CATEGORIES[0];
            renderGifTabs();
            loadGifs();
        }, 400);
    }

    /* ------------------------------------------------------------------ */
    /* Notifications                                                      */
    /* ------------------------------------------------------------------ */

    async function loadNotifications() {
        try {
            const data = await api("/api/notifications");
            state.notifications = Array.isArray(data?.notifications) ? data.notifications : [];
            renderNotifications();
        } catch (_) {
            /* not critical */
        }
    }

    function renderNotifications() {
        updateBadges();

        const list = $("notifications-list");
        if (!list) return;

        if (!state.notifications.length) {
            list.replaceChildren(el("p", "text-xs text-slate-400 italic", "No notifications yet."));
            return;
        }

        list.replaceChildren(
            ...state.notifications.map((item) => {
                const card = el("div", "notif-card bg-slate-900 border border-slate-700 rounded-lg p-3");

                if (item.image_url) {
                    const link = el("a", "notif-image-link");
                    link.href = item.image_url;
                    link.target = "_blank";
                    link.rel = "noopener";
                    link.title = "Open the full image";

                    const image = el("img", "notif-image");
                    image.src = item.image_url;
                    image.alt = "";
                    image.loading = "lazy";

                    link.appendChild(image);
                    card.appendChild(link);
                }

                const body = el("div", "notif-body");
                body.appendChild(el("div", "notif-text text-xs text-slate-200", item.text));
                body.appendChild(el("div", "text-[10px] text-slate-500", formatDateTime(item.created_at)));

                const remove = el("button", "text-slate-400 hover:text-white text-xs", "✕");
                remove.type = "button";
                remove.title = "Delete";
                on(remove, "click", async () => {
                    try {
                        await api(`/api/notifications/${encodeURIComponent(item.id)}`, { method: "DELETE" });
                        state.notifications = state.notifications.filter((n) => n.id !== item.id);
                        renderNotifications();
                    } catch (error) {
                        toast(error.message || "Could not delete the notification.");
                    }
                });

                card.append(body, remove);
                return card;
            })
        );
    }

    function openNotifications() {
        hide($("dropdown-menu"));
        show($("notifications-modal"));
        loadNotifications();
    }

    /* ------------------------------------------------------------------ */
    /* Profile                                                            */
    /* ------------------------------------------------------------------ */

    function openProfile() {
        hide($("dropdown-menu"));
        ["profile-current-password", "profile-new-password", "profile-confirm-password"]
            .forEach((id) => { const input = $(id); if (input) input.value = ""; });
        setError($("profile-password-error"), "");
        renderUserHeader();
        show($("profile-modal"));
    }

    async function savePassword() {
        const current = String($("profile-current-password")?.value || "");
        const next = String($("profile-new-password")?.value || "");
        const confirm = String($("profile-confirm-password")?.value || "");
        const errorNode = $("profile-password-error");

        setError(errorNode, "");

        if (!current && !next && !confirm) {
            hide($("profile-modal"));
            return;
        }

        if (!current) return setError(errorNode, "Enter your current password.");
        if (next.length < 8 || next.length > 128) {
            return setError(errorNode, "New password must be 8 to 128 characters.");
        }
        if (next !== confirm) return setError(errorNode, "Passwords do not match.");

        try {
            await post("/api/profile/password", { currentPassword: current, newPassword: next });
            hide($("profile-modal"));
            toast("Password updated.");
        } catch (error) {
            setError(errorNode, error.message || "Could not change the password.");
        }
    }

    /* ------------------------------------------------------------------ */
    /* Reports                                                            */
    /* ------------------------------------------------------------------ */

    function openReport(reportedUser, messageText) {
        state.report = { reportedUser, text: messageText };
        const reason = $("report-reason-input");
        if (reason) reason.value = "";
        show($("report-modal"));
        reason?.focus();
    }

    function closeReport() {
        state.report = null;
        hide($("report-modal"));
    }

    async function submitReport() {
        const reason = String($("report-reason-input")?.value || "").trim();

        if (!state.report || !state.room) return;

        if (!reason) {
            toast("Please describe the issue.");
            return;
        }

        try {
            await post("/api/reports", {
                room: state.room,
                reported_user: state.report.reportedUser,
                message_text: state.report.text.slice(0, MAX_TEXT),
                reason: reason.slice(0, 1000)
            });
            closeReport();
            toast("Report sent. Thank you.");
        } catch (error) {
            toast(error.message || "Could not send the report.");
        }
    }

    /* ------------------------------------------------------------------ */
    /* Admin panel                                                        */
    /* ------------------------------------------------------------------ */

    function adminRow() {
        const row = el("div", "bg-slate-900 border border-slate-700 rounded-lg p-2");
        Object.assign(row.style, {
            display: "flex",
            gap: "8px",
            alignItems: "center",
            justifyContent: "space-between"
        });
        return row;
    }

    function smallButton(label, tone) {
        const palette =
            tone === "danger" || tone === true
                ? "bg-red-700 hover:bg-red-600 text-white"
                : tone === "success"
                    ? "bg-emerald-600 hover:bg-emerald-600 text-white"
                    : "bg-slate-700 hover:bg-slate-600 text-slate-300";

        const button = el(
            "button",
            `${palette} text-xs px-3 py-1.5 rounded-lg font-medium transition`,
            label
        );
        button.type = "button";
        return button;
    }

    function askBanDuration(username) {
        const answer = window.prompt(
            `Ban ${username} from #${state.room}.\n` +
            "Enter a number of days (1-365), or leave empty for a permanent ban.",
            "7"
        );

        if (answer === null) return undefined;          // cancelled

        const text = answer.trim();
        if (text === "") return null;                   // permanent

        const days = Number(text);
        if (!Number.isInteger(days) || days < 1 || days > 365) {
            toast("Enter a whole number between 1 and 365.");
            return undefined;
        }

        return days;
    }

    async function banFromRoom(username) {
        const days = askBanDuration(username);
        if (days === undefined) return false;

        try {
            await post(`/api/rooms/${encodeURIComponent(state.room)}/bans`, { username, days });
            toast(`${username} was banned from #${state.room}.`);
            return true;
        } catch (error) {
            toast(error.message || "Could not ban this user.");
            return false;
        }
    }

    async function openAdmin() {
        hide($("dropdown-menu"));
        if (!state.canManage || !state.room) return;

        const roomName = $("admin-room-name");
        if (roomName) roomName.textContent = "#" + state.room;

        show($("admin-modal"));
        await refreshAdmin();
    }

    async function refreshAdmin() {
        if (!state.canManage || !state.room) return;

        try {
            const data = await api(`/api/rooms/${encodeURIComponent(state.room)}/manage`);

            state.openReports = (data?.reports || []).filter((r) => r.status === "open").length;
            updateBadges();

            renderAdminMembers($("admin-members-list"), data?.members || [], data?.bans || []);
            renderAdminReports($("admin-reports-list"), data?.reports || [], data?.members || []);
        } catch (error) {
            toast(error.message || "Could not load the admin panel.");
        }
    }

    function renderAdminMembers(box, members, bans) {
        if (!box) return;

        const nodes = [];

        const manageable = members.filter(
            (m) => m.username !== state.user?.username && !m.isOwner && !m.isAdmin
        );

        if (!manageable.length) {
            nodes.push(el("p", "text-xs text-slate-400 italic", "No users to manage."));
        }

        manageable.forEach((member) => {
            const row = adminRow();
            row.appendChild(el("div", "text-xs text-slate-200", member.username));

            const ban = smallButton("Ban", "danger");
            on(ban, "click", async () => {
                if (await banFromRoom(member.username)) await refreshAdmin();
            });

            row.appendChild(ban);
            nodes.push(row);
        });

        if (bans.length) {
            nodes.push(el("div", "text-[11px] font-bold text-amber-300 mt-2", "Banned from this room"));

            bans.forEach((ban) => {
                const row = adminRow();
                const label = el("div", "text-xs text-slate-200", ban.username);
                label.appendChild(
                    el(
                        "div",
                        "text-[10px] text-red-400",
                        ban.expiresAt
                            ? `Until ${new Date(ban.expiresAt).toLocaleString()}`
                            : "Permanent"
                    )
                );

                const unban = smallButton("Unban");
                on(unban, "click", async () => {
                    try {
                        await api(
                            `/api/rooms/${encodeURIComponent(state.room)}/bans/${encodeURIComponent(ban.username)}`,
                            { method: "DELETE" }
                        );
                        toast(`${ban.username} can join #${state.room} again.`);
                        await refreshAdmin();
                    } catch (error) {
                        toast(error.message || "Could not unban this user.");
                    }
                });

                row.append(label, unban);
                nodes.push(row);
            });
        }

        box.replaceChildren(...nodes);
    }

    function renderAdminReports(box, reports, members) {
        if (!box) return;

        if (!reports.length) {
            box.replaceChildren(
                el("p", "text-xs text-slate-400 italic", "No reports submitted for this room.")
            );
            return;
        }

        const banTargets = new Set(
            members
                .filter((m) => m.username !== state.user?.username && !m.isOwner && !m.isAdmin)
                .map((m) => m.username)
        );

        box.replaceChildren(
            ...reports.map((report) => {
                const card = el("div", "bg-slate-900 border border-slate-700 rounded-lg p-3 space-y-2");

                card.appendChild(
                    el(
                        "div",
                        "text-xs text-slate-200",
                        `${report.reporter} reported ${report.reported_user || "a user"}`
                    )
                );
                card.appendChild(el("div", "text-xs text-slate-300 whitespace-pre-wrap", `Reason: ${report.reason}`));
                if (report.message_text) {
                    card.appendChild(
                        el("div", "text-[11px] text-slate-400 whitespace-pre-wrap", `Message: ${report.message_text}`)
                    );
                }

                const foot = el("div");
                Object.assign(foot.style, {
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "8px",
                    flexWrap: "wrap"
                });
                foot.appendChild(
                    el("span", "text-[10px] text-slate-500", `${report.status} - ${formatDateTime(report.created_at)}`)
                );

                if (report.status === "open") {
                    const actions = el("div");
                    Object.assign(actions.style, { display: "flex", gap: "6px" });

                    const resolve = (kind, label, tone) => {
                        const button = smallButton(label, tone);
                        on(button, "click", async () => {
                            try {
                                if (kind === "accept" && banTargets.has(report.reported_user)) {
                                    /* Accepting a report can also ban the user. */
                                    if (window.confirm(`Also ban ${report.reported_user} from this room?`)) {
                                        if (!(await banFromRoom(report.reported_user))) return;
                                    }
                                }

                                await post(
                                    `/api/rooms/${encodeURIComponent(state.room)}/reports/${encodeURIComponent(report.id)}/${kind}`,
                                    {}
                                );
                                await refreshAdmin();
                            } catch (error) {
                                toast(error.message || "Action failed.");
                            }
                        });
                        return button;
                    };

                    actions.append(resolve("accept", "Accept", "success"), resolve("dismiss", "Dismiss"));
                    foot.appendChild(actions);
                }

                card.appendChild(foot);
                return card;
            })
        );
    }

    async function deleteCurrentRoom() {
        if (!state.room || !state.canManage) return;

        const name = state.room;

        if (!window.confirm(`Permanently delete #${name} and all its messages?`)) return;

        try {
            await api(`/api/rooms/${encodeURIComponent(name)}`, { method: "DELETE" });
            hide($("admin-modal"));
            leaveRoom(true);
            toast(`#${name} was deleted.`);
        } catch (error) {
            toast(error.message || "Could not delete the room.");
        }
    }

    /* ------------------------------------------------------------------ */
    /* "Admin" tag shown when hovering an admin's avatar                  */
    /* ------------------------------------------------------------------ */

    function hideAdminTag() {
        state.adminTag?.remove();
        state.adminTag = null;
    }

    function showAdminTag(anchor) {
        hideAdminTag();

        const frame = el("div", "admin-tag");
        const pill = el("div", "admin-tag-pill");
        pill.appendChild(el("span", "admin-tag-text", "Admin"));
        frame.appendChild(pill);
        document.body.appendChild(frame);

        const a = anchor.getBoundingClientRect();
        const t = frame.getBoundingClientRect();

        let top = a.top - t.height - 8;
        if (top < 8) top = a.bottom + 8;

        const left = Math.max(
            8,
            Math.min(a.left + a.width / 2 - t.width / 2, window.innerWidth - t.width - 8)
        );

        frame.style.top = top + "px";
        frame.style.left = left + "px";

        requestAnimationFrame(() => frame.classList.add("visible"));
        state.adminTag = frame;
    }

    function wireAdminTag() {
        const chat = $("chat-messages");
        if (!chat) return;

        on(chat, "mouseover", (event) => {
            const anchor = event.target.closest?.("[data-admin]");
            if (anchor) showAdminTag(anchor);
        });

        on(chat, "mouseout", (event) => {
            const anchor = event.target.closest?.("[data-admin]");
            if (anchor && !anchor.contains(event.relatedTarget)) hideAdminTag();
        });

        on(chat, "scroll", hideAdminTag);
    }

    /* ------------------------------------------------------------------ */
    /* Events (birthday + holidays)                                       */
    /* ------------------------------------------------------------------ */

    // <events-pure>
    const EVENT_DEFS = [
        { name: "New Year", month: 1, day: 1 },
        { name: "Valentine's Day", month: 2, day: 14 },
        { name: "Halloween", month: 10, day: 31 },
        { name: "Christmas Eve", month: 12, day: 24 },
        { name: "Christmas Day", month: 12, day: 25 },
        { name: "New Year's Eve", month: 12, day: 31 }
    ];

    function easterDate(year) {
        /* Anonymous Gregorian algorithm */
        const a = year % 19;
        const b = Math.floor(year / 100);
        const c = year % 100;
        const d = Math.floor(b / 4);
        const e = b % 4;
        const f = Math.floor((b + 8) / 25);
        const g = Math.floor((b - f + 1) / 3);
        const h = (19 * a + b - d - g + 15) % 30;
        const i = Math.floor(c / 4);
        const k = c % 4;
        const l = (32 + 2 * e + 2 * i - h - k) % 7;
        const m = Math.floor((a + 11 * h + 22 * l) / 451);

        return {
            month: Math.floor((h + l - 7 * m + 114) / 31),
            day: ((h + l - 7 * m + 114) % 31) + 1
        };
    }

    function eventsForYear(year) {
        const easter = easterDate(year);

        return [...EVENT_DEFS, { name: "Easter Day", month: easter.month, day: easter.day }]
            .map((event) => ({ ...event, date: new Date(year, event.month - 1, event.day) }))
            .sort((x, y) => x.date - y.date);
    }

    function startOfDay(date) {
        return new Date(date.getFullYear(), date.getMonth(), date.getDate());
    }

    function daysBetween(from, to) {
        return Math.round((startOfDay(to) - startOfDay(from)) / 86400000);
    }

    function isLeapYear(year) {
        return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    }

    function parseBirth(value) {
        const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
        return match ? { year: +match[1], month: +match[2], day: +match[3] } : null;
    }

    function birthdayInYear(birth, year) {
        /* Feb 29 birthdays are celebrated on Feb 28 in non-leap years */
        const day = birth.month === 2 && birth.day === 29 && !isLeapYear(year) ? 28 : birth.day;
        return new Date(year, birth.month - 1, day);
    }

    function computeEventSummary(birthValue, username, now) {
        const today = startOfDay(now || new Date());
        const year = today.getFullYear();
        const greetings = [];
        const birth = parseBirth(birthValue);
        let nextBirthdayDays = null;

        if (birth) {
            const diff = daysBetween(today, birthdayInYear(birth, year));

            if (diff === 0) {
                greetings.push({
                    kind: "birthday",
                    text: `Happy Birthday, ${username}!`,
                    sub: `You are ${year - birth.year} today.`
                });
                nextBirthdayDays = 0;
            } else {
                nextBirthdayDays = diff > 0
                    ? diff
                    : daysBetween(today, birthdayInYear(birth, year + 1));
            }
        }

        const upcoming = [...eventsForYear(year), ...eventsForYear(year + 1)];

        upcoming
            .filter((event) => daysBetween(today, event.date) === 0)
            .forEach((event) => greetings.push({ kind: "event", text: `Happy ${event.name}!` }));

        const next = upcoming.find((event) => daysBetween(today, event.date) > 0) || null;

        return {
            greetings,
            next: next && { name: next.name, date: next.date, days: daysBetween(today, next.date) },
            nextBirthdayDays
        };
    }
    // </events-pure>

    function todayInputValue() {
        const now = new Date();
        const pad = (n) => String(n).padStart(2, "0");
        return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    }

    function inDays(days) {
        if (days === 0) return "today";
        if (days === 1) return "tomorrow";
        return `in ${days} days`;
    }

    function renderEvents() {
        const form = $("events-birth-form");
        const body = $("events-body");
        const footer = $("events-footer");

        if (!body || !form) return;

        if (!state.birthDate) {
            show(form);
            hide(body);
            hide(footer);
            return;
        }

        hide(form);
        show(body);
        show(footer);

        const summary = computeEventSummary(state.birthDate, state.user?.username || "", new Date());
        const nodes = [];

        if (summary.greetings.length) {
            summary.greetings.forEach((greeting) => {
                const card = el("div", "event-card");
                card.appendChild(
                    el("div", "event-greeting", `${greeting.kind === "birthday" ? "🎂 " : "🎉 "}${greeting.text}`)
                );
                if (greeting.sub) card.appendChild(el("div", "event-sub", greeting.sub));
                nodes.push(card);
            });
        } else {
            const card = el("div", "event-card");
            card.appendChild(el("div", "event-sub", "No special event today."));
            nodes.push(card);
        }

        const lines = [];

        if (summary.next) {
            lines.push(
                `Next event: ${summary.next.name}, ${summary.next.date.toLocaleDateString(undefined, {
                    weekday: "long", month: "long", day: "numeric"
                })} (${inDays(summary.next.days)}).`
            );
        }

        if (summary.nextBirthdayDays !== null && summary.nextBirthdayDays > 0) {
            lines.push(`Your birthday is ${inDays(summary.nextBirthdayDays)}.`);
        }

        lines.forEach((line) => nodes.push(el("p", "text-xs text-slate-300", line)));

        body.replaceChildren(...nodes);
    }

    async function openEvents() {
        hide($("dropdown-menu"));
        setError($("events-error"), "");
        show($("events-modal"));
        markEventSeen();

        if (state.birthDate === undefined) {
            try {
                const data = await api("/api/profile/birthdate");
                state.birthDate = data?.birthDate || null;
            } catch (error) {
                hide($("events-modal"));
                toast(error.message || "Could not load your events.");
                return;
            }
        }

        const input = $("events-birth-input");
        if (input) {
            input.max = todayInputValue();
            input.value = state.birthDate || "";
        }

        renderEvents();
    }

    async function saveBirthDate() {
        const input = $("events-birth-input");
        const errorNode = $("events-error");
        const value = String(input?.value || "");

        setError(errorNode, "");

        if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < "1900-01-01" || value > todayInputValue()) {
            setError(errorNode, "Enter a valid birth date.");
            return;
        }

        try {
            await api("/api/profile/birthdate", {
                method: "PUT",
                body: JSON.stringify({ birthDate: value })
            });

            state.birthDate = value;
            renderEvents();
            updateEventHighlight();
        } catch (error) {
            setError(errorNode, error.message || "Could not save your birth date.");
        }
    }

    function wireEvents() {
        const modal = $("events-modal");

        buttonsByText(modal, "✕").forEach((b) => on(b, "click", () => hide(modal)));
        buttonsByText(modal, "close").forEach((b) => on(b, "click", () => hide(modal)));

        on($("events-save-btn"), "click", saveBirthDate);

        on($("events-birth-input"), "keydown", (event) => {
            if (event.key === "Enter") { event.preventDefault(); saveBirthDate(); }
        });

        on($("events-change-btn"), "click", () => {
            const input = $("events-birth-input");
            setError($("events-error"), "");
            if (input) input.value = state.birthDate || "";
            show($("events-birth-form"));
            hide($("events-body"));
            hide($("events-footer"));
            input?.focus();
        });

        on($("events-cancel-btn"), "click", () => {
            if (state.birthDate) renderEvents(); else hide(modal);
        });
    }

    /* ------------------------------------------------------------------ */
    /* Attach modal: send a file (with preview) or a website link         */
    /* ------------------------------------------------------------------ */

    function releaseAttachUrl() {
        if (state.attach.objectUrl) URL.revokeObjectURL(state.attach.objectUrl);
        state.attach.objectUrl = "";
    }

    function closeAttach() {
        releaseAttachUrl();
        state.attach = { mode: "file", file: null, objectUrl: "", sending: false };

        hide($("attach-modal"));
        $("attach-preview")?.replaceChildren();
        $("attach-link-preview")?.replaceChildren();

        const caption = $("attach-caption");
        if (caption) caption.value = "";
        ["attach-link-url", "attach-link-label"].forEach((id) => { const input = $(id); if (input) input.value = ""; });
        setError($("attach-error"), "");
    }

    function openAttachShell(mode, title) {
        if (!state.room) return false;

        if (!state.socket || state.socket.readyState !== WebSocket.OPEN) {
            toast("Not connected to the chat yet.");
            return false;
        }

        closeAttach();
        state.attach.mode = mode;

        const heading = $("attach-title");
        if (heading) heading.textContent = title;

        if (mode === "file") { show($("attach-file-section")); hide($("attach-link-section")); }
        else { hide($("attach-file-section")); show($("attach-link-section")); }

        $("attach-send-btn") && ($("attach-send-btn").disabled = false);
        show($("attach-modal"));
        return true;
    }

    async function renderAttachPreview(file) {
        const box = $("attach-preview");
        if (!box) return;

        releaseAttachUrl();
        box.replaceChildren();

        const type = file.type || "";
        const kind = fileKind(type, file.name);
        const url = URL.createObjectURL(file);
        state.attach.objectUrl = url;

        if (/^image\/(png|jpeg|gif|webp)$/.test(type)) {
            const img = el("img", "attach-preview-media");
            img.src = url;
            img.alt = file.name;
            box.appendChild(img);
        } else if (/^video\//.test(type)) {
            const video = el("video", "attach-preview-media");
            video.controls = true;
            video.preload = "metadata";
            video.playsInline = true;
            video.src = url;
            box.appendChild(video);
        } else if (/^audio\//.test(type)) {
            const audio = el("audio", "attach-preview-audio");
            audio.controls = true;
            audio.src = url;
            box.appendChild(audio);
        } else {
            let snippet = "";

            if (type === "text/plain" || /\.(txt|md|csv|json|log|js|ts|py|css|xml|yml|yaml|ini|sql|sh)$/i.test(file.name)) {
                try {
                    const head = await file.slice(0, 2400).text();
                    if (!head.includes("\u0000")) snippet = head.slice(0, 600).trim();
                } catch (_) { /* no text preview */ }
            }

            if (snippet) {
                box.appendChild(el("pre", "file-preview-text", snippet));
            } else {
                box.appendChild(el("div", "attach-big-icon", kind.icon));
            }

            if (type === "application/pdf") {
                const open = el("a", "file-action", "👁 Open preview");
                open.href = url;
                open.target = "_blank";
                open.rel = "noopener";
                box.appendChild(open);
            }
        }

        $("attach-name").textContent = file.name;
        $("attach-info").textContent = `${kind.label} · ${formatBytes(file.size)}`;
    }

    async function handleAttachFilePicked(event) {
        const input = event.target;
        const file = input.files?.[0];
        input.value = "";

        if (!file) return;

        if (file.size === 0) {
            toast("This file is empty.");
            return;
        }

        if (file.size > FILE_MAX_BYTES) {
            toast(`File too large (max ${Math.round(FILE_MAX_BYTES / 1024 / 1024)} MB).`);
            return;
        }

        if (!openAttachShell("file", "📎 Send a file")) return;

        state.attach.file = file;
        await renderAttachPreview(file);
    }

    function openAttachLink() {
        if (!openAttachShell("link", "🔗 Send a link")) return;
        updateLinkPreview();
        $("attach-link-url")?.focus();
    }

    function updateLinkPreview() {
        const box = $("attach-link-preview");
        if (!box) return;

        const href = normalizeUrl($("attach-link-url")?.value);

        if (!href) {
            box.replaceChildren(el("span", "text-xs text-slate-500 italic", "Type a website address to see the button."));
            return;
        }

        box.replaceChildren(buildLinkButton({ url: href, label: $("attach-link-label")?.value || "" }));
    }

    async function sendAttachment() {
        const attach = state.attach;
        if (attach.sending) return;

        const errorNode = $("attach-error");
        const caption = String($("attach-caption")?.value || "").trim();
        const sendButton = $("attach-send-btn");

        setError(errorNode, "");

        if (!state.socket || state.socket.readyState !== WebSocket.OPEN || !state.room) {
            setError(errorNode, "Not connected to the chat yet.");
            return;
        }

        attach.sending = true;
        if (sendButton) { sendButton.disabled = true; sendButton.textContent = "Sending..."; }

        try {
            if (attach.mode === "file") {
                const file = attach.file;
                if (!file) throw new Error("Choose a file first.");

                const uploaded = await api(
                    `/api/rooms/${encodeURIComponent(state.room)}/files?name=${encodeURIComponent(file.name)}&type=${encodeURIComponent(file.type || "")}`,
                    { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: file }
                );

                if (!uploaded?.fileId) throw new Error("Upload failed.");

                sendMessage(caption, { type: "file", fileId: uploaded.fileId });
            } else {
                const href = normalizeUrl($("attach-link-url")?.value);
                if (!href) throw new Error("Enter a valid website address (http or https).");

                sendMessage(caption, {
                    type: "link",
                    url: href,
                    label: String($("attach-link-label")?.value || "").trim().slice(0, 80)
                });
            }

            closeAttach();
        } catch (error) {
            setError(errorNode, error.message || "Could not send.");
            attach.sending = false;
        } finally {
            if (sendButton) { sendButton.disabled = false; sendButton.textContent = "Send"; }
        }
    }

    function wireAttach() {
        on($("upload-file-option"), "click", () => {
            closeUploadMenu();
            if (!state.room) return;
            $("upload-file-input")?.click();
        });

        on($("upload-link-option"), "click", () => {
            closeUploadMenu();
            openAttachLink();
        });

        on($("upload-file-input"), "change", handleAttachFilePicked);

        const modal = $("attach-modal");
        buttonsByText(modal, "✕").forEach((b) => on(b, "click", closeAttach));
        on($("attach-cancel-btn"), "click", closeAttach);
        on($("attach-send-btn"), "click", sendAttachment);

        on($("attach-link-url"), "input", updateLinkPreview);
        on($("attach-link-label"), "input", updateLinkPreview);
        on($("attach-link-url"), "keydown", (event) => {
            if (event.key === "Enter") { event.preventDefault(); sendAttachment(); }
        });
    }

    /* ------------------------------------------------------------------ */
    /* Meeting (LiveKit)                                                  */
    /* ------------------------------------------------------------------ */

    const MEETING_POLL_MS = 10000;

    function meetingLib() {
        return window.LivekitClient;
    }

    function loadLivekit() {
        if (meetingLib()) return Promise.resolve();

        const meeting = state.meeting;
        if (meeting.libPromise) return meeting.libPromise;

        meeting.libPromise = new Promise((resolve, reject) => {
            const script = document.createElement("script");
            script.src = "/vendor/livekit-client.umd.js";
            script.onload = () => (
                meetingLib() ? resolve() : reject(new Error("The meeting library did not load."))
            );
            script.onerror = () => reject(
                new Error("Could not load the meeting library. The administrator must run: npm install livekit-client")
            );
            document.head.appendChild(script);
        }).catch((error) => {
            meeting.libPromise = null;
            throw error;
        });

        return meeting.libPromise;
    }

    function updateMeetingButton() {
        const meeting = state.meeting;
        const button = $("meeting-btn");

        if (button) {
            /* Highlighted as soon as at least one person is in the meeting */
            button.classList.toggle("meeting-live", meeting.count > 0);
            button.classList.toggle("meeting-in", meeting.joined);

            const label = !meeting.configured
                ? "Meetings are not set up on this server yet"
                : meeting.joined
                    ? "Return to the meeting"
                    : meeting.count > 0
                        ? `Join the meeting (${meeting.count} in the call)`
                        : "Start a meeting";

            button.title = label;
            button.setAttribute("aria-label", label);

            const labelNode = button.querySelector(".meeting-button-label");
            if (labelNode) {
                labelNode.textContent = meeting.joined ? "In call" : meeting.count > 0 ? "Join meeting" : "Meeting";
            }

            setCountBadge(button, meeting.count);
        }

        const count = $("meeting-count");
        if (count) count.textContent = `${meeting.count} in the call`;

        const room = $("meeting-room-name");
        if (room) room.textContent = state.room ? `#${state.room}` : "";

        $("meeting-grid")?.setAttribute("data-count", String(Math.max(1, meeting.tiles.size)));
    }

    function showMeetingModal() {
        show($("meeting-modal"));
        updateMeetingButton();
    }

    function setMeetingHint(text) {
        setError($("meeting-hint"), text || "");
    }

    /* ---- Who is in the meeting (polled while nobody-in-call, live otherwise) ---- */

    async function pollMeetingStatus() {
        const room = state.room;
        if (!room || !state.user) return;

        try {
            const data = await api(`/api/rooms/${encodeURIComponent(room)}/meeting`);
            if (room !== state.room) return;

            const meeting = state.meeting;
            const before = meeting.count;

            meeting.configured = data?.configured !== false;

            /* While we are in the call our own live participant list is more accurate. */
            if (!meeting.joined) {
                meeting.count = Number(data?.count) || 0;
                meeting.participants = Array.isArray(data?.participants) ? data.participants : [];

                if (before === 0 && meeting.count > 0) {
                    toast(`A meeting is live (${meeting.count} in the call). Press the Meeting button to join.`);
                }
            }

            updateMeetingButton();
        } catch (_) {
            /* not critical */
        }
    }

    function stopMeetingPolling() {
        clearInterval(state.meeting.pollTimer);
        state.meeting.pollTimer = null;
    }

    function startMeetingPolling() {
        stopMeetingPolling();
        pollMeetingStatus();
        state.meeting.pollTimer = setInterval(pollMeetingStatus, MEETING_POLL_MS);
    }

    function handleMeetingChanged(payload) {
        if (payload.room !== state.room) return;
        setTimeout(pollMeetingStatus, 1500);
    }

    /* ---- Tiles ---- */

    function participantLabel(participant) {
        return participant.name || participant.identity || "Guest";
    }

    function ensureTile(participant) {
        const meeting = state.meeting;
        let entry = meeting.tiles.get(participant.identity);
        if (entry) return entry;

        const tile = el("div", "meeting-tile" + (participant.isLocal ? " meeting-tile-local" : ""));

        const video = el("video");
        video.autoplay = true;
        video.playsInline = true;
        video.muted = true; /* sound comes from separate audio elements */

        const placeholder = el("div", "meeting-avatar");
        placeholder.appendChild(makeAvatar(participantLabel(participant), 72));

        tile.append(
            video,
            placeholder,
            el("div", "meeting-name", participant.isLocal ? "You" : participantLabel(participant))
        );

        const grid = $("meeting-grid");
        if (participant.isLocal) grid?.prepend(tile); else grid?.appendChild(tile);

        entry = { tile, video, attached: null };
        meeting.tiles.set(participant.identity, entry);
        updateMeetingButton();

        return entry;
    }

    function pickVideo(participant) {
        const { Track } = meetingLib();

        const screen = participant.getTrackPublication(Track.Source.ScreenShare);
        if (screen?.track && !screen.isMuted) return { track: screen.track, sharing: true };

        const camera = participant.getTrackPublication(Track.Source.Camera);
        if (camera?.track && !camera.isMuted) return { track: camera.track, sharing: false };

        return null;
    }

    function refreshTile(participant) {
        const entry = ensureTile(participant);
        const choice = pickVideo(participant);
        const track = choice?.track || null;

        if (entry.attached && entry.attached !== track) {
            try { entry.attached.detach(entry.video); } catch (_) {}
            entry.attached = null;
        }

        if (track && entry.attached !== track) {
            track.attach(entry.video);
            entry.attached = track;
        }

        entry.tile.classList.toggle("meeting-tile-sharing", Boolean(choice?.sharing));
        entry.tile.classList.toggle("meeting-tile-novideo", !track);
    }

    function removeTile(identity) {
        const entry = state.meeting.tiles.get(identity);
        if (!entry) return;

        try { entry.attached?.detach(entry.video); } catch (_) {}
        entry.tile.remove();
        state.meeting.tiles.delete(identity);
        updateMeetingButton();
    }

    function audioBox() {
        let box = $("meeting-audio");

        if (!box) {
            box = el("div", "hidden");
            box.id = "meeting-audio";
            $("meeting-modal")?.appendChild(box);
        }

        return box;
    }

    function syncMeetingCount() {
        const meeting = state.meeting;
        const room = meeting.room;
        if (!room) return;

        meeting.participants = [
            room.localParticipant.identity,
            ...[...room.remoteParticipants.values()].map((p) => p.identity)
        ];
        meeting.count = meeting.participants.length;
        updateMeetingButton();
    }

    function syncLocalControls() {
        const meeting = state.meeting;
        const local = meeting.room?.localParticipant;

        if (local) {
            meeting.micOn = Boolean(local.isMicrophoneEnabled);
            meeting.camOn = Boolean(local.isCameraEnabled);
            meeting.sharing = Boolean(local.isScreenShareEnabled);
        }

        syncMeetingControls();
    }

    function wireLivekitRoom(lk) {
        const { RoomEvent } = meetingLib();

        lk
            .on(RoomEvent.ParticipantConnected, (participant) => {
                refreshTile(participant);
                syncMeetingCount();
            })
            .on(RoomEvent.ParticipantDisconnected, (participant) => {
                removeTile(participant.identity);
                syncMeetingCount();
            })
            .on(RoomEvent.TrackSubscribed, (track, _publication, participant) => {
                if (track.kind === "audio") audioBox().appendChild(track.attach());
                else refreshTile(participant);
            })
            .on(RoomEvent.TrackUnsubscribed, (track, _publication, participant) => {
                if (track.kind === "audio") track.detach().forEach((node) => node.remove());
                else refreshTile(participant);
            })
            .on(RoomEvent.TrackMuted, (_publication, participant) => refreshTile(participant))
            .on(RoomEvent.TrackUnmuted, (_publication, participant) => refreshTile(participant))
            .on(RoomEvent.LocalTrackPublished, (_publication, participant) => {
                refreshTile(participant);
                syncLocalControls();
            })
            .on(RoomEvent.LocalTrackUnpublished, (_publication, participant) => {
                refreshTile(participant);
                syncLocalControls();
            })
            .on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
                const speaking = new Set(speakers.map((p) => p.identity));

                state.meeting.tiles.forEach((entry, identity) => {
                    entry.tile.classList.toggle("meeting-speaking", speaking.has(identity));
                });
            })
            .on(RoomEvent.Reconnecting, () => setMeetingHint("Connection lost. Reconnecting..."))
            .on(RoomEvent.Reconnected, () => setMeetingHint(""))
            .on(RoomEvent.MediaDevicesError, () => toast("Could not access your camera or microphone."))
            .on(RoomEvent.Disconnected, () => {
                if (state.meeting.room !== lk) return; /* we left on purpose */
                endMeetingLocal();
                toast("The meeting connection ended.");
            });
    }

    /* ---- Join / leave ---- */

    function endMeetingLocal() {
        const meeting = state.meeting;
        const lk = meeting.room;

        meeting.room = null;

        if (lk) {
            try { lk.disconnect(); } catch (_) {}
        }

        meeting.tiles.forEach((entry) => {
            try { entry.attached?.detach(entry.video); } catch (_) {}
        });
        meeting.tiles.clear();

        $("meeting-grid")?.replaceChildren();
        $("meeting-audio")?.replaceChildren();

        meeting.joined = false;
        meeting.joining = false;
        meeting.micOn = false;
        meeting.camOn = false;
        meeting.sharing = false;

        setMeetingHint("");
        hide($("meeting-modal"));
        syncMeetingControls();
        updateMeetingButton();
    }

    function leaveMeeting() {
        const meeting = state.meeting;
        const wasInCall = meeting.joined || meeting.joining;
        const wasJoined = meeting.joined;
        const room = state.room;

        endMeetingLocal();

        if (wasJoined) {
            meeting.count = Math.max(0, meeting.count - 1);
            updateMeetingButton();
        }

        if (wasInCall && room) {
            /* Let the others refresh their Meeting button quickly. */
            post(`/api/rooms/${encodeURIComponent(room)}/meeting/changed`, {}).catch(() => {});
            setTimeout(pollMeetingStatus, 1500);
        }
    }

    async function onMeetingButton() {
        const meeting = state.meeting;

        if (!state.room) return;

        if (meeting.joined || meeting.joining) {
            showMeetingModal();
            return;
        }

        if (!meeting.configured) {
            toast("Meetings are not set up on this server yet. The administrator must add the LiveKit settings.");
            return;
        }

        const roomName = state.room;

        meeting.joining = true;
        showMeetingModal();
        setMeetingHint("Connecting to the meeting...");

        try {
            await loadLivekit();

            const credentials = await post(`/api/rooms/${encodeURIComponent(roomName)}/meeting/token`, {});
            if (!meeting.joining) return; /* cancelled while waiting */

            const { Room } = meetingLib();
            const lk = new Room({ adaptiveStream: true, dynacast: true, audioCaptureDefaults: micOptions() });

            meeting.room = lk;
            wireLivekitRoom(lk);

            await lk.connect(credentials.url, credentials.token);

            if (meeting.room !== lk) {
                lk.disconnect();
                return;
            }

            meeting.joined = true;
            meeting.joining = false;

            refreshTile(lk.localParticipant);
            lk.remoteParticipants.forEach((participant) => refreshTile(participant));
            syncMeetingCount();

            const missing = [];

            try { await lk.localParticipant.setMicrophoneEnabled(true); } catch (_) { missing.push("microphone"); }
            try { await lk.localParticipant.setCameraEnabled(true); } catch (_) { missing.push("camera"); }
            try { await applyNoise(); } catch (_) {}
            try { await lk.startAudio(); } catch (_) {}

            syncLocalControls();
            setMeetingHint(
                missing.length
                    ? `Could not use your ${missing.join(" and ")}: you can still watch and listen.`
                    : ""
            );

            pollMeetingStatus();
        } catch (error) {
            toast(error.message || "Could not join the meeting.");
            endMeetingLocal();
        }
    }

    /* ---- Controls ---- */

    function syncMeetingControls() {
        const meeting = state.meeting;

        const mic = $("meeting-mic-btn");
        const cam = $("meeting-cam-btn");
        const share = $("meeting-share-btn");

        if (mic) {
            mic.classList.toggle("off", !meeting.micOn);
            mic.querySelector(".meeting-ctl-icon").textContent = meeting.micOn ? "🎤" : "🔇";
            mic.querySelector(".meeting-ctl-label").textContent = meeting.micOn ? "Mute" : "Unmute";
        }

        if (cam) {
            cam.classList.toggle("off", !meeting.camOn);
            cam.querySelector(".meeting-ctl-icon").textContent = meeting.camOn ? "📷" : "🚫";
            cam.querySelector(".meeting-ctl-label").textContent = meeting.camOn ? "Camera off" : "Camera on";
        }

        if (share) {
            share.classList.toggle("on", meeting.sharing);
            share.querySelector(".meeting-ctl-label").textContent = meeting.sharing ? "Stop sharing" : "Share screen";
        }
    }

    async function toggleMic() {
        const local = state.meeting.room?.localParticipant;
        if (!local) return;

        try {
            await local.setMicrophoneEnabled(!local.isMicrophoneEnabled);
            await applyNoise();
        } catch (_) {
            toast("Could not use the microphone.");
        }

        syncLocalControls();
    }

    /* ---- Noise suppression ---- */

    let noiseFilter = true;
    try { noiseFilter = localStorage.getItem("sy_noise") !== "off"; } catch (_) {}
    let noiseBusy = false;

    function micOptions() {
        return {
            noiseSuppression: noiseFilter,
            voiceIsolation: noiseFilter,
            echoCancellation: true,
            autoGainControl: true
        };
    }

    function syncNoiseButton() {
        const button = $("meeting-noise-btn");
        if (!button) return;

        button.classList.toggle("on", noiseFilter);
        button.setAttribute("aria-pressed", String(noiseFilter));
        button.querySelector(".meeting-ctl-label").textContent = noiseFilter ? "Noise filter on" : "Noise filter off";
    }

    /* Reopens the microphone when it does not match the button. */
    async function applyNoise() {
        const lk = state.meeting.room;
        if (!lk) return;

        lk.options.audioCaptureDefaults = micOptions();

        const track = [...lk.localParticipant.audioTrackPublications.values()]
            .find((publication) => publication.source === "microphone")?.track;
        const current = track?.mediaStreamTrack.getSettings().noiseSuppression;
        if (current !== undefined && current !== noiseFilter) await track.restartTrack(micOptions());
    }

    async function toggleNoise() {
        if (noiseBusy) return;

        if (!navigator.mediaDevices?.getSupportedConstraints?.().noiseSuppression) {
            toast("This browser does not let you change noise suppression.");
            return;
        }

        noiseBusy = true;
        noiseFilter = !noiseFilter;

        try {
            await applyNoise();
            try { localStorage.setItem("sy_noise", noiseFilter ? "on" : "off"); } catch (_) {}
        } catch (_) {
            noiseFilter = !noiseFilter;
            toast("Could not change noise suppression.");
        } finally {
            noiseBusy = false;
            syncNoiseButton();
            syncLocalControls();
        }
    }

    async function toggleCamera() {
        const local = state.meeting.room?.localParticipant;
        if (!local) return;

        try {
            await local.setCameraEnabled(!local.isCameraEnabled);
        } catch (_) {
            toast("Could not use the camera.");
        }

        syncLocalControls();
    }

    async function toggleShare() {
        const local = state.meeting.room?.localParticipant;
        if (!local) return;

        if (!local.isScreenShareEnabled && !navigator.mediaDevices?.getDisplayMedia) {
            toast("Screen sharing is not supported in this browser.");
            return;
        }

        try {
            await local.setScreenShareEnabled(!local.isScreenShareEnabled);
        } catch (_) {
            /* cancelled by the user */
        }

        syncLocalControls();
    }

    function wireMeeting() {
        on($("meeting-btn"), "click", onMeetingButton);
        on($("meeting-hide-btn"), "click", () => hide($("meeting-modal")));
        on($("meeting-leave-btn"), "click", leaveMeeting);
        on($("meeting-mic-btn"), "click", toggleMic);
        on($("meeting-cam-btn"), "click", toggleCamera);
        on($("meeting-share-btn"), "click", toggleShare);
        on($("meeting-noise-btn"), "click", toggleNoise);
        syncNoiseButton();
        syncMeetingControls();
        updateMeetingButton();

        window.addEventListener("beforeunload", () => {
            try { state.meeting.room?.disconnect(); } catch (_) {}
        });
    }

    /* ------------------------------------------------------------------ */
    /* Wiring                                                             */
    /* ------------------------------------------------------------------ */

    function wireAuth() {
        on($("login-btn"), "click", () => submitAuth("login"));
        on($("create-btn"), "click", () => submitAuth("register"));
        on($("create-account-btn"), "click", showCreateForm);
        on($("back-to-login-btn"), "click", showLoginForm);

        [["login-username", "login-password"], ["login-password", "login-btn"],
         ["create-username", "create-password"], ["create-password", "create-btn"]
        ].forEach(([fromId, toId]) => {
            on($(fromId), "keydown", (event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                const target = $(toId);
                if (target?.tagName === "BUTTON") target.click(); else target?.focus();
            });
        });
    }

    function wireRoom() {
        const modal = $("room-modal");
        on(buttonByText(modal, "exit"), "click", () => logout());
        on(buttonByText(modal, "join room"), "click", joinRoom);
        on($("room-name-input"), "keydown", (event) => {
            if (event.key === "Enter") { event.preventDefault(); joinRoom(); }
        });
    }

    function wireHeader() {
        on(buttonByText(document.querySelector("header"), "quit"), "click", () => leaveRoom(true));

        on($("current-user-display"), "click", (event) => {
            event.stopPropagation();
            const menu = $("dropdown-menu");
            if (!menu) return;
            menu.classList.add("flex");
            menu.classList.toggle("hidden");
        });

        const menu = $("dropdown-menu");
        const items = menu ? [...menu.children].filter((node) => node.textContent.trim()) : [];

        items.forEach((item) => {
            const label = item.textContent.trim().toLowerCase();

            if (label.includes("notification")) {
                menuRefs.notifications = item;
                on(item, "click", openNotifications);
            }
            else if (label.includes("profile")) on(item, "click", openProfile);
            else if (label.includes("admin console")) {
                menuRefs.dashboard = item;
                on(item, "click", () => window.location.assign("/admin"));
            }
            else if (label.includes("admin")) on(item, "click", openAdmin);
            else if (label.includes("event")) {
                menuRefs.events = item;
                on(item, "click", openEvents);
            }
            else if (label.includes("log out")) on(item, "click", () => {
                hide(menu);
                logout();
            });
        });
    }

    function wireModals() {
        const closers = [
            ["notifications-modal", "notifications-modal"],
            ["profile-modal", "profile-modal"],
            ["admin-modal", "admin-modal"]
        ];

        closers.forEach(([modalId]) => {
            const modal = $(modalId);
            buttonsByText(modal, "✕").forEach((b) => on(b, "click", () => hide(modal)));
            buttonsByText(modal, "close").forEach((b) => on(b, "click", () => hide(modal)));
        });

        const profile = $("profile-modal");
        on(buttonByText(profile, "cancel"), "click", () => hide(profile));
        on(buttonByText(profile, "save changes"), "click", savePassword);

        on(buttonByText(profile, "take photo"), "click", () => openCamera("avatar"));
        on(buttonByText(profile, "upload photo"), "click", () => $("profile-avatar-input")?.click());
        on(buttonByText(profile, "remove"), "click", removeAvatar);
        on($("profile-avatar-input"), "change", handleAvatarFile);

        const note = [...profile.querySelectorAll("p")].find(
            (p) => p.textContent.includes("stored locally")
        );
        if (note) note.textContent = "Photos and animated GIFs (max 512 KB) are supported. Your avatar is stored on the server and visible to other users.";

        const report = $("report-modal");
        on(buttonByText(report, "cancel"), "click", closeReport);
        on(buttonByText(report, "submit report"), "click", submitReport);

        const admin = $("admin-modal");
        on(buttonByText(admin, "delete room"), "click", deleteCurrentRoom);

        const gif = $("gif-library-modal");
        buttonsByText(gif, "✕").forEach((b) => on(b, "click", closeGifLibrary));
        buttonsByText(gif, "close").forEach((b) => on(b, "click", closeGifLibrary));
        on($("gif-library-search"), "input", onGifSearchInput);

        const camera = $("camera-modal");
        buttonsByText(camera, "✕").forEach((b) => on(b, "click", closeCamera));
        on($("camera-photo-btn"), "click", () => setCameraMode("photo"));
        on($("camera-video-btn"), "click", () => setCameraMode("video"));
        on($("camera-action-btn"), "click", onCameraAction);

        document.addEventListener("keydown", (event) => {
            if (event.key !== "Escape") return;
            ["notifications-modal", "profile-modal", "admin-modal", "events-modal"].forEach((id) => hide($(id)));
            closeGifLibrary();
            closeReport();
            closeAttach();
            closeUploadMenu();
            hide($("dropdown-menu"));
            if (!$("camera-modal")?.classList.contains("hidden")) closeCamera();
        });
    }

    function wireComposer() {
        on($("send-btn"), "click", sendTypedMessage);

        const input = $("message-input");
        on(input, "keydown", (event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
                event.preventDefault();
                sendTypedMessage();
            }
        });
        on(input, "input", autoGrowInput);

        on($("gif-btn"), "click", openGifLibrary);
        on($("camera-btn"), "click", () => openCamera("message"));
        on($("record-btn"), "click", toggleVoiceRecording);

        on($("upload-btn"), "click", (event) => {
            event.stopPropagation();
            toggleUploadMenu();
        });

        const menu = $("upload-menu");
        on(menu?.querySelector(".upload-image-option"), "click", () => pickFile("image"));
        on(menu?.querySelector(".upload-video-option"), "click", () => pickFile("video"));

        on($("upload-input"), "change", handleUploadChange);
    }

    function wireGlobal() {
        document.addEventListener("click", (event) => {
            const menu = $("dropdown-menu");
            const container = $("user-dropdown-container");
            if (menu && !menu.classList.contains("hidden") && !container?.contains(event.target)) {
                hide(menu);
            }

            const upload = $("upload-menu");
            const wrapper = $("upload-wrapper");
            if (upload?.classList.contains("visible") && !wrapper?.contains(event.target)) {
                closeUploadMenu();
            }
        });

        window.addEventListener("beforeunload", () => {
            state.closingSocket = true;
            try { state.socket?.close(); } catch (_) {}
        });
    }

    /* ------------------------------------------------------------------ */
    /* Start                                                              */
    /* ------------------------------------------------------------------ */

    async function init() {
        show($("loading-screen"));

        let me = null;

        try {
            await loadCsrf();
            me = await api("/api/me");
        } catch (_) {
            me = null;
        }

        hide($("loading-screen"));

        if (me?.authenticated && !me.banned) {
            await onAuthenticated(me);
        } else if (me?.banned) {
            await logout(me.banMessage || "Your account is banned.");
        } else {
            showAuth();
        }
    }

    function start() {
        wireAuth();
        wireRoom();
        wireHeader();
        wireModals();
        wireComposer();
        wireAttach();
        wireMeeting();
        wireAdminTag();
        wireEvents();
        wireGlobal();
        init();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", start, { once: true });
    } else {
        start();
    }
})();
