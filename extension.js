import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {
    appendDebugLog,
    colorToRgba,
    fetchEventsForDate,
    formatRtl,
    getCalendarStrings,
    getDateKey,
    readCachedEvents,
    sanitizeFontFamily,
} from './calendarData.js';

const HIDE_GRACE_MS = 220;
const RETRY_COOLDOWN_MS = 5 * 60 * 1000;

export default class NegahExtension extends Extension {
    enable() {
        this._dateMenu = Main.panel.statusArea.dateMenu;
        if (!this._dateMenu)
            return;

        this._settings = this.getSettings();
        this._session = new Soup.Session({timeout: 10});
        this._cancellable = null;
        this._showTimeoutId = 0;
        this._hideTimeoutId = 0;

        this._cache = {
            dateKey: null,
            status: 'idle', // 'idle' | 'loading' | 'ok' | 'error'
            isHoliday: false,
            events: [],
            errorReason: null,
            lastAttemptMs: 0,
        };

        this._buildPopup();
        this._applyPopupStyle();

        this._settingsChangedId = this._settings.connect('changed', (_settings, key) => {
            this._applyPopupStyle();
            if (key === 'show-events' && this._settings.get_boolean('show-events'))
                this._ensureEventsLoaded(new Date());

            if (this._popup?.visible) {
                this._renderPopupContent(new Date());
                this._positionPopup();
            }
        });

        this._hoverSignalId = this._dateMenu.connect('notify::hover', () => {
            this._handleHoverChange();
        });

        this._popupHoverSignalId = this._popup.connect('notify::hover', () => {
            this._handleHoverChange();
        });

        this._popupClickSignalId = this._popup.connect('button-release-event', (_actor, event) => {
            if (event.get_button() === 1) {
                this._openInteractiveWindow();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Right-click or middle-click on the top-bar clock opens the interactive window
        this._clockClickSignalId = this._dateMenu.connect('captured-event', (_actor, event) => {
            const type = event.type();
            if (
                type !== Clutter.EventType.BUTTON_PRESS &&
                type !== Clutter.EventType.BUTTON_RELEASE
            )
                return Clutter.EVENT_PROPAGATE;

            const button = event.get_button();
            if (button === 2 || button === 3) {
                if (type === Clutter.EventType.BUTTON_PRESS)
                    this._openInteractiveWindow();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._menuSignalId = this._dateMenu.menu.connect(
            'open-state-changed',
            (_menu, isOpen) => {
                if (isOpen)
                    this._hidePopup(true);
            }
        );

        if (this._settings.get_boolean('show-events'))
            this._ensureEventsLoaded(new Date());
    }

    disable() {
        this._cancelShowTimeout();
        this._cancelHideTimeout();

        if (this._settingsChangedId && this._settings) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = 0;
        }

        if (this._hoverSignalId && this._dateMenu) {
            this._dateMenu.disconnect(this._hoverSignalId);
            this._hoverSignalId = 0;
        }

        if (this._clockClickSignalId && this._dateMenu) {
            this._dateMenu.disconnect(this._clockClickSignalId);
            this._clockClickSignalId = 0;
        }

        if (this._menuSignalId && this._dateMenu?.menu) {
            this._dateMenu.menu.disconnect(this._menuSignalId);
            this._menuSignalId = 0;
        }

        if (this._popupHoverSignalId && this._popup) {
            this._popup.disconnect(this._popupHoverSignalId);
            this._popupHoverSignalId = 0;
        }

        if (this._popupClickSignalId && this._popup) {
            this._popup.disconnect(this._popupClickSignalId);
            this._popupClickSignalId = 0;
        }

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        if (this._session) {
            this._session.abort();
            this._session = null;
        }

        if (this._popup) {
            this._popup.remove_all_transitions();
            Main.layoutManager.uiGroup.remove_child(this._popup);
            this._popup.destroy();
            this._popup = null;
        }

        this._settings = null;
        this._dateMenu = null;
        this._cache = null;
    }

    _openInteractiveWindow() {
        this._hidePopup(true);
        try {
            const windowScript = GLib.build_filenamev([this.path, 'window.js']);
            Gio.Subprocess.new(
                ['gjs', '-m', windowScript],
                Gio.SubprocessFlags.NONE
            );
        } catch (err) {
            appendDebugLog('ERROR', `Failed to launch interactive window: ${err.message}`);
        }
    }

    _handleHoverChange() {
        if (!this._dateMenu || !this._popup)
            return;

        if (this._dateMenu.menu.isOpen) {
            this._hidePopup(true);
            return;
        }

        const pointerOver = this._dateMenu.hover || this._popup.hover;
        if (pointerOver) {
            this._cancelHideTimeout();
            if (!this._popup.visible && this._dateMenu.hover)
                this._scheduleShow();
        } else {
            this._cancelShowTimeout();
            this._scheduleHide();
        }
    }

    _getThemePalette() {
        const preset = this._settings.get_string('theme-preset');
        const opacity = this._settings.get_int('background-opacity') / 100;
        const accentColor = this._settings.get_string('accent-color');
        const holidayColor = this._settings.get_string('holiday-color');

        let bgHex = '#1c1c20';
        let textColor = '#f2f2f2';
        let mutedColor = '#9aa0a6';
        let eventTextColor = '#e4e4e7';
        let cardBg = 'rgba(255, 255, 255, 0.06)';
        let borderColor = 'rgba(255, 255, 255, 0.14)';
        let sepColor = 'rgba(255, 255, 255, 0.10)';

        if (preset === 'light') {
            bgHex = '#f7f7fa';
            textColor = '#1e1e24';
            mutedColor = '#5f6368';
            eventTextColor = '#2c2c34';
            cardBg = 'rgba(0, 0, 0, 0.05)';
            borderColor = 'rgba(0, 0, 0, 0.14)';
            sepColor = 'rgba(0, 0, 0, 0.10)';
        } else if (preset === 'custom') {
            bgHex = this._settings.get_string('background-color');
            textColor = this._settings.get_string('text-color');
            mutedColor = colorToRgba(textColor, 0.65);
            eventTextColor = colorToRgba(textColor, 0.9);
            cardBg = colorToRgba(textColor, 0.07);
            borderColor = colorToRgba(textColor, 0.16);
            sepColor = colorToRgba(textColor, 0.12);
        }

        return {
            bgRgba: colorToRgba(bgHex, opacity),
            textColor,
            mutedColor,
            eventTextColor,
            cardBg,
            borderColor,
            sepColor,
            accentColor,
            accentBg: colorToRgba(accentColor, 0.12),
            holidayColor,
            holidayBg: colorToRgba(holidayColor, 0.18),
            holidayBorder: colorToRgba(holidayColor, 0.55),
        };
    }

    _getTypography() {
        const fontFamily = sanitizeFontFamily(this._settings.get_string('font-family'));
        const base = this._settings.get_int('font-size');
        return {
            fontFamily,
            base,
            small: Math.max(8, Math.round(base * 0.84)),
            event: Math.max(9, Math.round(base * 0.92)),
        };
    }

    _buildPopup() {
        this._popup = new St.BoxLayout({
            style_class: 'negah-popup',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            track_hover: true,
            visible: false,
            opacity: 0,
            text_direction: Clutter.TextDirection.RTL,
        });

        Main.layoutManager.uiGroup.add_child(this._popup);
    }

    _applyPopupStyle() {
        if (!this._popup || !this._settings)
            return;

        const palette = this._getThemePalette();
        const typo = this._getTypography();
        const width = this._settings.get_int('popup-width');
        const radius = this._settings.get_int('border-radius');

        this._popup.set_style(
            `background-color: ${palette.bgRgba}; ` +
            `border-color: ${palette.borderColor}; ` +
            `border-radius: ${radius}px; ` +
            `width: ${width}px; ` +
            `font-family: "${typo.fontFamily}", sans-serif; ` +
            `color: ${palette.textColor};`
        );
    }

    _cancelShowTimeout() {
        if (this._showTimeoutId) {
            GLib.Source.remove(this._showTimeoutId);
            this._showTimeoutId = 0;
        }
    }

    _cancelHideTimeout() {
        if (this._hideTimeoutId) {
            GLib.Source.remove(this._hideTimeoutId);
            this._hideTimeoutId = 0;
        }
    }

    _scheduleShow() {
        this._cancelShowTimeout();
        const delay = this._settings.get_int('hover-delay');

        if (delay === 0) {
            if (this._dateMenu?.hover && !this._dateMenu.menu.isOpen)
                this._showPopup();
            return;
        }

        this._showTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            delay,
            () => {
                this._showTimeoutId = 0;
                if (this._dateMenu?.hover && !this._dateMenu.menu.isOpen)
                    this._showPopup();
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _scheduleHide() {
        this._cancelHideTimeout();
        this._hideTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            HIDE_GRACE_MS,
            () => {
                this._hideTimeoutId = 0;
                if (this._dateMenu && this._popup && !this._dateMenu.hover && !this._popup.hover)
                    this._hidePopup(false);
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _showPopup() {
        const now = new Date();
        if (this._settings.get_boolean('show-events'))
            this._ensureEventsLoaded(now);

        this._applyPopupStyle();
        this._renderPopupContent(now);

        this._popup.show();
        this._positionPopup();

        const duration = this._settings.get_int('animation-duration');
        this._popup.remove_all_transitions();

        if (duration === 0) {
            this._popup.opacity = 255;
            return;
        }

        this._popup.ease({
            opacity: 255,
            duration,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _hidePopup(immediate = false) {
        this._cancelShowTimeout();
        this._cancelHideTimeout();
        if (!this._popup || !this._popup.visible)
            return;

        const duration = immediate
            ? 0
            : Math.round(this._settings.get_int('animation-duration') * 0.8);
        this._popup.remove_all_transitions();

        if (duration === 0) {
            this._popup.opacity = 0;
            this._popup.hide();
            return;
        }

        this._popup.ease({
            opacity: 0,
            duration,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (this._popup && this._popup.opacity === 0)
                    this._popup.hide();
            },
        });
    }

    _positionPopup() {
        if (!this._popup || !this._dateMenu)
            return;

        const [panelX, panelY] = this._dateMenu.get_transformed_position();
        const [panelW, panelH] = this._dateMenu.get_transformed_size();
        const monitor = Main.layoutManager.findMonitorForActor(this._dateMenu);

        const [, natW] = this._popup.get_preferred_width(-1);
        const [, natH] = this._popup.get_preferred_height(natW);

        const margin = 8;
        let x = Math.round(panelX + (panelW - natW) / 2);
        x = Math.max(
            monitor.x + margin,
            Math.min(x, monitor.x + monitor.width - natW - margin)
        );

        let y = Math.round(panelY + panelH + 6);
        if (y + natH > monitor.y + monitor.height - margin)
            y = Math.round(panelY - natH - 6);

        this._popup.set_position(x, y);
    }

    _ensureEventsLoaded(date) {
        const dateKey = getDateKey(date);
        const nowMs = Date.now();

        if (this._cache.dateKey === dateKey) {
            if (this._cache.status === 'ok' || this._cache.status === 'loading')
                return;
        }

        const diskEntry = readCachedEvents(dateKey);
        if (diskEntry) {
            this._cache = {
                dateKey,
                status: 'ok',
                isHoliday: diskEntry.isHoliday,
                events: diskEntry.events,
                errorReason: null,
                lastAttemptMs: nowMs,
            };
            return;
        }

        if (
            this._cache.dateKey === dateKey &&
            this._cache.status === 'error' &&
            nowMs - this._cache.lastAttemptMs < RETRY_COOLDOWN_MS
        )
            return;

        if (this._cancellable)
            this._cancellable.cancel();

        this._cancellable = new Gio.Cancellable();
        this._cache = {
            dateKey,
            status: 'loading',
            isHoliday: false,
            events: [],
            errorReason: null,
            lastAttemptMs: nowMs,
        };

        fetchEventsForDate(this._session, date, this._cancellable, result => {
            if (result.cancelled || !this._cache)
                return;

            if (result.ok) {
                this._cache = {
                    dateKey,
                    status: 'ok',
                    isHoliday: result.isHoliday,
                    events: result.events,
                    errorReason: null,
                    lastAttemptMs: Date.now(),
                };
            } else {
                this._cache = {
                    dateKey,
                    status: 'error',
                    isHoliday: false,
                    events: [],
                    errorReason: result.errorReason,
                    lastAttemptMs: Date.now(),
                };
            }

            if (this._popup?.visible) {
                this._renderPopupContent(new Date());
                this._positionPopup();
            }
        });
    }

    _makeLabel(text, styleClass, style = '', rtl = true) {
        const alignCss = rtl ? 'text-align: right;' : 'text-align: left;';
        const label = new St.Label({
            text: rtl ? formatRtl(text) : text,
            style_class: styleClass,
            style: `${alignCss} ${style}`.trim(),
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            text_direction: rtl
                ? Clutter.TextDirection.RTL
                : Clutter.TextDirection.LTR,
        });
        label.clutter_text.line_wrap = true;
        label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        label.clutter_text.line_alignment = rtl
            ? Pango.Alignment.RIGHT
            : Pango.Alignment.LEFT;
        return label;
    }

    _makeDateRow(title, primaryText, secondaryText, palette, typo, cardRadius, isLtr = false) {
        const row = new St.BoxLayout({
            style_class: 'negah-date-row',
            style: `background-color: ${palette.cardBg}; border-radius: ${cardRadius}px;`,
            orientation: Clutter.Orientation.VERTICAL,
            text_direction: Clutter.TextDirection.RTL,
            x_expand: true,
        });

        const header = new St.BoxLayout({
            text_direction: Clutter.TextDirection.RTL,
            x_expand: true,
        });

        const titleLabel = this._makeLabel(
            title,
            'negah-calendar-tag',
            `font-size: ${typo.small}px; color: ${palette.mutedColor};`,
            true
        );

        const numLabel = new St.Label({
            text: secondaryText,
            style_class: 'negah-date-num',
            style: `font-size: ${typo.small}px; color: ${palette.accentColor}; text-align: left;`,
            text_direction: Clutter.TextDirection.LTR,
        });

        header.add_child(titleLabel);
        header.add_child(numLabel);

        row.add_child(header);
        row.add_child(this._makeLabel(
            primaryText,
            'negah-date-main',
            `font-size: ${typo.base}px; color: ${palette.textColor};`,
            !isLtr
        ));
        return row;
    }

    _renderPopupContent(date) {
        this._popup.destroy_all_children();

        const palette = this._getThemePalette();
        const typo = this._getTypography();
        const cardRadius = Math.max(0, this._settings.get_int('border-radius') - 5);

        const showJalali = this._settings.get_boolean('show-jalali');
        const showQamari = this._settings.get_boolean('show-qamari');
        const showGregorian = this._settings.get_boolean('show-gregorian');
        const showEvents = this._settings.get_boolean('show-events');
        const showHolidayBadge = this._settings.get_boolean('show-holiday-badge');
        const showExtra = this._settings.get_boolean('show-additional-description');
        const qamariOffset = this._settings.get_int('qamari-offset');
        const persianDigits = this._settings.get_boolean('persian-digits');

        const dates = getCalendarStrings(date, qamariOffset, persianDigits);
        const isHoliday = showEvents && this._cache.status === 'ok' && this._cache.isHoliday;

        if (isHoliday && showHolidayBadge) {
            const badge = new St.Label({
                text: formatRtl('تعطیل رسمی'),
                style_class: 'negah-holiday-badge',
                style:
                    `background-color: ${palette.holidayBg}; ` +
                    `border-color: ${palette.holidayBorder}; ` +
                    `color: ${palette.holidayColor}; ` +
                    `font-size: ${typo.event}px; ` +
                    `border-radius: ${Math.max(0, cardRadius - 1)}px; ` +
                    'text-align: center;',
                x_align: Clutter.ActorAlign.FILL,
                x_expand: true,
                text_direction: Clutter.TextDirection.RTL,
            });
            badge.clutter_text.line_alignment = Pango.Alignment.CENTER;
            this._popup.add_child(badge);
        }

        const anyCalendar = showJalali || showQamari || showGregorian;
        if (anyCalendar) {
            const datesBox = new St.BoxLayout({
                style_class: 'negah-dates-box',
                orientation: Clutter.Orientation.VERTICAL,
                text_direction: Clutter.TextDirection.RTL,
                x_expand: true,
            });

            if (showJalali) {
                datesBox.add_child(this._makeDateRow(
                    'خورشیدی', dates.jalaliFull, dates.jalaliNum, palette, typo, cardRadius, false
                ));
            }
            if (showQamari) {
                datesBox.add_child(this._makeDateRow(
                    'قمری', dates.qamariFull, dates.qamariNum, palette, typo, cardRadius, false
                ));
            }
            if (showGregorian) {
                datesBox.add_child(this._makeDateRow(
                    'میلادی', dates.gregorianFull, dates.gregorianNum, palette, typo, cardRadius, true
                ));
            }

            this._popup.add_child(datesBox);
        }

        if (anyCalendar && showEvents) {
            this._popup.add_child(new St.Widget({
                style_class: 'negah-separator',
                style: `background-color: ${palette.sepColor};`,
            }));
        }

        if (showEvents) {
            const eventsBox = new St.BoxLayout({
                style_class: 'negah-events-box',
                orientation: Clutter.Orientation.VERTICAL,
                text_direction: Clutter.TextDirection.RTL,
                x_expand: true,
            });

            eventsBox.add_child(this._makeLabel(
                'مناسبت‌های امروز',
                'negah-section-title',
                `font-size: ${typo.small}px; color: ${palette.mutedColor};`,
                true
            ));

            if (this._cache.status === 'loading') {
                eventsBox.add_child(this._makeLabel(
                    'در حال دریافت مناسبت‌ها...',
                    'negah-muted',
                    `font-size: ${typo.event}px; color: ${palette.mutedColor};`,
                    true
                ));
            } else if (this._cache.status === 'error') {
                eventsBox.add_child(this._makeLabel(
                    'دسترسی به سرویس time.ir امکان‌پذیر نبود. جزئیات در گزارش خطا ثبت شد.',
                    'negah-muted',
                    `font-size: ${typo.event}px; color: ${palette.mutedColor};`,
                    true
                ));
            } else if (this._cache.events.length === 0) {
                eventsBox.add_child(this._makeLabel(
                    'مناسبتی برای امروز ثبت نشده است.',
                    'negah-muted',
                    `font-size: ${typo.event}px; color: ${palette.mutedColor};`,
                    true
                ));
            } else {
                for (const ev of this._cache.events) {
                    const desc = (ev.description || '').trim();
                    const extra = showExtra ? (ev.additional_description || '').trim() : '';
                    if (!desc)
                        continue;

                    const text = extra ? `• ${desc} (${extra})` : `• ${desc}`;
                    const cls = ev.is_holiday
                        ? 'negah-event-item negah-event-holiday'
                        : 'negah-event-item';
                    const color = ev.is_holiday ? palette.holidayColor : palette.eventTextColor;

                    eventsBox.add_child(this._makeLabel(
                        text,
                        cls,
                        `font-size: ${typo.event}px; color: ${color};`,
                        true
                    ));
                }
            }

            this._popup.add_child(eventsBox);
        }

        if (!anyCalendar && !showEvents) {
            this._popup.add_child(this._makeLabel(
                'هیچ موردی در تنظیمات فعال نیست.',
                'negah-muted',
                `font-size: ${typo.event}px; color: ${palette.mutedColor};`,
                true
            ));
        }

        const footer = new St.Label({
            text: formatRtl('برای باز کردن پنجره تعاملی کلیک کنید ↗'),
            style_class: 'negah-footer-hint',
            style:
                `font-size: ${Math.max(8, typo.small - 1)}px; ` +
                `color: ${palette.accentColor}; ` +
                `background-color: ${palette.accentBg}; ` +
                `border-radius: ${Math.max(0, cardRadius - 2)}px; ` +
                'text-align: center;',
            x_align: Clutter.ActorAlign.FILL,
            x_expand: true,
            text_direction: Clutter.TextDirection.RTL,
        });
        footer.clutter_text.line_alignment = Pango.Alignment.CENTER;
        this._popup.add_child(footer);
    }
}
