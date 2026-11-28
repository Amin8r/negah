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
    formatRtl,
    getCalendarStrings,
    getDateKey,
    getLogFilePath,
    readCachedEvents,
    readDebugLog,
    sanitizeFontFamily,
} from './calendarData.js';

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
        this._currentDate = new Date();
        this._state = {
            status: 'idle',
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
        this._loadDate(this._currentDate, false);

        this._settingsChangedId = this._settings.connect('changed', () => {
            this._applyThemeAndCss();
            this._render();
        });

        this.window.connect('close-request', () => {
            this._cleanup();
            return false;
        });
    }

    _cleanup() {
        if (this._settingsChangedId && this._settings) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = 0;
        }
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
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
            default_height: 600,
        });
        this.window.add_css_class('negah-win-root');

        const keyController = new Gtk.EventControllerKey();
        keyController.connect('key-pressed', (_ctrl, keyval) => {
            if (keyval === Gdk.KEY_Escape) {
                this.window.close();
                return true;
            }
            if (keyval === Gdk.KEY_F5) {
                this._loadDate(this._currentDate, true);
                return true;
            }
            return false;
        });
        this.window.add_controller(keyController);

        const headerBar = new Adw.HeaderBar();

        const refreshBtn = new Gtk.Button({
            icon_name: 'view-refresh-symbolic',
            tooltip_text: 'بروزرسانی مناسبت‌ها (F5)',
        });
        refreshBtn.connect('clicked', () => this._loadDate(this._currentDate, true));
        headerBar.pack_start(refreshBtn);

        const logToggleBtn = new Gtk.ToggleButton({
            icon_name: 'utilities-terminal-symbolic',
            tooltip_text: 'نمایش گزارش خطا (Debug Log)',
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

        const navBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 6,
            homogeneous: true,
            margin_top: 12,
            margin_start: 16,
            margin_end: 16,
        });

        const prevBtn = new Gtk.Button({label: 'روز قبل'});
        prevBtn.connect('clicked', () => this._shiftDay(-1));

        const todayBtn = new Gtk.Button({label: 'امروز'});
        todayBtn.add_css_class('suggested-action');
        todayBtn.connect('clicked', () => this._loadDate(new Date(), false));

        const nextBtn = new Gtk.Button({label: 'روز بعد'});
        nextBtn.connect('clicked', () => this._shiftDay(1));

        navBox.append(prevBtn);
        navBox.append(todayBtn);
        navBox.append(nextBtn);

        this._contentBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 10,
            margin_top: 12,
            margin_bottom: 16,
            margin_start: 16,
            margin_end: 16,
        });

        const scrolled = new Gtk.ScrolledWindow({
            hscrollbar_policy: Gtk.PolicyType.NEVER,
            vscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
            vexpand: true,
            child: this._contentBox,
        });

        const logContainer = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 6,
            margin_top: 8,
            margin_bottom: 12,
            margin_start: 16,
            margin_end: 16,
        });

        const logHeader = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 8,
        });
        const logTitle = new Gtk.Label({
            label: formatRtl(`گزارش اشکال‌زدایی (${getLogFilePath()})`),
            xalign: 1,
            hexpand: true,
            ellipsize: Pango.EllipsizeMode.START,
        });
        logTitle.add_css_class('negah-win-muted');

        const copyLogBtn = new Gtk.Button({
            label: 'کپی گزارش',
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
            min_content_height: 120,
            max_content_height: 180,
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
        this._loadDate(next, false);
    }

    _applyThemeAndCss() {
        const preset = this._settings.get_string('theme-preset');
        const fontFamily = sanitizeFontFamily(this._settings.get_string('font-family'));
        const base = this._settings.get_int('font-size');
        const small = Math.max(9, Math.round(base * 0.85));
        const eventSize = Math.max(10, Math.round(base * 0.94));
        const accent = this._settings.get_string('accent-color');
        const holiday = this._settings.get_string('holiday-color');
        const radius = Math.max(4, this._settings.get_int('border-radius') - 3);

        const styleManager = Adw.StyleManager.get_default();
        if (preset === 'dark')
            styleManager.set_color_scheme(Adw.ColorScheme.FORCE_DARK);
        else if (preset === 'light')
            styleManager.set_color_scheme(Adw.ColorScheme.FORCE_LIGHT);
        else
            styleManager.set_color_scheme(Adw.ColorScheme.DEFAULT);

        let extraRootCss = '';
        let cardBg = preset === 'light'
            ? 'rgba(0, 0, 0, 0.045)'
            : 'rgba(255, 255, 255, 0.06)';
        let mutedColor = preset === 'light' ? '#5f6368' : '#9aa0a6';

        if (preset === 'custom') {
            const bg = this._settings.get_string('background-color');
            const fg = this._settings.get_string('text-color');
            extraRootCss = `background-color: ${bg}; color: ${fg};`;
            cardBg = colorToRgba(fg, 0.07);
            mutedColor = colorToRgba(fg, 0.68);
        }

        const css = `
            .negah-win-root {
                font-family: "${fontFamily}", sans-serif;
                ${extraRootCss}
            }
            .negah-win-card {
                background-color: ${cardBg};
                border-radius: ${radius}px;
                padding: 10px 12px;
            }
            .negah-win-tag {
                font-size: ${small}px;
                font-weight: 600;
                color: ${mutedColor};
            }
            .negah-win-num {
                font-size: ${small}px;
                font-weight: 600;
                color: ${accent};
            }
            .negah-win-main {
                font-size: ${base + 1}px;
                font-weight: 700;
            }
            .negah-win-holiday-badge {
                background-color: ${colorToRgba(holiday, 0.18)};
                border: 1px solid ${colorToRgba(holiday, 0.55)};
                color: ${holiday};
                border-radius: ${radius}px;
                padding: 7px 12px;
                font-weight: 700;
                font-size: ${eventSize}px;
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
                background-color: rgba(245, 166, 35, 0.15);
                border: 1px solid rgba(245, 166, 35, 0.45);
                border-radius: ${radius}px;
                padding: 9px 12px;
                font-size: ${small}px;
            }
            .negah-win-log {
                font-size: 11px;
                border-radius: 8px;
            }
        `;
        this._cssProvider.load_from_string(css);
    }

    _loadDate(date, forceRefresh = false) {
        this._currentDate = new Date(date.getTime());
        const dateKey = getDateKey(this._currentDate);
        const cached = readCachedEvents(dateKey);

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

        if (this._cancellable)
            this._cancellable.cancel();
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

        fetchEventsForDate(this._session, this._currentDate, this._cancellable, result => {
            if (result.cancelled)
                return;

            if (result.ok) {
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
    }

    _clearContentBox() {
        let child = this._contentBox.get_first_child();
        while (child) {
            const next = child.get_next_sibling();
            this._contentBox.remove(child);
            child = next;
        }
    }

    _makeLabel(text, cssClass, rtl = true, selectable = true) {
        const label = new Gtk.Label({
            label: rtl ? formatRtl(text) : text,
            wrap: true,
            wrap_mode: Pango.WrapMode.WORD_CHAR,
            selectable,
            hexpand: true,
            xalign: rtl ? 1 : 0,
            justify: rtl ? Gtk.Justification.RIGHT : Gtk.Justification.LEFT,
        });
        label.set_direction(rtl ? Gtk.TextDirection.RTL : Gtk.TextDirection.LTR);
        if (cssClass)
            label.add_css_class(cssClass);
        return label;
    }

    _makeDateCard(title, primaryText, secondaryText, isLtr = false) {
        const card = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 4,
        });
        card.add_css_class('negah-win-card');

        const topRow = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 8,
        });

        const tagLabel = this._makeLabel(title, 'negah-win-tag', true, false);
        const numLabel = new Gtk.Label({
            label: secondaryText,
            selectable: true,
            xalign: 0,
        });
        numLabel.set_direction(Gtk.TextDirection.LTR);
        numLabel.add_css_class('negah-win-num');

        const copyBtn = new Gtk.Button({
            icon_name: 'edit-copy-symbolic',
            tooltip_text: `کپی تاریخ ${title}`,
            css_classes: ['flat'],
            valign: Gtk.Align.CENTER,
        });
        copyBtn.connect('clicked', () =>
            this._copyText(`${primaryText} (${secondaryText})`, `تاریخ ${title} کپی شد`)
        );

        topRow.append(tagLabel);
        topRow.append(numLabel);
        topRow.append(copyBtn);

        const mainLabel = this._makeLabel(primaryText, 'negah-win-main', !isLtr, true);

        card.append(topRow);
        card.append(mainLabel);
        return card;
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

        if (showEvents && showHolidayBadge && this._state.status === 'ok' && this._state.isHoliday) {
            const badge = new Gtk.Label({
                label: formatRtl('تعطیل رسمی'),
                xalign: 0.5,
                hexpand: true,
            });
            badge.add_css_class('negah-win-holiday-badge');
            this._contentBox.append(badge);
        }

        if (showJalali)
            this._contentBox.append(this._makeDateCard('خورشیدی', dates.jalaliFull, dates.jalaliNum, false));
        if (showQamari)
            this._contentBox.append(this._makeDateCard('قمری', dates.qamariFull, dates.qamariNum, false));
        if (showGregorian)
            this._contentBox.append(this._makeDateCard('میلادی', dates.gregorianFull, dates.gregorianNum, true));

        if (showEvents) {
            const eventsCard = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 8,
            });
            eventsCard.add_css_class('negah-win-card');

            const header = new Gtk.Box({
                orientation: Gtk.Orientation.HORIZONTAL,
                spacing: 8,
            });
            header.append(this._makeLabel('مناسبت‌ها', 'negah-win-tag', true, false));

            if (this._state.fromCache) {
                const cacheTag = this._makeLabel('ذخیره‌شده (کش)', 'negah-win-muted', true, false);
                cacheTag.set_hexpand(false);
                header.append(cacheTag);
            }
            eventsCard.append(header);

            if (this._state.status === 'error' || this._state.refreshError) {
                const warnBox = new Gtk.Box({
                    orientation: Gtk.Orientation.VERTICAL,
                    spacing: 6,
                });
                warnBox.add_css_class('negah-win-warn');

                const warnText = this._state.refreshError
                    ? 'عدم دسترسی به سرویس time.ir هنگام بروزرسانی؛ اطلاعات ذخیره‌شده نمایش داده می‌شود.'
                    : 'دسترسی به سرویس time.ir امکان‌پذیر نبود. جزئیات علت خطا در گزارش اشکال‌زدایی ثبت شد.';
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

            if (this._state.status === 'loading') {
                eventsCard.append(this._makeLabel('در حال دریافت مناسبت‌ها...', 'negah-win-muted', true, false));
            } else if (this._state.status === 'ok') {
                if (this._state.events.length === 0) {
                    eventsCard.append(this._makeLabel('مناسبتی برای این روز ثبت نشده است.', 'negah-win-muted', true, false));
                } else {
                    for (const ev of this._state.events) {
                        const desc = (ev.description || '').trim();
                        const extra = showExtra ? (ev.additional_description || '').trim() : '';
                        if (!desc)
                            continue;

                        const text = extra ? `• ${desc} (${extra})` : `• ${desc}`;
                        const cls = ev.is_holiday ? 'negah-win-event-holiday' : 'negah-win-event';
                        eventsCard.append(this._makeLabel(text, cls, true, true));
                    }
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
