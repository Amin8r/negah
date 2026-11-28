import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';

export const RTL_MARK = '\u200F';
export const LRI = '\u2066';
export const PDI = '\u2069';
export const CACHE_RANGE_DAYS = 10;

const MAX_LOG_LINES = 200;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

export function formatRtl(text) {
    return text ? `${RTL_MARK}${text}` : '';
}

export function isolateLtr(text) {
    return text ? `${LRI}${text}${PDI}` : '';
}

export function getDateKey(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function parseDateKeyLocal(dateKey) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey || '');
    if (!match)
        return null;
    return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

export function isWithinCacheWindow(dateKey, referenceDate = new Date()) {
    const target = parseDateKeyLocal(dateKey);
    if (!target)
        return false;

    const today = new Date(
        referenceDate.getFullYear(),
        referenceDate.getMonth(),
        referenceDate.getDate()
    );
    const diffDays = Math.round((target.getTime() - today.getTime()) / MS_PER_DAY);
    return Math.abs(diffDays) <= CACHE_RANGE_DAYS;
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

function pruneCacheMap(map, referenceDate = new Date()) {
    let changed = false;
    for (const key of Object.keys(map)) {
        if (!isWithinCacheWindow(key, referenceDate)) {
            delete map[key];
            changed = true;
        }
    }
    return changed;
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
        pruneCacheMap(map);
        const json = JSON.stringify(map, null, 2);
        GLib.file_set_contents(getCacheFilePath(), encoder.encode(json));
    } catch (err) {
        appendDebugLog('WARN', `Could not save cache file: ${err.message}`);
    }
}

export function readCachedEvents(dateKey) {
    if (!isWithinCacheWindow(dateKey))
        return null;

    const map = loadCacheMap();
    if (pruneCacheMap(map))
        saveCacheMap(map);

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
    pruneCacheMap(map);

    if (isWithinCacheWindow(dateKey)) {
        map[dateKey] = {
            isHoliday: Boolean(isHoliday),
            events: Array.isArray(events) ? events : [],
            fetchedAt: new Date().toISOString(),
        };
    }

    saveCacheMap(map);
}

function extractParts(date, locales, options) {
    for (const locale of locales) {
        try {
            const parts = new Intl.DateTimeFormat(locale, options).formatToParts(date);
            const result = {};
            for (const part of parts) {
                if (part.type !== 'literal' && !result[part.type])
                    result[part.type] = part.value;
            }
            if (Object.keys(result).length > 0)
                return result;
        } catch {
            // Try next fallback locale
        }
    }
    return {};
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

    const weekday = safeFormat(
        date,
        ['fa-IR-u-ca-persian', 'fa-IR'],
        {weekday: 'long'}
    );

    // Solar Hijri (Jalali)
    const jalaliLocales = [`fa-IR-u-ca-persian${numSuffix}`];
    const jParts = extractParts(date, jalaliLocales, {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    });
    const jalaliDay = safeFormat(date, jalaliLocales, {day: 'numeric'});
    const jalaliMonth = safeFormat(date, ['fa-IR-u-ca-persian'], {month: 'long'});
    const jalaliNum = jParts.year && jParts.month && jParts.day
        ? `${jParts.year}/${jParts.month}/${jParts.day}`
        : safeFormat(date, jalaliLocales, {year: 'numeric', month: '2-digit', day: '2-digit'});
    const jalaliFull = `${weekday} ${jalaliDay} ${jalaliMonth} ${jParts.year || ''}`.trim();

    // Lunar Hijri (Qamari)
    const qamariDate = new Date(date.getTime());
    if (qamariOffset !== 0)
        qamariDate.setDate(qamariDate.getDate() + qamariOffset);

    const qamariLocales = [
        `fa-IR-u-ca-islamic-umalqura${numSuffix}`,
        `fa-IR-u-ca-islamic-civil${numSuffix}`,
        `fa-IR-u-ca-islamic${numSuffix}`,
    ];
    const qParts = extractParts(qamariDate, qamariLocales, {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    });
    const qamariDay = safeFormat(qamariDate, qamariLocales, {day: 'numeric'});
    const qamariMonth = safeFormat(
        qamariDate,
        ['fa-IR-u-ca-islamic-umalqura', 'fa-IR-u-ca-islamic-civil', 'fa-IR-u-ca-islamic'],
        {month: 'long'}
    );
    const qamariNum = qParts.year && qParts.month && qParts.day
        ? `${qParts.year}/${qParts.month}/${qParts.day}`
        : safeFormat(qamariDate, qamariLocales, {year: 'numeric', month: '2-digit', day: '2-digit'});
    const qamariFull = `${qamariDay} ${qamariMonth} ${qParts.year || ''}`.trim();

    // Gregorian
    const gregNumLocales = persianDigits
        ? ['fa-IR-u-ca-gregory']
        : ['en-US'];
    const gParts = extractParts(date, gregNumLocales, {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    });
    const gregorianMonthFa = safeFormat(date, ['fa-IR-u-ca-gregory'], {month: 'long'});
    const gregorianMonthEn = safeFormat(date, ['en-US'], {month: 'long'});
    const gregorianNum = gParts.year && gParts.month && gParts.day
        ? `${gParts.year}/${gParts.month}/${gParts.day}`
        : getDateKey(date).replace(/-/g, '/');
    const gregorianFull = safeFormat(
        date,
        ['en-US'],
        {weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'}
    );

    return {
        weekday,
        jalaliDay,
        jalaliMonth,
        jalaliNum,
        jalaliFull,
        qamariDay,
        qamariMonth,
        qamariNum,
        qamariFull,
        gregorianMonth: persianDigits ? gregorianMonthFa : gregorianMonthEn,
        gregorianMonthFa,
        gregorianMonthEn,
        gregorianNum,
        gregorianFull,
    };
}

export function formatEventText(ev, showExtra = true) {
    const desc = (ev.description || '').trim();
    if (!desc)
        return '';
    const extra = showExtra ? (ev.additional_description || '').trim() : '';
    if (!extra)
        return `• ${desc}`;
    return `• ${desc} (${isolateLtr(extra)})`;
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
                    cachedToDisk: isWithinCacheWindow(dateKey),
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