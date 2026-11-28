import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';

export const RTL_MARK = '\u200F';
const MAX_CACHE_ENTRIES = 120;
const MAX_LOG_LINES = 200;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

export function formatRtl(text) {
    return text ? `${RTL_MARK}${text}` : '';
}

export function getDateKey(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

export function sanitizeFontFamily(family) {
    const cleaned = (family || 'Vazirmatn').replace(/["'\\;{}]/g, '').trim();
    return cleaned || 'Vazirmatn';
}

export function colorToRgba(color, alpha) {
    const c = (color || '').trim();
    const hex6 = /^#([0-9a-f]{6})$/i.exec(c);
    if (hex6) {
        const n = parseInt(hex6[1], 16);
        return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
    }
    const hex3 = /^#([0-9a-f]{3})$/i.exec(c);
    if (hex3) {
        const [r, g, b] = hex3[1].split('').map(ch => parseInt(ch + ch, 16));
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
    const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(c);
    if (rgb)
        return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})`;
    return `rgba(28, 28, 32, ${alpha})`;
}

export function getCacheDir() {
    const dir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'negah@linux']);
    GLib.mkdir_with_parents(dir, 0o755);
    return dir;
}

export function getCacheFilePath() {
    return GLib.build_filenamev([getCacheDir(), 'events-cache.json']);
}

export function getLogFilePath() {
    return GLib.build_filenamev([getCacheDir(), 'debug.log']);
}

export function appendDebugLog(level, message) {
    const line = `[${new Date().toISOString()}] [${level}] ${message}`;

    if (level === 'ERROR' || level === 'WARN')
        console.warn(`[Negah] ${message}`);
    else
        console.log(`[Negah] ${message}`);

    try {
        const logPath = getLogFilePath();
        let lines = [];
        if (GLib.file_test(logPath, GLib.FileTest.EXISTS)) {
            const [ok, bytes] = GLib.file_get_contents(logPath);
            if (ok) {
                lines = decoder.decode(bytes)
                    .split('\n')
                    .filter(Boolean);
            }
        }
        lines.push(line);
        if (lines.length > MAX_LOG_LINES)
            lines = lines.slice(lines.length - MAX_LOG_LINES);

        GLib.file_set_contents(logPath, encoder.encode(`${lines.join('\n')}\n`));
    } catch (err) {
        console.warn(`[Negah] Could not write debug log: ${err.message}`);
    }
}

export function readDebugLog() {
    try {
        const logPath = getLogFilePath();
        if (!GLib.file_test(logPath, GLib.FileTest.EXISTS))
            return 'No errors logged yet.';
        const [ok, bytes] = GLib.file_get_contents(logPath);
        if (!ok)
            return 'Could not read debug log.';
        const text = decoder.decode(bytes).trim();
        return text || 'No errors logged yet.';
    } catch (err) {
        return `Error reading debug log: ${err.message}`;
    }
}

export function clearDebugLog() {
    try {
        GLib.file_set_contents(getLogFilePath(), encoder.encode(''));
    } catch (err) {
        console.warn(`[Negah] Could not clear debug log: ${err.message}`);
    }
}

function loadCacheMap() {
    try {
        const cachePath = getCacheFilePath();
        if (!GLib.file_test(cachePath, GLib.FileTest.EXISTS))
            return {};
        const [ok, bytes] = GLib.file_get_contents(cachePath);
        if (!ok)
            return {};
        const parsed = JSON.parse(decoder.decode(bytes));
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (err) {
        appendDebugLog('WARN', `Cache file unreadable, starting fresh: ${err.message}`);
        return {};
    }
}

function saveCacheMap(map) {
    try {
        const keys = Object.keys(map).sort();
        if (keys.length > MAX_CACHE_ENTRIES) {
            const excess = keys.slice(0, keys.length - MAX_CACHE_ENTRIES);
            for (const k of excess)
                delete map[k];
        }
        const json = JSON.stringify(map, null, 2);
        GLib.file_set_contents(getCacheFilePath(), encoder.encode(json));
    } catch (err) {
        appendDebugLog('WARN', `Could not save cache file: ${err.message}`);
    }
}

export function readCachedEvents(dateKey) {
    const map = loadCacheMap();
    const entry = map[dateKey];
    if (!entry || !Array.isArray(entry.events))
        return null;
    return {
        isHoliday: Boolean(entry.isHoliday),
        events: entry.events,
        fetchedAt: entry.fetchedAt || null,
    };
}

export function writeCachedEvents(dateKey, isHoliday, events) {
    const map = loadCacheMap();
    map[dateKey] = {
        isHoliday: Boolean(isHoliday),
        events: Array.isArray(events) ? events : [],
        fetchedAt: new Date().toISOString(),
    };
    saveCacheMap(map);
}

function safeFormat(date, locales, options, fallback = '') {
    for (const locale of locales) {
        try {
            return new Intl.DateTimeFormat(locale, options).format(date);
        } catch {
            // Try next fallback locale
        }
    }
    return fallback;
}

export function getCalendarStrings(date, qamariOffset = 0, persianDigits = true) {
    const numSuffix = persianDigits ? '' : '-nu-latn';

    const jalaliLocales = [`fa-IR-u-ca-persian${numSuffix}`];
    const jalaliFull = safeFormat(
        date,
        jalaliLocales,
        {weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'}
    );
    const jalaliNum = safeFormat(
        date,
        jalaliLocales,
        {year: 'numeric', month: '2-digit', day: '2-digit'}
    );

    const qamariDate = new Date(date.getTime());
    if (qamariOffset !== 0)
        qamariDate.setDate(qamariDate.getDate() + qamariOffset);

    const qamariLocales = [
        `fa-IR-u-ca-islamic-umalqura${numSuffix}`,
        `fa-IR-u-ca-islamic-civil${numSuffix}`,
        `fa-IR-u-ca-islamic${numSuffix}`,
    ];
    const qamariFull = safeFormat(
        qamariDate,
        qamariLocales,
        {day: 'numeric', month: 'long', year: 'numeric'}
    );
    const qamariNum = safeFormat(
        qamariDate,
        qamariLocales,
        {year: 'numeric', month: '2-digit', day: '2-digit'}
    );

    const gregorianFull = safeFormat(
        date,
        ['en-US'],
        {weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'}
    );
    const gregorianNum = getDateKey(date);

    return {
        jalaliFull,
        jalaliNum,
        qamariFull,
        qamariNum,
        gregorianFull,
        gregorianNum,
    };
}

export function fetchEventsForDate(session, date, cancellable, onDone) {
    const dateKey = getDateKey(date);
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    const url = `https://holidayapi.ir/gregorian/${y}/${m}/${d}`;
    const message = Soup.Message.new('GET', url);

    session.send_and_read_async(
        message,
        GLib.PRIORITY_DEFAULT,
        cancellable,
        (sess, res) => {
            try {
                const bytes = sess.send_and_read_finish(res);
                const status = message.get_status();
                const reason = message.get_reason_phrase() || 'Unknown HTTP status';

                if (status !== Soup.Status.OK || !bytes) {
                    const detail = `HTTP ${status} (${reason}) from ${url}`;
                    appendDebugLog('ERROR', `time.ir mirror fetch failed for ${dateKey}: ${detail}`);
                    onDone({ok: false, cancelled: false, errorReason: detail});
                    return;
                }

                const raw = decoder.decode(bytes.get_data());
                let data;
                try {
                    data = JSON.parse(raw);
                } catch (parseErr) {
                    const snippet = raw.replace(/\s+/g, ' ').slice(0, 120);
                    const detail = `Invalid JSON (${parseErr.message}) from ${url} — body: "${snippet}"`;
                    appendDebugLog('ERROR', `time.ir mirror parse failed for ${dateKey}: ${detail}`);
                    onDone({ok: false, cancelled: false, errorReason: detail});
                    return;
                }

                const isHoliday = Boolean(data.is_holiday);
                const events = Array.isArray(data.events) ? data.events : [];
                writeCachedEvents(dateKey, isHoliday, events);

                onDone({
                    ok: true,
                    cancelled: false,
                    isHoliday,
                    events,
                    fetchedAt: new Date().toISOString(),
                });
            } catch (err) {
                if (err.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                    onDone({ok: false, cancelled: true, errorReason: null});
                    return;
                }

                const domain = err.domain ? GLib.quark_to_string(err.domain) : 'JS';
                const code = err.code ?? 'n/a';
                const detail = `${domain} (code ${code}): ${err.message} [${url}]`;
                appendDebugLog('ERROR', `time.ir mirror unreachable for ${dateKey}: ${detail}`);
                onDone({ok: false, cancelled: false, errorReason: detail});
            }
        }
    );
}
