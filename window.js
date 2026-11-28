#!/usr/bin/env -S gjs -m

import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango';
import Soup from 'gi://Soup?version=3.0';

import {
    appendDebugLog,
    clearDebugLog,
    colorToRgba,
    fetchEventsForDate,
    formatEventText,
    formatRtl,
    getCalendarStrings,
    getDateKey,
    getLogFilePath,
    isolateLtr,
    isWithinCacheWindow,
    readCachedEvents,
    readDebugLog,
    sanitizeFontFamily,
} from './calendarData.js';

const FETCH_DEBOUNCE_MS = 1000;

function loadExtensionSettings() {
    const extDir = Gio.File.new_for_uri(import.meta.url).get_parent().get_path();
    const schemaDir = GLib.build_filenamev([extDir, 'schemas']);
    const defaultSource = Gio.SettingsSchemaSource.get_default();
    const source = Gio.SettingsSchemaSource.new_from_directory(
        schemaDir,
        defaultSource,
        false
    );
    const schema = source.lookup('org.gnome.shell.extensions.negah', true);
    if (!schema)
        throw new Error(`Could not find compiled schema in ${schemaDir}`);
    return new Gio.Settings({settings_schema: schema});
}

class NegahInteractiveWindow {
    constructor(app) {
        this._app = app;
        this._settings = loadExtensionSettings();
        this._session = new Soup.Session({timeout: 10});
        this._cancellable = null;
        this._debounceTimeoutId = 0;
        this._currentDate = new Date();
        // In-memory cache for dates visited outside the ±10-day disk window during this session
        this._memoryCache = new Map();

        this._state = {
            status: 'idle', // 'idle' | 'waiting' | 'loading' | 'ok' | 'error'
            isHoliday: false,
            events: [],
            fromCache: false,
            refreshError: null,
            errorReason: null,
        };

        this._cssProvider = new Gtk.CssProvider();
        Gtk.StyleContext.add_provider_for_display(
            Gdk.Display.get_default(),
            this._cssProvider,
            Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
        );

        this._buildWindow();
        this._applyThemeAndCss();
        this._loadDate(this._currentDate, false, true);

        this._settingsChangedId = this._settings.connect('changed', () => {
            this._applyThemeAndCss();
            this._render();
        });

        this.window.connect('close-request', () => {
            this._cleanup();
            return false;
        });
    }

    _cancelPendingFetch() {
        if (this._debounceTimeoutId) {
            GLib.Source.remove(this._debounceTimeoutId);
            this._debounceTimeoutId = 0;
        }
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
    }

    _cleanup() {
        this._cancelPendingFetch();
        if (this._settingsChangedId && this._settings) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = 0;
        }
        if (this._session) {
            this._session.abort();
            this._session = null;
        }
    }

    _buildWindow() {
        this.window = new Adw.ApplicationWindow({
            application: this._app,
            title: 'نگاه — Negah',
            default_width: 440,
            default_height: 560,
        });
        this.window.add_css_class('negah-win-root');

        // Keyboard shortcuts: Escape closes, F5 refreshes, Arrows navigate days, Home jumps to today
        const keyController = new Gtk.EventControllerKey();
        keyController.connect('key-pressed', (_ctrl, keyval) => {
            if (keyval === Gdk.KEY_Escape) {
                this.window.close();
                return true;
            }
            if (keyval === Gdk.KEY_F5) {
                this._loadDate(this._currentDate, true, true);
                return true;
            }
            if (keyval === Gdk.KEY_Right) {
                this._shiftDay(-1);
                return true;
            }
            if (keyval === Gdk.KEY_Left) {
                this._shiftDay(1);
                return true;
            }
            if (keyval === Gdk.KEY_Home) {
                this._loadDate(new Date(), false, false);
                return true;
            }
            return false;
        });
        this.window.add_controller(keyController);

        const headerBar = new Adw.HeaderBar({
            title_widget: new Adw.WindowTitle({
                title: 'نگاه',
                subtitle: 'تقویم خورشیدی، قمری و میلادی',
            }),
        });

        const refreshBtn = new Gtk.Button({
            icon_name: 'view-refresh-symbolic',
            tooltip_text: 'بروزرسانی مناسبت‌ها (F5)',
        });
        refreshBtn.connect('clicked', () => this._loadDate(this._currentDate, true, true));
        headerBar.pack_start(refreshBtn);

        const logToggleBtn = new Gtk.ToggleButton({
            icon_name: 'utilities-terminal-symbolic',
            tooltip_text: 'گزارش خطا (Debug Log)',
        });
        headerBar.pack_end(logToggleBtn);

        const prefsBtn = new Gtk.Button({
            icon_name: 'emblem-system-symbolic',
            tooltip_text: 'تنظیمات نگاه',
        });
        prefsBtn.connect('clicked', () => {
            try {
                Gio.Subprocess.new(
                    ['gnome-extensions', 'prefs', 'negah@linux'],
                    Gio.SubprocessFlags.NONE
                );
            } catch (err) {
                appendDebugLog('ERROR', `Could not open preferences: ${err.message}`);
            }
        });
        headerBar.pack_end(prefsBtn);

        // Segmented RTL navigation bar: روز قبل (right) | امروز (center) | روز بعد (left)
        const navBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            homogeneous: true,
            margin_top: 10,
            margin_bottom: 4,
            margin_start: 18,
            margin_end: 18,
            css_classes: ['linked', 'negah-nav-group'],
        });

        const prevBtn = new Gtk.Button({
            label: 'روز قبل',
            tooltip_text: 'روز قبل (کلید جهت راست)',
        });
        prevBtn.connect('clicked', () => this._shiftDay(-1));

        const todayBtn = new Gtk.Button({
            label: 'امروز',
            tooltip_text: 'بازگشت به امروز (Home)',
        });
        todayBtn.add_css_class('suggested-action');
        todayBtn.connect('clicked', () => this._loadDate(new Date(), false, false));

        const nextBtn = new Gtk.Button({
            label: 'روز بعد',
            tooltip_text: 'روز بعد (کلید جهت چپ)',
        });
        nextBtn.connect('clicked', () => this._shiftDay(1));

        navBox.append(prevBtn);
        navBox.append(todayBtn);
        navBox.append(nextBtn);

        // Scrollable main content
        this._contentBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 12,
            margin_top: 10,
            margin_bottom: 18,
            margin_start: 18,
            margin_end: 18,
        });

        const scrolled = new Gtk.ScrolledWindow({
            hscrollbar_policy: Gtk.PolicyType.NEVER,
            vscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
            vexpand: true,
            child: this._contentBox,
        });

        // Collapsible debug log drawer
        const logContainer = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 6,
            margin_top: 8,
            margin_bottom: 12,
            margin_start: 18,
            margin_end: 18,
        });

        const logHeader = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 8,
        });
        const logTitle = this._makeLabel(
            `گزارش اشکال‌زدایی (${isolateLtr(getLogFilePath())})`,
            'negah-win-muted',
            true,
            false
        );
        logTitle.set_ellipsize(Pango.EllipsizeMode.START);
        logTitle.set_wrap(false);

        const copyLogBtn = new Gtk.Button({
            label: 'کپی',
            css_classes: ['flat'],
        });
        copyLogBtn.connect('clicked', () => this._copyText(readDebugLog(), 'گزارش خطا کپی شد'));

        const clearLogBtn = new Gtk.Button({
            label: 'پاک کردن',
            css_classes: ['flat'],
        });
        clearLogBtn.connect('clicked', () => {
            clearDebugLog();
            this._refreshLogView();
            this._showToast('گزارش خطا پاک شد');
        });

        logHeader.append(logTitle);
        logHeader.append(copyLogBtn);
        logHeader.append(clearLogBtn);

        this._logTextView = new Gtk.TextView({
            editable: false,
            cursor_visible: false,
            monospace: true,
            wrap_mode: Gtk.WrapMode.WORD_CHAR,
            top_margin: 8,
            bottom_margin: 8,
            left_margin: 8,
            right_margin: 8,
        });
        this._logTextView.set_direction(Gtk.TextDirection.LTR);
        this._logTextView.add_css_class('negah-win-log');

        const logScroll = new Gtk.ScrolledWindow({
            min_content_height: 110,
            max_content_height: 170,
            child: this._logTextView,
        });

        logContainer.append(logHeader);
        logContainer.append(logScroll);

        this._logRevealer = new Gtk.Revealer({
            transition_type: Gtk.RevealerTransitionType.SLIDE_UP,
            reveal_child: false,
            child: logContainer,
        });

        logToggleBtn.connect('toggled', () => {
            const visible = logToggleBtn.get_active();
            if (visible)
                this._refreshLogView();
            this._logRevealer.set_reveal_child(visible);
        });
        this._logToggleBtn = logToggleBtn;

        const mainColumn = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            vexpand: true,
        });
        mainColumn.append(navBox);
        mainColumn.append(scrolled);
        mainColumn.append(this._logRevealer);

        const toolbarView = new Adw.ToolbarView();
        toolbarView.add_top_bar(headerBar);
        toolbarView.set_content(mainColumn);

        this._toastOverlay = new Adw.ToastOverlay({
            child: toolbarView,
        });
        this.window.set_content(this._toastOverlay);
    }

    _refreshLogView() {
        const buffer = this._logTextView.get_buffer();
        buffer.set_text(readDebugLog(), -1);
    }

    _showToast(message) {
        this._toastOverlay.add_toast(new Adw.Toast({
            title: formatRtl(message),
            timeout: 2,
        }));
    }

    _copyText(text, toastMessage = 'در کلیپ‌بورد کپی شد') {
        const clipboard = this.window.get_clipboard();
        if (typeof clipboard.set_text === 'function')
            clipboard.set_text(text);
        else
            clipboard.set(text);
        this._showToast(toastMessage);
    }

    _shiftDay(delta) {
        const next = new Date(this._currentDate.getTime());
        next.setDate(next.getDate() + delta);
        this._loadDate(next, false, false);
    }

    _applyThemeAndCss() {
        const preset = this._settings.get_string('theme-preset');
        const fontFamily = sanitizeFontFamily(this._settings.get_string('font-family'));
        const base = this._settings.get_int('font-size');
        const small = Math.max(10, Math.round(base * 0.86));
        const eventSize = Math.max(11, Math.round(base * 0.96));
        const bigDaySize = Math.max(44, Math.round(base * 4.1));
        const weekdaySize = Math.max(18, Math.round(base * 1.48));
        const accent = this._settings.get_string('accent-color');
        const holiday = this._settings.get_string('holiday-color');
        const radius = Math.max(8, this._settings.get_int('border-radius'));

        const styleManager = Adw.StyleManager.get_default();
        if (preset === 'dark')
            styleManager.set_color_scheme(Adw.ColorScheme.FORCE_DARK);
        else if (preset === 'light')
            styleManager.set_color_scheme(Adw.ColorScheme.FORCE_LIGHT);
        else
            styleManager.set_color_scheme(Adw.ColorScheme.DEFAULT);

        let rootBgCss = '';
        let cardBg = 'rgba(255, 255, 255, 0.055)';
        let cardBorder = 'rgba(255, 255, 255, 0.09)';
        let sepColor = 'rgba(255, 255, 255, 0.09)';
        let mutedColor = '#9aa0a6';

        if (preset === 'light') {
            rootBgCss = 'background-color: #f6f4ee; color: #22201d;';
            cardBg = '#fffdf8';
            cardBorder = 'rgba(60, 48, 30, 0.11)';
            sepColor = 'rgba(60, 48, 30, 0.10)';
            mutedColor = '#6e685f';
        } else if (preset === 'custom') {
            const bg = this._settings.get_string('background-color');
            const fg = this._settings.get_string('text-color');
            rootBgCss = `background-color: ${bg}; color: ${fg};`;
            cardBg = colorToRgba(fg, 0.06);
            cardBorder = colorToRgba(fg, 0.14);
            sepColor = colorToRgba(fg, 0.11);
            mutedColor = colorToRgba(fg, 0.65);
        }

        const css = `
            .negah-win-root {
                font-family: "${fontFamily}", sans-serif;
                ${rootBgCss}
            }
            .negah-win-card {
                background-color: ${cardBg};
                border: 1px solid ${cardBorder};
                border-radius: ${radius}px;
                padding: 16px 18px;
            }
            .negah-win-weekday {
                font-size: ${weekdaySize}px;
                font-weight: 800;
            }
            .negah-win-big-day-box {
                background-color: ${colorToRgba(accent, 0.12)};
                border: 1px solid ${colorToRgba(accent, 0.25)};
                border-radius: ${Math.max(8, radius - 2)}px;
                padding: 6px 16px;
                min-width: 84px;
            }
            .negah-win-big-day-box-holiday {
                background-color: ${colorToRgba(holiday, 0.14)};
                border: 1px solid ${colorToRgba(holiday, 0.35)};
            }
            .negah-win-big-day {
                font-size: ${bigDaySize}px;
                font-weight: 700;
                color: ${accent};
            }
            .negah-win-big-day-holiday {
                color: ${holiday};
            }
            .negah-win-big-month {
                font-size: ${small}px;
                font-weight: 600;
                color: ${mutedColor};
            }
            .negah-win-date-num {
                font-size: ${base + 1}px;
                font-weight: 700;
                font-feature-settings: "tnum";
            }
            .negah-win-date-month {
                font-size: ${base}px;
                font-weight: 500;
                color: ${mutedColor};
            }
            .negah-win-copy-btn {
                padding: 2px 6px;
                min-height: 24px;
                min-width: 24px;
                opacity: 0.65;
            }
            .negah-win-copy-btn:hover {
                opacity: 1.0;
            }
            .negah-win-holiday-pill {
                background-color: ${colorToRgba(holiday, 0.16)};
                border: 1px solid ${colorToRgba(holiday, 0.45)};
                color: ${holiday};
                border-radius: 999px;
                padding: 3px 12px;
                font-weight: 700;
                font-size: ${small}px;
            }
            .negah-win-status-pill {
                background-color: ${colorToRgba(accent, 0.12)};
                color: ${accent};
                border-radius: 999px;
                padding: 2px 10px;
                font-size: ${Math.max(9, small - 1)}px;
                font-weight: 600;
            }
            .negah-win-sep {
                background-color: ${sepColor};
                min-height: 1px;
                margin-top: 2px;
                margin-bottom: 2px;
            }
            .negah-win-section-title {
                font-size: ${small}px;
                font-weight: 700;
                color: ${mutedColor};
            }
            .negah-win-event {
                font-size: ${eventSize}px;
            }
            .negah-win-event-holiday {
                font-size: ${eventSize}px;
                font-weight: 700;
                color: ${holiday};
            }
            .negah-win-muted {
                font-size: ${small}px;
                color: ${mutedColor};
            }
            .negah-win-warn {
                background-color: rgba(245, 166, 35, 0.14);
                border: 1px solid rgba(245, 166, 35, 0.42);
                border-radius: ${Math.max(6, radius - 4)}px;
                padding: 10px 12px;
                font-size: ${small}px;
            }
            .negah-win-log {
                font-size: 11px;
                border-radius: 8px;
            }
        `;
        this._cssProvider.load_from_string(css);
    }

    _lookupCached(dateKey) {
        const disk = readCachedEvents(dateKey);
        if (disk)
            return disk;
        return this._memoryCache.get(dateKey) || null;
    }

    _loadDate(date, forceRefresh = false, immediate = false) {
        this._cancelPendingFetch();
        this._currentDate = new Date(date.getTime());

        const dateKey = getDateKey(this._currentDate);
        const cached = this._lookupCached(dateKey);

        if (cached && !forceRefresh) {
            this._state = {
                status: 'ok',
                isHoliday: cached.isHoliday,
                events: cached.events,
                fromCache: true,
                refreshError: null,
                errorReason: null,
            };
            this._render();
            return;
        }

        if (!this._settings.get_boolean('show-events')) {
            this._state = {
                status: 'idle',
                isHoliday: false,
                events: [],
                fromCache: false,
                refreshError: null,
                errorReason: null,
            };
            this._render();
            return;
        }

        const startNetworkFetch = () => {
            this._debounceTimeoutId = 0;
            this._cancellable = new Gio.Cancellable();

            this._state = {
                status: cached ? 'ok' : 'loading',
                isHoliday: cached ? cached.isHoliday : false,
                events: cached ? cached.events : [],
                fromCache: Boolean(cached),
                refreshError: null,
                errorReason: null,
            };
            this._render();

            const targetDate = new Date(this._currentDate.getTime());
            fetchEventsForDate(this._session, targetDate, this._cancellable, result => {
                if (result.cancelled)
                    return;

                if (getDateKey(this._currentDate) !== dateKey)
                    return;

                if (result.ok) {
                    this._memoryCache.set(dateKey, {
                        isHoliday: result.isHoliday,
                        events: result.events,
                        fetchedAt: result.fetchedAt,
                    });
                    this._state = {
                        status: 'ok',
                        isHoliday: result.isHoliday,
                        events: result.events,
                        fromCache: false,
                        refreshError: null,
                        errorReason: null,
                    };
                    if (forceRefresh)
                        this._showToast('مناسبت‌ها بروزرسانی شد');
                } else if (cached) {
                    this._state = {
                        status: 'ok',
                        isHoliday: cached.isHoliday,
                        events: cached.events,
                        fromCache: true,
                        refreshError: result.errorReason,
                        errorReason: result.errorReason,
                    };
                } else {
                    this._state = {
                        status: 'error',
                        isHoliday: false,
                        events: [],
                        fromCache: false,
                        refreshError: null,
                        errorReason: result.errorReason,
                    };
                }

                if (this._logRevealer.get_reveal_child())
                    this._refreshLogView();
                this._render();
            });
        };

        // Explicit refresh or initial window open fetches immediately; day-to-day browsing waits 1s
        if (forceRefresh || immediate) {
            startNetworkFetch();
            return;
        }

        this._state = {
            status: 'waiting',
            isHoliday: false,
            events: [],
            fromCache: false,
            refreshError: null,
            errorReason: null,
        };
        this._render();

        this._debounceTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            FETCH_DEBOUNCE_MS,
            () => {
                startNetworkFetch();
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _clearContentBox() {
        let child = this._contentBox.get_first_child();
        while (child) {
            const next = child.get_next_sibling();
            this._contentBox.remove(child);
            child = next;
        }
    }

    /**
     * In GTK4, xalign and justify are automatically mirrored when direction is RTL:
     *   xalign: 0 + Gtk.Justification.LEFT  => flush RIGHT in RTL, flush LEFT in LTR.
     */
    _makeLabel(text, cssClass, rtl = true, selectable = true) {
        const label = new Gtk.Label({
            label: rtl ? formatRtl(text) : text,
            wrap: true,
            wrap_mode: Pango.WrapMode.WORD_CHAR,
            selectable,
            hexpand: true,
            halign: Gtk.Align.FILL,
            xalign: 0,
            justify: Gtk.Justification.LEFT,
        });
        label.set_direction(rtl ? Gtk.TextDirection.RTL : Gtk.TextDirection.LTR);
        if (cssClass)
            label.add_css_class(cssClass);
        return label;
    }

    _render() {
        this._clearContentBox();

        const showJalali = this._settings.get_boolean('show-jalali');
        const showQamari = this._settings.get_boolean('show-qamari');
        const showGregorian = this._settings.get_boolean('show-gregorian');
        const showEvents = this._settings.get_boolean('show-events');
        const showHolidayBadge = this._settings.get_boolean('show-holiday-badge');
        const showExtra = this._settings.get_boolean('show-additional-description');
        const qamariOffset = this._settings.get_int('qamari-offset');
        const persianDigits = this._settings.get_boolean('persian-digits');

        const dates = getCalendarStrings(this._currentDate, qamariOffset, persianDigits);
        const isHoliday = showEvents && this._state.status === 'ok' && this._state.isHoliday;

        // ── Hero Card (Weekday + 3-Calendar Grid + Big Shamsi Day Number) ──
        const heroCard = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 12,
            css_classes: ['negah-win-card'],
        });

        // Header row: Weekday on right, Holiday pill on left
        const heroHeader = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 8,
        });
        const weekdayLabel = this._makeLabel(dates.weekday, 'negah-win-weekday', true, true);
        heroHeader.append(weekdayLabel);

        if (isHoliday && showHolidayBadge) {
            const holidayPill = new Gtk.Label({
                label: formatRtl('تعطیل رسمی'),
                valign: Gtk.Align.CENTER,
                css_classes: ['negah-win-holiday-pill'],
            });
            heroHeader.append(holidayPill);
        }
        heroCard.append(heroHeader);

        // Split row (RTL): dates grid on RIGHT, big Shamsi day badge on LEFT
        const heroBody = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 16,
        });

        const datesGrid = new Gtk.Grid({
            column_spacing: 12,
            row_spacing: 6,
            hexpand: true,
            valign: Gtk.Align.CENTER,
        });

        const calendarRows = [];
        if (showJalali) {
            calendarRows.push({
                label: 'خورشیدی',
                num: dates.jalaliNum,
                month: dates.jalaliMonth,
                copyValue: `${dates.jalaliFull} (${dates.jalaliNum})`,
            });
        }
        if (showGregorian) {
            calendarRows.push({
                label: 'میلادی',
                num: dates.gregorianNum,
                month: dates.gregorianMonth,
                copyValue: `${dates.gregorianFull} (${dates.gregorianNum})`,
            });
        }
        if (showQamari) {
            calendarRows.push({
                label: 'قمری',
                num: dates.qamariNum,
                month: dates.qamariMonth,
                copyValue: `${dates.qamariFull} (${dates.qamariNum})`,
            });
        }

        calendarRows.forEach((item, idx) => {
            // Column 0 (rightmost in RTL): numeric date
            const numLabel = new Gtk.Label({
                label: isolateLtr(item.num),
                selectable: true,
                xalign: 0,
                halign: Gtk.Align.START,
                css_classes: ['negah-win-date-num'],
            });
            numLabel.set_direction(Gtk.TextDirection.RTL);

            // Column 1 (middle): month name
            const monthLabel = new Gtk.Label({
                label: formatRtl(item.month),
                selectable: true,
                hexpand: true,
                xalign: 0,
                halign: Gtk.Align.FILL,
                css_classes: ['negah-win-date-month'],
            });
            monthLabel.set_direction(Gtk.TextDirection.RTL);

            // Column 2 (left of month): subtle copy button
            const copyBtn = new Gtk.Button({
                icon_name: 'edit-copy-symbolic',
                tooltip_text: `کپی تاریخ ${item.label}`,
                valign: Gtk.Align.CENTER,
                css_classes: ['flat', 'negah-win-copy-btn'],
            });
            copyBtn.connect('clicked', () =>
                this._copyText(item.copyValue, `تاریخ ${item.label} کپی شد`)
            );

            datesGrid.attach(numLabel, 0, idx, 1, 1);
            datesGrid.attach(monthLabel, 1, idx, 1, 1);
            datesGrid.attach(copyBtn, 2, idx, 1, 1);
        });

        if (calendarRows.length > 0)
            heroBody.append(datesGrid);

        // Big Shamsi day number on the left (matching Segah's signature design)
        if (showJalali) {
            const bigDayBox = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                valign: Gtk.Align.CENTER,
                halign: Gtk.Align.CENTER,
                spacing: 0,
                css_classes: isHoliday
                    ? ['negah-win-big-day-box', 'negah-win-big-day-box-holiday']
                    : ['negah-win-big-day-box'],
            });

            const bigDayLabel = new Gtk.Label({
                label: dates.jalaliDay,
                xalign: 0.5,
                halign: Gtk.Align.CENTER,
                css_classes: isHoliday
                    ? ['negah-win-big-day', 'negah-win-big-day-holiday']
                    : ['negah-win-big-day'],
            });

            const bigMonthLabel = new Gtk.Label({
                label: formatRtl(dates.jalaliMonth),
                xalign: 0.5,
                halign: Gtk.Align.CENTER,
                css_classes: ['negah-win-big-month'],
            });

            bigDayBox.append(bigDayLabel);
            bigDayBox.append(bigMonthLabel);
            heroBody.append(bigDayBox);
        }

        if (calendarRows.length > 0 || showJalali)
            heroCard.append(heroBody);

        this._contentBox.append(heroCard);

        // ── Occasions Card ─────────────────────────────────────────────────
        if (showEvents) {
            const eventsCard = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 10,
                css_classes: ['negah-win-card'],
            });

            const evHeader = new Gtk.Box({
                orientation: Gtk.Orientation.HORIZONTAL,
                spacing: 8,
            });
            evHeader.append(this._makeLabel('مناسبت‌های این روز', 'negah-win-section-title', true, false));

            const dateKey = getDateKey(this._currentDate);
            if (this._state.status === 'ok' && this._state.fromCache) {
                const pillText = isWithinCacheWindow(dateKey) ? 'ذخیره‌شده' : 'حافظه موقت';
                const cachePill = new Gtk.Label({
                    label: formatRtl(pillText),
                    valign: Gtk.Align.CENTER,
                    css_classes: ['negah-win-status-pill'],
                });
                evHeader.append(cachePill);
            }
            eventsCard.append(evHeader);

            eventsCard.append(new Gtk.Separator({
                orientation: Gtk.Orientation.HORIZONTAL,
                css_classes: ['negah-win-sep'],
            }));

            if (this._state.status === 'error' || this._state.refreshError) {
                const warnBox = new Gtk.Box({
                    orientation: Gtk.Orientation.VERTICAL,
                    spacing: 6,
                    css_classes: ['negah-win-warn'],
                });

                const warnText = this._state.refreshError
                    ? 'عدم دسترسی به سرویس time.ir هنگام بروزرسانی؛ اطلاعات ذخیره‌شده نمایش داده می‌شود.'
                    : 'دسترسی به سرویس time.ir امکان‌پذیر نبود. علت خطا در گزارش اشکال‌زدایی ثبت شد.';
                warnBox.append(this._makeLabel(warnText, null, true, false));

                const openLogBtn = new Gtk.Button({
                    label: 'مشاهده علت خطا در گزارش',
                    halign: Gtk.Align.START,
                    css_classes: ['flat'],
                });
                openLogBtn.connect('clicked', () => {
                    this._logToggleBtn.set_active(true);
                    this._refreshLogView();
                });
                warnBox.append(openLogBtn);
                eventsCard.append(warnBox);
            }

            if (this._state.status === 'waiting') {
                eventsCard.append(this._makeLabel(
                    'در حال دریافت مناسبت‌ها...',
                    'negah-win-muted',
                    true,
                    false
                ));
            } else if (this._state.status === 'loading') {
                eventsCard.append(this._makeLabel(
                    'در حال ارتباط با سرویس مناسبت‌ها...',
                    'negah-win-muted',
                    true,
                    false
                ));
            } else if (this._state.status === 'ok') {
                if (this._state.events.length === 0) {
                    eventsCard.append(this._makeLabel(
                        'مناسبتی برای این روز ثبت نشده است.',
                        'negah-win-muted',
                        true,
                        false
                    ));
                } else {
                    const listBox = new Gtk.Box({
                        orientation: Gtk.Orientation.VERTICAL,
                        spacing: 7,
                    });
                    for (const ev of this._state.events) {
                        const text = formatEventText(ev, showExtra);
                        if (!text)
                            continue;

                        const cls = ev.is_holiday ? 'negah-win-event-holiday' : 'negah-win-event';
                        listBox.append(this._makeLabel(text, cls, true, true));
                    }
                    eventsCard.append(listBox);
                }
            }

            this._contentBox.append(eventsCard);
        }
    }
}

const app = new Adw.Application({
    application_id: 'ir.negah.linux.Viewer',
    flags: Gio.ApplicationFlags.DEFAULT_FLAGS,
});

let viewer = null;

app.connect('startup', () => {
    Gtk.Widget.set_default_direction(Gtk.TextDirection.RTL);
});

app.connect('activate', () => {
    if (!viewer) {
        viewer = new NegahInteractiveWindow(app);
        viewer.window.connect('destroy', () => {
            viewer = null;
        });
    }
    viewer.window.present();
});

app.run([]);