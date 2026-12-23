import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { EventEmitter } from 'events';
import { createHash } from 'crypto';
import pkg from 'whatsapp-web.js';
const { Client, LocalAuth, MessageMedia } = pkg;
import { attachInboxListeners } from './inbox-events.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_WEB_VERSION = '2.3000.1040081378-alpha';
const DEFAULT_VERSION_MANIFEST_URL = 'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/versions.json';
const DEFAULT_VERSION_HTML_BASE_URL = 'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html';
const WEB_VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

let cachedWebVersion = null;
let cachedWebVersionAt = 0;

/**
 * Resuelve la ruta absoluta para almacenar sesiones de WhatsApp.
 * - En Docker: usa WWEBJS_DATA_PATH (ej. /app/.wwebjs_auth)
 * - Local: resuelve a apps/whatsapp-bot/.wwebjs_auth
 */
function sessionsPath() {
    return process.env.WWEBJS_DATA_PATH
        ? process.env.WWEBJS_DATA_PATH
        : path.resolve(__dirname, '..', '.wwebjs_auth');
}

/** Timeout helper: rechaza después de ms milisegundos */
function withTimeout(promise, ms, label = 'Operation') {
    return Promise.race([
        promise,
        new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
        ),
    ]);
}

function parsePositiveInt(value, fallback) {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function fetchJson(url, timeoutMs = 10000) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            signal: controller.signal,
            headers: { 'user-agent': 'motopartes-whatsapp-bot' },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
    } finally {
        clearTimeout(timeout);
    }
}

async function versionHtmlExists(version, baseUrl, timeoutMs = 8000) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(`${baseUrl}/${version}.html`, {
            method: 'HEAD',
            signal: controller.signal,
            headers: { 'user-agent': 'motopartes-whatsapp-bot' },
        });
        return res.ok;
    } finally {
        clearTimeout(timeout);
    }
}

async function resolveWebVersionOptions() {
    const mode = (process.env.WWEBJS_WEB_VERSION || 'auto').trim();
    const cacheType = (process.env.WWEBJS_WEB_VERSION_CACHE || 'remote').trim();

    if (cacheType === 'none' || mode === 'latest' || mode === 'none') {
        console.log('[WA Web] Using live WhatsApp Web (web version cache disabled).');
        return { webVersionCache: { type: 'none' } };
    }

    const baseUrl = (process.env.WWEBJS_VERSION_HTML_BASE_URL || DEFAULT_VERSION_HTML_BASE_URL).replace(/\/$/, '');
    const now = Date.now();

    let version = null;
    let usedCachedVersion = false;
    if (mode !== 'auto') {
        version = mode;
    } else if (cachedWebVersion && now - cachedWebVersionAt < WEB_VERSION_CACHE_TTL_MS) {
        version = cachedWebVersion;
        usedCachedVersion = true;
    } else {
        try {
            const manifestUrl = process.env.WWEBJS_VERSION_MANIFEST_URL || DEFAULT_VERSION_MANIFEST_URL;
            const manifest = await fetchJson(manifestUrl);
            // ponytail: filter expired versions — wa-version entries have an `expire` field.
            // Using an expired version's HTML produces QRs that the phone rejects ("No se pudo vincular").
            // Upgrade path: none needed, this is the correct approach per the manifest schema.
            const candidates = [
                manifest?.currentVersion,
                ...(Array.isArray(manifest?.versions)
                    ? manifest.versions
                        .filter(v => !v.expire || new Date(v.expire).getTime() > now)
                        .map(v => v?.version)
                        .reverse()
                    : []),
            ].filter(Boolean);

            for (const candidate of candidates) {
                if (await versionHtmlExists(candidate, baseUrl)) {
                    version = candidate;
                    break;
                }
            }
        } catch (err) {
            console.warn(`[WA Web] Could not resolve current archived version: ${err.message}`);
        }

        // ponytail: only use the hardcoded default if nothing better was found.
        // If even the default's HTML is gone from the archive, resolveWebVersionOptions
        // will fall through to the "unavailable" check below and use live WA Web.
        version ||= DEFAULT_WEB_VERSION;
        cachedWebVersion = version;
        cachedWebVersionAt = now;
    }

    if (!(await versionHtmlExists(version, baseUrl).catch(() => false))) {
        if (mode === 'auto' && usedCachedVersion) {
            cachedWebVersion = null;
            cachedWebVersionAt = 0;
            return resolveWebVersionOptions();
        }
        console.warn(`[WA Web] Archived version ${version} is unavailable. Falling back to live WhatsApp Web.`);
        return { webVersionCache: { type: 'none' } };
    }

    console.log(`[WA Web] Using archived WhatsApp Web version ${version}`);
    return {
        webVersion: version,
        webVersionCache: {
            type: 'remote',
            remotePath: `${baseUrl}/{version}.html`,
            strict: false,
        },
    };
}

class WhatsAppSession extends EventEmitter {
    constructor(mechanicId, prisma) {
        super();
        this.mechanicId = mechanicId;
        this.prisma = prisma;
        this.client = null;
        this.initializing = false; // mutex para evitar doble init
        this.isConnected = false;
        this.lastQr = null;
        this.phoneNumber = null;
        this._heartbeatInterval = null;
        this._terminalReasonEmitted = false;
        // Candado anti-duplicados de envío: clave -> { ts, promise }
        this._recentSends = new Map();
        // QR sin escanear: si nadie consulta la pantalla, se desactiva (ver _armQrWatch).
        this.idleReason = null;   // por qué quedó detenida: 'qr_idle' | 'qr_exhausted' | null
        this._lastWatchAt = Date.now();
        this._qrWatch = null;
    }

    // La pantalla de WhatsApp consulta /status y /qr cada pocos segundos: eso es
    // "alguien está mirando". Si deja de hacerlo con un QR visible, se desactiva.
    touch() { this._lastWatchAt = Date.now(); }

    _clearQrWatch() {
        if (this._qrWatch) { clearInterval(this._qrWatch); this._qrWatch = null; }
    }

    /**
     * Mientras haya un QR esperando ser escaneado, vigila que la pantalla siga
     * abierta. Si pasan WA_QR_IDLE_MS (60 s) sin consultas, se detiene la sesión,
     * se borran sus datos y NO se vuelve a generar ningún QR hasta que el usuario
     * pulse "Conectar" (antes quedaba en un bucle infinito de QR sin dueño).
     */
    _armQrWatch() {
        if (this._qrWatch) return;
        const idleMs = parsePositiveInt(process.env.WA_QR_IDLE_MS, 60000);
        this._qrWatch = setInterval(() => {
            if (!this.client || !this.lastQr) { this._clearQrWatch(); return; } // ya vinculó o se detuvo
            if (Date.now() - this._lastWatchAt > idleMs) {
                console.log(`💤 QR sin escanear y sin nadie mirando la pantalla (${Math.round(idleMs / 1000)} s) — se desactiva ${this.mechanicId}`);
                this._clearQrWatch();
                this.lastError = 'El código QR se desactivó porque nadie lo escaneó. Pulsa "Conectar WhatsApp" para generar uno nuevo.';
                void this._stopForRelink('qr_idle', true);
            }
        }, Math.min(15000, Math.max(100, Math.floor(idleMs / 4))));
        this._qrWatch.unref?.();
    }

    /**
     * Evita enviar dos veces el MISMO mensaje al MISMO número desde esta sesión
     * dentro de una ventana corta (por defecto 30 s). Los duplicados reales venían
     * de reintentos en cascada del frontend (send-message → send-for-order →
     * "cualquier sesión") y de automatizaciones que disparan el mismo aviso.
     * Un envío en curso se comparte (los duplicados esperan el mismo resultado);
     * si el primero FALLA, la clave se libera para poder reintentar.
     */
    _dedupeSend(type, formattedId, content, fn) {
        const windowMs = parsePositiveInt(process.env.WA_SEND_DEDUPE_MS, 30000);
        const key = createHash('sha1')
            .update(`${type}|${formattedId}|${content ?? ''}`)
            .digest('hex');
        const now = Date.now();

        for (const [k, v] of this._recentSends) {
            if (now - v.ts > windowMs) this._recentSends.delete(k);
        }

        const hit = this._recentSends.get(key);
        if (hit) {
            console.warn(`🛑 Envío duplicado ignorado (${type} → ${formattedId}, hace ${now - hit.ts}ms)`);
            return hit.promise.then((r) => ({ ...r, duplicate: true }));
        }

        const promise = fn();
        this._recentSends.set(key, { ts: now, promise });
        promise.catch(() => {
            if (this._recentSends.get(key)?.promise === promise) this._recentSends.delete(key);
        });
        return promise;
    }

    // client.sendMessage puede devolver undefined aunque el mensaje SÍ salió
    // (WhatsApp no deja releer el mensaje enviado a un LID). Nunca asumir `.id`.
    _sentMessageId(result) {
        return result?.id?._serialized ?? null;
    }

    async initialize() {
        // Mutex: si ya está inicializando o ya conectado, no hacer nada
        if (this.initializing) {
            console.log(`⚠️ Session ${this.mechanicId} already initializing, skipping.`);
            return;
        }
        if (this.client && this.isConnected) {
            console.log(`⚠️ Session ${this.mechanicId} already connected, skipping.`);
            return;
        }

        this.initializing = true;
        this.lastError = null;
        this.idleReason = null;
        this._lastWatchAt = Date.now();
        this._terminalReasonEmitted = false;
        console.log(`🔧 Initializing WhatsApp client for mechanic ${this.mechanicId}...`);

        // Detect Chrome binary
        let chromePath = process.env.PUPPETEER_EXECUTABLE_PATH || null;

        if (chromePath) {
            console.log(`🔍 Using env Chrome path: ${chromePath}`);
            try {
                fs.accessSync(chromePath, fs.constants.X_OK);
                console.log(`✅ Chrome binary exists and is executable`);
            } catch (e) {
                console.warn(`⚠️ Env Chrome path not found: ${chromePath}, letting Puppeteer use its default`);
                chromePath = null;
            }
        }

        // ponytail: Do NOT fall back to system /usr/bin/chromium. Debian's rolling
        // package is unpinned and v150 core-dumps (SIGTRAP) on launch. Puppeteer's
        // bundled Chrome-for-Testing (pinned, in /root/.cache/puppeteer) is stable.
        // Only override if PUPPETEER_EXECUTABLE_PATH is explicitly set in env.
        if (!chromePath) {
            console.log(`📦 Using Puppeteer bundled Chrome (no PUPPETEER_EXECUTABLE_PATH set)`);
        }

        const dataPath = sessionsPath();
        console.log(`📂 Session data path: ${dataPath}`);

        this._qrCount = 0; // Track QR regeneration attempts
        const qrMaxRetries = parsePositiveInt(process.env.WWEBJS_QR_MAX_RETRIES, 6);
        const authTimeoutMs = parsePositiveInt(process.env.WWEBJS_AUTH_TIMEOUT_MS, 180000);
        const initTimeoutMs = parsePositiveInt(process.env.WWEBJS_INIT_TIMEOUT_MS, authTimeoutMs + 30000);
        const webVersionOptions = await resolveWebVersionOptions();

        // Session data is preserved for persistence across deploys.
        // The Docker named volume (whatsapp_data) survives container rebuilds.
        // Cleanup only happens on explicit auth_failure events (see below).
        const sessionDir = path.join(dataPath, `session-${this.mechanicId}`);
        if (fs.existsSync(sessionDir)) {
            console.log(`📂 Found existing session data at: ${sessionDir} — reusing for persistence`);
            // Clean up stale Chromium lock files from previous container runs.
            // These prevent Puppeteer from launching after container restarts.
            // NOTE: SingletonLock is a symlink whose target is "hostname-pid"; when the
            // previous container dies the target becomes unreachable and fs.existsSync()
            // returns false for the broken symlink. We use fs.lstatSync (which does NOT
            // follow symlinks) + unconditional unlink to cover both cases.
            const lockFiles = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];
            for (const lockFile of lockFiles) {
                const lockPath = path.join(sessionDir, lockFile);
                try {
                    fs.lstatSync(lockPath); // throws if file/symlink is absent
                    fs.unlinkSync(lockPath);
                    console.log(`🔓 Removed stale Chrome lock: ${lockFile}`);
                } catch (e) {
                    if (e.code !== 'ENOENT') {
                        console.warn(`⚠️ Could not remove lock file ${lockFile}: ${e.message}`);
                    }
                }
            }
        } else {
            console.log(`📂 No existing session data — will need QR scan`);
        }

        try {
            console.log(`📱 Step 1: Creating Client instance...`);
            this.client = new Client({
                authStrategy: new LocalAuth({
                    clientId: String(this.mechanicId),
                    dataPath: dataPath,
                }),

                // Use an archived WhatsApp Web build when available. This avoids
                // WhatsApp's live A/B rollout breaking whatsapp-web.js mid-month,
                // while still auto-updating when archived builds rotate.
                ...webVersionOptions,

                // Give WhatsApp Web more time to load in Docker (default 30s is too short)
                authTimeoutMs,
                qrMaxRetries,
                // Si WhatsApp reporta CONFLICT (la sesion sigue abierta por la instancia
                // anterior, p. ej. justo despues de un deploy/reinicio) tomar el control
                // en vez de quedarse colgado en "authenticated" sin llegar a "ready".
                takeoverOnConflict: true,
                takeoverTimeoutMs: 0,
                // Bypass CSP to allow script injection
                bypassCSP: true,
                // CRITICAL: Override the outdated Chrome/101 default user agent.
                // WhatsApp Web refuses to serve its JS app to old Chrome versions (serves 1365-byte empty shell instead).
                userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',

                puppeteer: {
                    headless: 'new', // CRITICAL: 'new' mode is undetectable; old 'true' mode is blocked by WhatsApp
                    ...(chromePath ? { executablePath: chromePath } : {}),
                    timeout: authTimeoutMs,
                    protocolTimeout: initTimeoutMs,
                    defaultViewport: null,
                    args: [
                        '--no-sandbox',
                        '--disable-setuid-sandbox',
                        '--disable-dev-shm-usage',
                        '--disable-gpu',
                        '--disable-extensions',
                        '--disable-software-rasterizer',
                        '--disable-accelerated-2d-canvas',
                        '--no-first-run',
                        '--disable-background-timer-throttling',
                        '--disable-backgrounding-occluded-windows',
                        '--disable-renderer-backgrounding',
                        '--disable-features=Translate,BackForwardCache,MediaRouter,OptimizationHints',
                        '--window-size=1280,720',
                    ],
                },
            });
            console.log(`✅ Step 1 done: Client created`);

            // Sanity check
            if (!this.client || typeof this.client.on !== 'function') {
                throw new Error('Client instance is broken (missing .on)');
            }

            // QR Event - track regeneration count, bail out after N unscanned QRs.
            this.client.on('qr', (qr) => {
                this._qrCount++;
                console.log(`📱 QR generated for mechanic ${this.mechanicId} (attempt ${this._qrCount})`);
                this.lastQr = qr;
                this.isConnected = false;
                this.emit('qr', qr);
                this._armQrWatch();

                if (this._qrCount >= qrMaxRetries) {
                    console.error(`❌ Too many QR regenerations (${this._qrCount}) for ${this.mechanicId} — stopping to prevent runaway loop`);
                    this.lastError = 'El código QR expiró sin escanearse. Pulsa "Conectar WhatsApp" para generar uno nuevo.';
                    this.idleReason = 'qr_exhausted';
                    this.lastQr = null;
                    // Wipe the on-disk session folder. After several unscanned QRs the
                    // local LocalAuth state is invariably stale (auth tokens that
                    // no longer pair with anything on the WhatsApp side), and
                    // reusing it makes the next attempt regenerate QRs that the
                    // phone shows as "expired/invalid" without ever reaching the
                    // real pairing flow. Wiping forces a clean cold start.
                    void this._stopForRelink('qr_exhausted', true);
                }
            });

            this.client.on('loading_screen', (percent, message) => {
                console.log(`⏳ Loading WhatsApp Web ${percent}%: ${message || ''}`);
            });

            // Authenticated
            this.client.on('authenticated', () => {
                console.log(`🔑 Authenticated: mechanic ${this.mechanicId}`);
                this.lastQr = null;
                this._clearQrWatch();
                // Autenticada pero aún sin "ready": si se atasca, reiniciar sola.
                this._armReadyWatchdog('authenticated');
            });

            // Ready
            this.client.on('ready', () => {
                console.log(`✅ Ready: mechanic ${this.mechanicId}`);
                this._clearReadyWatchdog();
                this.isConnected = true;
                this._terminalReasonEmitted = false;
                this.lastReadyAt = new Date();
                this.lastQr = null;
                this.lastError = null;
                const info = this.client.info;
                this.phoneNumber = info?.wid?.user || null;
                this.pushname = info?.pushname || null;
                this.platform = info?.platform || 'Web';
                console.log(`📱 Connected as: ${this.pushname} (${this.phoneNumber}) on ${this.platform}`);
                this._watchLogout();
                this.emit('ready');

                // Start heartbeat
                this._startHeartbeat();
                this._startSocketWatch();
            });

            // Disconnected
            this.client.on('disconnected', (reason) => {
                if (this._terminalReasonEmitted) return;
                this._terminalReasonEmitted = true;
                console.log(`🔴 Disconnected: mechanic ${this.mechanicId} - ${reason}`);
                this.isConnected = false;
                this.lastQr = null;
                this._stopHeartbeat();

                // WhatsApp desvinculó el dispositivo. La librería borra la carpeta de sesión con
                // Chrome todavía abierto y pinta otro QR en ese mismo navegador: lo que se vincule
                // ahí queda sobre un perfil roto. Se descarta todo y "Conectar" arranca de cero.
                if (reason === 'LOGOUT') {
                    this.idleReason = 'logged_out';
                    this.lastError = 'WhatsApp cerró la sesión de este dispositivo. Pulsa "Conectar WhatsApp" para vincularlo de nuevo.';
                    this.emit('disconnected', reason);
                    void this._discardClient();
                    return;
                }

                // ponytail: wipe session dir on disconnect so next QR starts clean.
                // Stale tokens cause "intente más tarde" error on the phone.
                // Upgrade path: selective wipe only on token-related reasons.
                if (reason !== 'NAVIGATION') {
                    this._wipeSessionDir();
                }

                this.emit('disconnected', reason);

                // QR agotado por la libreria: queda en reposo hasta que el usuario pulse
                // "Conectar" (ya NO se regenera solo).
                if (reason === 'Max qrcode retries reached') {
                    this.idleReason = 'qr_exhausted';
                    this.lastError = 'El código QR expiró sin escanearse. Pulsa "Conectar WhatsApp" para generar uno nuevo.';
                }
            });

            // Auth failure - log detailed info and clean up stale session data
            this.client.on('auth_failure', async (msg) => {
                this.isConnected = false;
                this.lastError = `Error de autenticación: ${msg}. Intenta cerrar sesión y vincular de nuevo.`;
                this.lastQr = null;
                console.error(`❌ Auth failure for mechanic ${this.mechanicId}:`, msg);
                console.error(`   QR attempts before failure: ${this._qrCount}`);

                // Clean up stale session data to allow fresh pairing
                try {
                    const sessionDir = path.join(dataPath, `session-${this.mechanicId}`);
                    if (fs.existsSync(sessionDir)) {
                        console.log(`🗑️ Cleaning stale session data: ${sessionDir}`);
                        fs.rmSync(sessionDir, { recursive: true, force: true });
                    }
                } catch (cleanErr) {
                    console.error(`⚠️ Could not clean session data:`, cleanErr.message);
                }

                this.emit('disconnected', 'auth_failure');
            });

            // V2 bandeja: reenvia mensajes entrantes/salientes y acuses a la API (nunca debe romper la sesion).
            try {
                attachInboxListeners(this.client, this.mechanicId);
            } catch (e) {
                console.warn(`⚠️ No se pudieron enganchar los eventos de la bandeja: ${e.message}`);
            }

            console.log(`🚀 Step 2: Launching Puppeteer for mechanic ${this.mechanicId}...`);

            // Initialize with a hard timeout. If WhatsApp Web hangs, destroy the
            // browser and let SessionManager recreate the session cleanly.
            await Promise.race([
                this.client.initialize(),
                new Promise((_, reject) =>
                    setTimeout(() => reject(new Error(`client.initialize() timed out after ${initTimeoutMs}ms`)), initTimeoutMs)
                ),
            ]);
            console.log(`✅ Step 2 done: Client initialized for mechanic ${this.mechanicId}`);
            // Sesión restaurada que carga pero nunca llega a "ready" (se vio tras un
            // deploy: "Loading 100%" y silencio). Si hay QR pendiente no aplica.
            this._armReadyWatchdog('post-init');

        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err || 'Unknown error');
            const errStack = err instanceof Error ? err.stack : new Error().stack;
            console.error(`❌ Error initializing client for ${this.mechanicId}:`, errMsg);
            console.error('Full error object:', JSON.stringify(err, Object.getOwnPropertyNames(err || {}), 2));
            console.error(errStack);
            this.isConnected = false;
            this.lastQr = null;
            this.lastError = errMsg;
            this._stopHeartbeat();
            await this._destroyClientOnly(`initialize failed for ${this.mechanicId}`);
            this._cleanupSessionLocks();
            throw err;

        } finally {
            this.initializing = false; // siempre liberar el mutex
        }
    }

    async sendMessage(phone, message, opts = {}) {
        if (!this.isConnected || !this.client) {
            throw new Error(`Session ${this.mechanicId} not connected`);
        }
        this._assertSocketUp();

        // Format phone: ensure it has country code and @c.us
        // Un id de chat real (…@lid / …@c.us) se usa tal cual: no se vuelve a "adivinar" por teléfono.
        const directChatId = typeof opts.chatId === 'string' && /^\d+@(lid|c\.us)$/.test(opts.chatId) ? opts.chatId : null;
        const formatted = directChatId || this._formatPhone(phone);
        console.log(`📤 Sending message to ${formatted}...`);

        return this._dedupeSend('text', formatted, message, async () => {
            if (directChatId) {
                return this._sendAndConfirm(
                    directChatId,
                    () => this.client.sendMessage(directChatId, message),
                    { kind: 'text', body: message },
                    'text'
                );
            }
            // 1) Resolver el ID real (puede ser un @lid). Si la consulta en sí falla
            //    (error de la librería), seguimos con el ID formateado.
            let chatId = formatted;
            try {
                const numberId = await this._getNumberId(formatted.replace('@c.us', ''));
                if (!numberId) {
                    console.warn(`⚠️ Number ${formatted} is not registered on WhatsApp`);
                    throw new Error(`El número ${phone} no está registrado en WhatsApp`);
                }
                chatId = numberId._serialized;
                console.log(`✅ Number resolved: ${chatId}`);
            } catch (err) {
                if (err.message && err.message.includes('no está registrado')) throw err;
                console.warn(`⚠️ getNumberId failed, using formatted id: ${err.message}`);
            }

            // 2) UN solo envío. Si sendMessage no lanzó, el mensaje salió: aunque
            //    devuelva undefined NO se reintenta (antes se reenviaba por otra vía y
            //    el cliente recibía copias mientras la UI mostraba error).
            return this._sendAndConfirm(
                chatId,
                () => this.client.sendMessage(chatId, message),
                { kind: 'text', body: message },
                'text'
            );
        });
    }

    /**
     * ¿Aparece el mensaje saliente en el chat de WhatsApp Web? Un mensaje enviado
     * existe de inmediato en chat.msgs (ack 0 = pendiente). Si NO existe, la
     * librería devolvió undefined SIN enviar nada (p. ej. no pudo crear el chat de
     * un contacto nuevo resuelto como @lid) y reportarlo como éxito perdía el mensaje.
     * Devuelve { found, ack } o { found:false, error } si no se pudo consultar.
     */
    async _confirmSent(chatId, sinceSec, matcher, timeoutMs = 6000) {
        const deadline = Date.now() + timeoutMs;
        do {
            try {
                const r = await this.client.pupPage.evaluate(async (id, since, kind, body) => {
                    const wid = window.require('WAWebWidFactory').createWid(id);
                    const chat = window.require('WAWebCollections').Chat.get(wid);
                    if (!chat) return { chat: false, found: false };
                    const mine = chat.msgs.getModelsArray().filter((m) =>
                        (m.id ? m.id.fromMe : m.fromMe) &&
                        m.t >= since &&
                        (kind === 'text' ? String(m.body || '') === body : m.type !== 'chat')
                    );
                    const m = mine[mine.length - 1];
                    return m ? { chat: true, found: true, ack: m.ack } : { chat: true, found: false };
                }, chatId, sinceSec, matcher.kind, matcher.body || '');
                if (r.found) return r;
            } catch (e) {
                return { found: false, error: e.message };
            }
            await new Promise((res) => setTimeout(res, 500));
        } while (Date.now() < deadline);
        return { found: false };
    }

    /**
     * Envía y VERIFICA. Si el mensaje no aparece en el chat, NO salió, así que es
     * seguro reintentar una sola vez sin riesgo de duplicado. Si aun así no aparece,
     * se informa el error real en lugar de un falso éxito.
     */
    async _sendAndConfirm(chatId, doSend, matcher, label) {
        const sinceSec = Math.floor(Date.now() / 1000) - 2;
        let result = await doSend();
        let conf = await this._confirmSent(chatId, sinceSec, matcher, 6000);

        if (conf.error) {
            // No se pudo consultar el chat: no sabemos si salió. NO reintentar (podría duplicar).
            console.warn(`⚠️ [${label}] ${chatId}: no se pudo verificar el envío (${conf.error})`);
            return { success: true, messageId: this._sentMessageId(result), ack: null, unverified: true };
        }

        if (!conf.found) {
            console.warn(`⚠️ [${label}] ${chatId}: el mensaje NO aparece en el chat tras el envío (resultado=${result ? 'objeto' : 'undefined'}) — se reintenta UNA vez`);
            result = await doSend();
            conf = await this._confirmSent(chatId, sinceSec, matcher, 8000);
            if (conf.error) {
                console.warn(`⚠️ [${label}] ${chatId}: reintento sin verificar (${conf.error})`);
                return { success: true, messageId: this._sentMessageId(result), ack: null, unverified: true };
            }
            if (!conf.found) {
                console.error(`❌ [${label}] ${chatId}: WhatsApp no registró el mensaje ni tras el reintento`);
                throw new Error('WhatsApp no registró el mensaje (no se envió). Intenta de nuevo.');
            }
            console.log(`🔁 [${label}] ${chatId}: reintento OK (ack=${conf.ack})`);
        }

        this._trackAck(chatId, sinceSec, label);
        return { success: true, messageId: this._sentMessageId(result), ack: conf.ack };
    }

    /**
     * DIAGNÓSTICO (no cambia el envío): lee el chat dentro de WhatsApp Web y
     * devuelve los últimos mensajes con su ack (0=pendiente, 1=enviado al servidor,
     * 2=entregado, 3=leído). Sirve para saber si un envío "exitoso" realmente salió.
     */
    async recentMessages(phone, limit = 8) {
        if (!this.isConnected || !this.client) {
            throw new Error(`Session ${this.mechanicId} not connected`);
        }
        const formatted = this._formatPhone(phone);
        let chatId = formatted;
        try {
            const numberId = await this._getNumberId(formatted.replace('@c.us', ''));
            if (numberId) chatId = numberId._serialized;
        } catch { /* usar el id formateado */ }
        const data = await this.client.pupPage.evaluate(async (id, n) => {
            const wid = window.require('WAWebWidFactory').createWid(id);
            const chat = window.require('WAWebCollections').Chat.get(wid);
            if (!chat) return { chatExists: false };
            const msgs = chat.msgs.getModelsArray().slice(-n).map((m) => ({
                t: m.t,
                fromMe: !!(m.id ? m.id.fromMe : m.fromMe),
                type: m.type,
                ack: m.ack,
                body: String(m.body || m.caption || '').slice(0, 60),
            }));
            return { chatExists: true, total: chat.msgs.length, msgs };
        }, chatId, Math.min(Math.max(parseInt(limit, 10) || 8, 1), 50));
        return { phone: formatted, chatId, ...data };
    }

    // Registra en el log el ack real del último mensaje saliente (3 s, 10 s y 25 s
    // después del envío). No bloquea ni altera el resultado del envío.
    _trackAck(chatId, sinceSec, label) {
        (async () => {
            for (const wait of [3000, 7000, 15000]) {
                await new Promise((r) => setTimeout(r, wait));
                if (!this.client) return;
                try {
                    const r = await this.client.pupPage.evaluate(async (id, since) => {
                        const wid = window.require('WAWebWidFactory').createWid(id);
                        const chat = window.require('WAWebCollections').Chat.get(wid);
                        if (!chat) return { chat: false };
                        const out = chat.msgs.getModelsArray()
                            .filter((m) => (m.id ? m.id.fromMe : m.fromMe) && m.t >= since);
                        const m = out[out.length - 1];
                        return m ? { chat: true, found: true, ack: m.ack } : { chat: true, found: false };
                    }, chatId, sinceSec);
                    console.log(`📬 [${label}] ${chatId} → ${!r.chat ? 'CHAT NO EXISTE (no se envió)' : !r.found ? 'MENSAJE NO ENCONTRADO en el chat (no se envió)' : `ack=${r.ack}`}`);
                    if (r.found && r.ack >= 2) return;
                } catch (e) {
                    console.log(`📬 [${label}] ${chatId} → error leyendo ack: ${e.message}`);
                    return;
                }
            }
        })();
    }

    async sendMedia(phone, message, mediaUrl) {
        if (!this.isConnected || !this.client) {
            throw new Error(`Session ${this.mechanicId} not connected`);
        }
        this._assertSocketUp();

        // Soporta tanto URLs http(s) como data URLs base64 (evidencias del taller,
        // que viven en el cliente y no tienen URL pública). fromUrl no resuelve
        // data: en Node, así que construimos el MessageMedia manualmente.
        let media;
        const dataMatch = typeof mediaUrl === 'string' && mediaUrl.match(/^data:(.+?);base64,(.*)$/s);
        if (dataMatch) {
            const [, mimetype, base64Data] = dataMatch;
            const ext = (mimetype.split('/')[1] || 'jpg').split('+')[0];
            media = new MessageMedia(mimetype, base64Data, `evidencia.${ext}`);
        } else {
            media = await MessageMedia.fromUrl(mediaUrl, { unsafeMime: true });
        }

        // Resuelve el ID real de WhatsApp igual que sendMessage/sendDocument.
        // Sin esto, enviar media a un `digits@c.us` sin resolver falla con el
        // error "No LID"/wid en WhatsApp multi-device, y el fallo se reportaba
        // en la UI como "el bot no está activo" (engañoso: la sesión sí existe).
        const formatted = this._formatPhone(phone);
        console.log(`📤 Sending media to ${formatted}...`);
        const mediaKey = createHash('sha1').update(String(mediaUrl)).digest('hex');
        return this._dedupeSend('media', formatted, `${mediaKey}|${message || ''}`, async () => {
            const numberId = await this._getNumberId(formatted.replace('@c.us', ''));
            const chatId = numberId ? numberId._serialized : formatted;
            return this._sendAndConfirm(
                chatId,
                () => this.client.sendMessage(chatId, media, { caption: message || '' }),
                { kind: 'media' },
                'media'
            );
        });
    }

    /** Envía una NOTA DE VOZ (ogg/opus en base64) a un chat por su id real (…@lid / …@c.us). */
    async sendVoice(chatId, base64Data) {
        if (!this.isConnected || !this.client) {
            throw new Error(`Session ${this.mechanicId} not connected`);
        }
        this._assertSocketUp();
        if (!/^\d+@(lid|c\.us)$/.test(String(chatId || ''))) throw new Error('chatId inválido');
        const media = new MessageMedia('audio/ogg; codecs=opus', base64Data, 'voice.ogg');
        console.log(`🎤 Sending voice note to ${chatId}...`);
        const key = createHash('sha1').update(String(base64Data)).digest('hex');
        return this._dedupeSend('voice', chatId, key, async () => this._sendAndConfirm(
            chatId,
            () => this.client.sendMessage(chatId, media, { sendAudioAsVoice: true }),
            { kind: 'media' },
            'voice'
        ));
    }

    /**
     * Envía una foto, un video o un documento a un chat por su id real (…@lid / …@c.us), con pie de foto opcional.
     * `asDocument` manda cualquier archivo como documento (sin compresión de WhatsApp).
     */
    async sendFile(chatId, base64Data, { mimetype, filename, caption = '', asDocument = false } = {}) {
        if (!this.isConnected || !this.client) {
            throw new Error(`Session ${this.mechanicId} not connected`);
        }
        this._assertSocketUp();
        if (!/^\d+@(lid|c\.us)$/.test(String(chatId || ''))) throw new Error('chatId inválido');
        const media = new MessageMedia(mimetype || 'application/octet-stream', base64Data, filename || 'archivo');
        console.log(`📎 Sending file "${filename}" (${mimetype}) to ${chatId}...`);
        const key = createHash('sha1').update(String(base64Data)).digest('hex');
        return this._dedupeSend('file', chatId, `${key}|${caption}`, async () => this._sendAndConfirm(
            chatId,
            () => this.client.sendMessage(chatId, media, { caption: caption || undefined, sendMediaAsDocument: !!asDocument }),
            { kind: 'media' },
            'file'
        ));
    }

    /**
     * Foto de perfil de un contacto: { data (base64), mime } | { none: true } (sin foto o con foto oculta) | { error }.
     * Prueba la función de la librería y, si no sirve con la versión fija de WhatsApp Web, el módulo interno.
     */
    async getProfilePic(chatId) {
        if (!this.isConnected || !this.client) {
            throw new Error(`Session ${this.mechanicId} not connected`);
        }
        if (!/^\d+@(lid|c\.us)$/.test(String(chatId || ''))) throw new Error('chatId inválido');
        let url = null; let answered = false; const notes = [];
        const noPhoto = (e) => e && (e.name === 'ServerStatusCodeError' || /404|401|item-not-found|not-authorized/i.test(String(e.message || e)));
        try {
            url = await this.client.getProfilePicUrl(chatId);
            answered = true;
        } catch (e) {
            if (noPhoto(e)) answered = true; else notes.push(`lib: ${String(e.message || e).slice(0, 80)}`);
        }
        if (!url && !answered) {
            try {
                const r = await this.client.pupPage.evaluate(async (id) => {
                    const wid = window.require('WAWebWidFactory').createWid(id);
                    try {
                        const r = await window.require('WAWebContactProfilePicThumbBridge').requestProfilePicFromServer(wid);
                        return { url: (r && (r.eurl || r.img)) || null };
                    } catch (e) {
                        return { none: e && e.name === 'ServerStatusCodeError', err: String((e && e.message) || e).slice(0, 80) };
                    }
                }, chatId);
                if (r?.url) { url = r.url; answered = true; } else if (r?.none) answered = true; else notes.push(`store: ${r?.err}`);
            } catch (e) {
                notes.push(`evaluate: ${String(e.message || e).slice(0, 80)}`);
            }
        }
        if (!url) return answered ? { none: true } : { error: notes.join(' | ') || 'sin_respuesta' };
        const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
        if (!res.ok) return { error: `descarga ${res.status}` };
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length || buf.length > 2 * 1024 * 1024) return { none: true };
        return { data: buf.toString('base64'), mime: (res.headers.get('content-type') || 'image/jpeg').split(';')[0] };
    }

    async sendDocument(phone, message, base64Data, filename, mimetype) {
        if (!this.isConnected || !this.client) {
            throw new Error(`Session ${this.mechanicId} not connected`);
        }
        this._assertSocketUp();

        const media = new MessageMedia(
            mimetype || 'application/pdf',
            base64Data,
            filename || 'document.pdf'
        );
        const formatted = this._formatPhone(phone);
        console.log(`Sending document "${filename}" to ${formatted}...`);

        const docKey = createHash('sha1').update(String(base64Data)).digest('hex');
        return this._dedupeSend('document', formatted, `${docKey}|${filename || ''}|${message || ''}`, async () => {
            try {
                const numberId = await this._getNumberId(formatted.replace('@c.us', ''));
                const chatId = numberId ? numberId._serialized : formatted;
                return await this._sendAndConfirm(
                    chatId,
                    () => this.client.sendMessage(chatId, media, {
                        caption: message || '',
                        sendMediaAsDocument: true,
                    }),
                    { kind: 'media' },
                    'document'
                );
            } catch (err) {
                console.error(`Failed to send document: ${err.message}`);
                throw err;
            }
        });
    }

    /**
     * Cierra sesión de WhatsApp de forma real: envía señal de logout
     * al servidor de WA (desvincula el dispositivo) y luego destruye el cliente.
     * Esto borra la autenticación local para que no se reconecte automáticamente.
     */
    async logout() {
        this._stopHeartbeat();
        try {
            this.isConnected = false;
            if (this.client) {
                // client.logout() sends actual logout to WhatsApp servers
                // and clears local auth data so session can't auto-restore
                console.log(`🔓 Logging out WhatsApp session for ${this.mechanicId}...`);
                await withTimeout(
                    this.client.logout(),
                    15000,
                    `client.logout(${this.mechanicId})`
                );
                console.log(`✅ WhatsApp session logged out for ${this.mechanicId}`);
            }
        } catch (err) {
            console.error(`Error logging out client ${this.mechanicId}:`, err.message);
        } finally {
            // After logout, destroy the browser instance
            try {
                if (this.client) {
                    await withTimeout(
                        this.client.destroy(),
                        10000,
                        `client.destroy(${this.mechanicId}) after logout`
                    );
                }
            } catch (destroyErr) {
                console.error(`Error destroying after logout ${this.mechanicId}:`, destroyErr.message);
            }
            this.client = null;
            this.initializing = false;
            // Wipe the on-disk session folder. client.logout() promises to clear
            // local auth, but in practice it leaves a half-cleaned Default/ profile
            // whose stale tokens the WA server rejects on the next QR pairing —
            // the phone shows "no es posible conectarse" until 10 QRs expire and
            // the qr_exhausted handler wipes manually. Doing it here makes the
            // very next initialize() start from a guaranteed-clean state.
            this._wipeSessionDir();
        }
    }

    /**
     * Destruye el cliente de forma segura con timeout.
     * Si client.destroy() se queda colgado (init parcial, Chrome zombie),
     * el timeout de 15s lo fuerza a continuar.
     * SIEMPRE limpia referencias en finally.
     */
    async destroy() {
        this._stopHeartbeat();
        await this._destroyClientOnly(`client.destroy(${this.mechanicId})`);
    }

    _clearReadyWatchdog() {
        if (this._readyTimer) {
            clearTimeout(this._readyTimer);
            this._readyTimer = null;
        }
    }

    /**
     * Reloj de control: si la sesión no llega a "ready" en WA_READY_TIMEOUT_MS
     * (180 s por defecto; antes 60 s, que reiniciaba en bucle sesiones que sí iban a conectar) y NO está esperando que escaneen un QR, se destruye el cliente y se
     * emite 'disconnected' con motivo 'ready_timeout'; el SessionManager reinicia
     * la sesión con retroceso exponencial. No borra los datos de sesión.
     */
    _armReadyWatchdog(origin) {
        this._clearReadyWatchdog();
        const ms = parsePositiveInt(process.env.WA_READY_TIMEOUT_MS, 180000);
        this._readyTimer = setTimeout(() => {
            this._readyTimer = null;
            if (this.isConnected || this.lastQr || !this.client) return;
            console.warn(`⏱️ Session ${this.mechanicId} sin "ready" tras ${ms}ms (${origin}) — reiniciando…`);
            this.lastError = 'La sesión no terminó de conectar; reiniciando automáticamente…';
            void this._stopForRelink('ready_timeout', false);
        }, ms);
        this._readyTimer.unref?.();
    }

    /** Cierra el navegador, deja de escuchar al cliente viejo y borra su perfil. */
    async _discardClient() {
        this.client?.removeAllListeners();
        await this._destroyClientOnly(`client.destroy(${this.mechanicId}) after LOGOUT`);
        this._wipeSessionDir();
    }

    /**
     * Deja en el log por qué WhatsApp Web cerró la sesión (la librería solo dice "LOGOUT").
     * Solo observa; si algo falla no afecta a la sesión.
     */
    _watchLogout() {
        const page = this.client?.pupPage;
        if (!page || page.__mpLogoutWatched) return;
        page.__mpLogoutWatched = true;
        const note = (text) => console.warn(`🕵️ [logout] ${this.mechanicId} ${String(text).slice(0, 300)}`);
        page.on('console', (m) => { if (/log(ged)?[ _-]?out/i.test(m.text())) note(`página: ${m.text()}`); });
        page.on('framenavigated', (f) => { if (!f.parentFrame() && /logout/i.test(f.url())) note(`url: ${f.url()}`); });
        page.evaluate(() => {
            const { Cmd } = window.require('WAWebCmd');
            for (const ev of ['logout', 'logout_from_bridge']) {
                Cmd.on(ev, (...args) => console.warn(`[mp-logout] ${ev} ${JSON.stringify(args)}`));
            }
        }).catch((e) => note(`no se pudo observar: ${e.message}`));
    }

    async _destroyClientOnly(label = 'client.destroy') {
        this._clearReadyWatchdog();
        this._clearQrWatch();
        try {
            this.isConnected = false;
            if (this.client) {
                await withTimeout(
                    this.client.destroy(),
                    15000,
                    label
                );
            }
        } catch (err) {
            console.error(`Error destroying client ${this.mechanicId}:`, err.message);
        } finally {
            // SIEMPRE limpiar aunque destroy() falle o haga timeout
            this.client = null;
            this.initializing = false;
        }
    }

    async _stopForRelink(reason, wipeSessionDir = false) {
        if (this._terminalReasonEmitted) return;
        this._terminalReasonEmitted = true;
        if (String(reason).startsWith('qr_')) this.idleReason = reason;
        this.isConnected = false;
        this.lastQr = null;
        this._stopHeartbeat();
        await this._destroyClientOnly(`client.destroy(${this.mechanicId}) after ${reason}`);
        if (wipeSessionDir) this._wipeSessionDir();
        this.emit('disconnected', reason);
    }

    _formatPhone(phone) {
        // Remove all non-digits
        let digits = phone.replace(/\D/g, '');

        // Remove leading 0
        if (digits.startsWith('0')) digits = digits.substring(1);

        // Add Mexico country code (52) if not present
        if (!digits.startsWith('52') && digits.length === 10) {
            digits = '52' + digits;
        }

        // Remove extra 1 after 52 (52-1-xxx → 52-xxx)
        if (digits.startsWith('521') && digits.length === 13) {
            digits = '52' + digits.substring(3);
        }

        return digits + '@c.us';
    }

    _startHeartbeat() {
        this._stopHeartbeat();
        this._heartbeatInterval = setInterval(async () => {
            if (this.isConnected) {
                try {
                    await this.prisma.whatsappSession.update({
                        where: { mechanic_id: this.mechanicId },
                        data: { last_heartbeat: new Date() }
                    });
                } catch (err) {
                    // ignore
                }
            }
        }, 60000); // every minute
    }

    _stopHeartbeat() {
        if (this._heartbeatInterval) {
            clearInterval(this._heartbeatInterval);
            this._heartbeatInterval = null;
        }
        this._stopSocketWatch();
    }

    /**
     * Estado REAL del enlace con los servidores de WhatsApp ('CONNECTED', 'OPENING', 'TIMEOUT'…),
     * o 'PAGE_UNRESPONSIVE' si la página no contesta. "ready" solo ocurre al arrancar: si después se
     * cae el socket (p. ej. el 2026-12-18, sin DNS en el servidor) la librería no avisa y la sesión
     * seguía "conectada" 5 días mientras cada envío se colgaba.
     */
    async _socketState() {
        try {
            return await withTimeout(
                this.client.pupPage.evaluate(() => window.require('WAWebSocketModel').Socket.state),
                10000,
                'socket state'
            );
        } catch {
            return 'PAGE_UNRESPONSIVE';
        }
    }

    /**
     * Cada WA_SOCKET_CHECK_MS (30 s) mira el socket. Mientras no esté CONNECTED los envíos fallan
     * al instante (la API los deja en su cola de reintentos) en vez de colgarse minutos; si sigue
     * así WA_SOCKET_STUCK_MS (4 min) se reinicia el navegador con la misma sesión (sin QR).
     */
    _startSocketWatch() {
        this._stopSocketWatch();
        const everyMs = parsePositiveInt(process.env.WA_SOCKET_CHECK_MS, 30000);
        const stuckMs = parsePositiveInt(process.env.WA_SOCKET_STUCK_MS, 240000);
        this.socketState = 'CONNECTED';
        this._socketBadSince = null;
        this._socketWatch = setInterval(async () => {
            if (!this.client || !this.isConnected || this._socketChecking) return;
            this._socketChecking = true;
            try {
                const state = await this._socketState();
                if (!this._socketWatch) return; // se detuvo mientras esperábamos
                const prev = this.socketState;
                this.socketState = state;
                if (state === 'CONNECTED') {
                    if (this._socketBadSince) {
                        console.log(`🟢 [socket] ${this.mechanicId} reconectado tras ${Math.round((Date.now() - this._socketBadSince) / 1000)} s`);
                    }
                    this._socketBadSince = null;
                    return;
                }
                if (!this._socketBadSince) this._socketBadSince = Date.now();
                const badMs = Date.now() - this._socketBadSince;
                if (state !== prev) console.warn(`🟠 [socket] ${this.mechanicId} sin enlace con WhatsApp: ${state}`);
                if (badMs >= stuckMs) {
                    console.error(`🔴 [socket] ${this.mechanicId} lleva ${Math.round(badMs / 1000)} s en ${state} — reiniciando el navegador (misma sesión)`);
                    this.lastError = 'Se perdió el enlace con WhatsApp; reconectando automáticamente…';
                    void this._stopForRelink('socket_stuck', false);
                }
            } finally {
                this._socketChecking = false;
            }
        }, everyMs);
        this._socketWatch.unref?.();
    }

    _stopSocketWatch() {
        if (this._socketWatch) {
            clearInterval(this._socketWatch);
            this._socketWatch = null;
        }
    }

    /** getNumberId con límite: sin él, con el socket caído cada envío esperaba 3.5 min (protocolTimeout). */
    _getNumberId(number) {
        return withTimeout(this.client.getNumberId(number), parsePositiveInt(process.env.WA_NUMBER_LOOKUP_TIMEOUT_MS, 20000), 'getNumberId');
    }

    /** Falla de inmediato (503) si WhatsApp no tiene enlace; ver _startSocketWatch. */
    _assertSocketUp() {
        if (this.socketState && this.socketState !== 'CONNECTED') {
            const err = new Error(`WhatsApp sin enlace con el servidor (${this.socketState}); se reintentará`);
            err.code = 'WA_SOCKET_DOWN';
            throw err;
        }
    }

    _cleanupSessionLocks() {
        const dir = path.join(sessionsPath(), `session-${this.mechanicId}`);
        const lockFiles = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];
        for (const lockFile of lockFiles) {
            const lockPath = path.join(dir, lockFile);
            try {
                fs.lstatSync(lockPath);
                fs.unlinkSync(lockPath);
                console.log(`🔓 Removed Chrome lock after failure: ${lockFile}`);
            } catch (err) {
                if (err.code !== 'ENOENT') {
                    console.warn(`⚠️ Could not remove Chrome lock ${lockFile}: ${err.message}`);
                }
            }
        }
    }

    /**
     * Recursively delete the LocalAuth folder for this mechanicId. Used when
     * we know the on-disk session is unrecoverable (qr_exhausted, auth_failure,
     * explicit logout). Safe to call when the folder is missing.
     */
    _wipeSessionDir() {
        try {
            const dir = path.join(sessionsPath(), `session-${this.mechanicId}`);
            if (fs.existsSync(dir)) {
                fs.rmSync(dir, { recursive: true, force: true });
                console.log(`🗑️ Wiped session dir: ${dir}`);
            }
        } catch (err) {
            console.warn(`⚠️ Could not wipe session dir for ${this.mechanicId}: ${err.message}`);
        }
    }
}

export default WhatsAppSession;
