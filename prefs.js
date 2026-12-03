import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const THEME_PRESETS = [
    {id: 'dark', label: 'Dark'},
    {id: 'light', label: 'Light'},
    {id: 'custom', label: 'Custom'},
];

const ALL_KEYS = [
    'font-family',
    'font-size',
    'theme-preset',
    'accent-color',
    'holiday-color',
    'background-color',
    'text-color',
    'background-opacity',
    'popup-width',
    'border-radius',
    'show-jalali',
    'show-qamari',
    'show-gregorian',
    'qamari-offset',
    'persian-digits',
    'show-events',
    'show-holiday-badge',
    'show-additional-description',
    'hover-delay',
    'animation-duration',
];

function rgbaToHex(rgba) {
    const toHex = v => Math.round(Math.max(0, Math.min(1, v)) * 255)
        .toString(16)
        .padStart(2, '0');
    return `#${toHex(rgba.red)}${toHex(rgba.green)}${toHex(rgba.blue)}`;
}

function addSwitchRow(group, settings, key, title, subtitle = '') {
    const row = new Adw.SwitchRow({title, subtitle});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    group.add(row);
    return row;
}

function addSpinRow(group, settings, key, title, subtitle, min, max, step = 1) {
    const adjustment = new Gtk.Adjustment({
        lower: min,
        upper: max,
        step_increment: step,
        page_increment: step * 5,
        value: settings.get_int(key),
    });

    const row = new Adw.SpinRow({
        title,
        subtitle,
        adjustment,
        numeric: true,
    });

    let syncing = false;

    row.connect('notify::value', () => {
        if (syncing)
            return;
        const val = Math.round(row.get_value());
        if (val !== settings.get_int(key))
            settings.set_int(key, val);
    });

    settings.connect(`changed::${key}`, () => {
        syncing = true;
        row.set_value(settings.get_int(key));
        syncing = false;
    });

    group.add(row);
    return row;
}

function addColorRow(group, settings, key, title, subtitle = '') {
    const row = new Adw.ActionRow({title, subtitle});

    const button = new Gtk.ColorDialogButton({
        dialog: new Gtk.ColorDialog({
            title,
            with_alpha: false,
        }),
        valign: Gtk.Align.CENTER,
    });

    const applyFromSettings = () => {
        const rgba = new Gdk.RGBA();
        if (!rgba.parse(settings.get_string(key)))
            rgba.parse('#8ab4f8');
        button.set_rgba(rgba);
    };

    let syncing = false;
    applyFromSettings();

    button.connect('notify::rgba', () => {
        if (syncing)
            return;
        const hex = rgbaToHex(button.get_rgba());
        if (hex.toLowerCase() !== settings.get_string(key).toLowerCase())
            settings.set_string(key, hex);
    });

    settings.connect(`changed::${key}`, () => {
        syncing = true;
        applyFromSettings();
        syncing = false;
    });

    row.add_suffix(button);
    row.activatable_widget = button;
    group.add(row);
    return row;
}

export default class NegahPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;
        window.set_default_size(580, 680);

        // ── Page 1: Appearance ─────────────────────────────────────────────
        const appearancePage = new Adw.PreferencesPage({
            title: 'Appearance',
            icon_name: 'preferences-desktop-appearance-symbolic',
        });
        window.add(appearancePage);

        const typoGroup = new Adw.PreferencesGroup({title: 'Typography'});
        appearancePage.add(typoGroup);

        const fontRow = new Adw.ActionRow({
            title: 'Font Family',
            subtitle: 'Typeface used across the popup (e.g. Vazirmatn)',
        });
        const fontButton = new Gtk.FontDialogButton({
            dialog: new Gtk.FontDialog({title: 'Select Font Family'}),
            level: Gtk.FontLevel.FAMILY,
            use_font: true,
            valign: Gtk.Align.CENTER,
        });

        const applyFontFromSettings = () => {
            const family = settings.get_string('font-family') || 'Vazirmatn';
            fontButton.set_font_desc(Pango.FontDescription.from_string(family));
        };

        let syncingFont = false;
        applyFontFromSettings();

        fontButton.connect('notify::font-desc', () => {
            if (syncingFont)
                return;
            const family = fontButton.get_font_desc()?.get_family();
            if (family && family !== settings.get_string('font-family'))
                settings.set_string('font-family', family);
        });

        settings.connect('changed::font-family', () => {
            syncingFont = true;
            applyFontFromSettings();
            syncingFont = false;
        });

        fontRow.add_suffix(fontButton);
        fontRow.activatable_widget = fontButton;
        typoGroup.add(fontRow);

        addSpinRow(
            typoGroup,
            settings,
            'font-size',
            'Base Font Size',
            'Main date font size in pixels; labels and events scale automatically',
            9,
            24,
            1
        );

        const colorsGroup = new Adw.PreferencesGroup({title: 'Colors & Theme'});
        appearancePage.add(colorsGroup);

        const themeModel = new Gtk.StringList();
        for (const preset of THEME_PRESETS)
            themeModel.append(preset.label);

        const themeRow = new Adw.ComboRow({
            title: 'Theme Preset',
            subtitle: 'Choose Dark, Light, or set your own surface colors',
            model: themeModel,
        });

        const applyThemeFromSettings = () => {
            const current = settings.get_string('theme-preset');
            const idx = THEME_PRESETS.findIndex(p => p.id === current);
            themeRow.set_selected(idx >= 0 ? idx : 0);
        };

        let syncingTheme = false;
        applyThemeFromSettings();

        colorsGroup.add(themeRow);

        addColorRow(
            colorsGroup,
            settings,
            'accent-color',
            'Accent Color',
            'Used for the big day highlight and accent elements'
        );
        addColorRow(
            colorsGroup,
            settings,
            'holiday-color',
            'Holiday Color',
            'Used for the official holiday badge and holiday events'
        );

        const bgColorRow = addColorRow(
            colorsGroup,
            settings,
            'background-color',
            'Background Color',
            'Active when Theme Preset is set to Custom'
        );
        const textColorRow = addColorRow(
            colorsGroup,
            settings,
            'text-color',
            'Text Color',
            'Active when Theme Preset is set to Custom'
        );

        const syncCustomColorSensitivity = () => {
            const isCustom = settings.get_string('theme-preset') === 'custom';
            bgColorRow.set_sensitive(isCustom);
            textColorRow.set_sensitive(isCustom);
        };
        syncCustomColorSensitivity();

        themeRow.connect('notify::selected', () => {
            if (syncingTheme)
                return;
            const preset = THEME_PRESETS[themeRow.get_selected()];
            if (preset && preset.id !== settings.get_string('theme-preset'))
                settings.set_string('theme-preset', preset.id);
        });

        settings.connect('changed::theme-preset', () => {
            syncingTheme = true;
            applyThemeFromSettings();
            syncingTheme = false;
            syncCustomColorSensitivity();
        });

        addSpinRow(
            colorsGroup,
            settings,
            'background-opacity',
            'Background Opacity (%)',
            'Transparency level of the popup card',
            40,
            100,
            2
        );

        const layoutGroup = new Adw.PreferencesGroup({title: 'Layout'});
        appearancePage.add(layoutGroup);

        addSpinRow(
            layoutGroup,
            settings,
            'popup-width',
            'Popup Width (px)',
            'Width of the hover card',
            240,
            520,
            10
        );
        addSpinRow(
            layoutGroup,
            settings,
            'border-radius',
            'Corner Radius (px)',
            'Roundness of the popup corners',
            0,
            28,
            1
        );

        // ── Page 2: Calendars & Behavior ───────────────────────────────────
        const behaviorPage = new Adw.PreferencesPage({
            title: 'Calendars & Behavior',
            icon_name: 'x-office-calendar-symbolic',
        });
        window.add(behaviorPage);

        const calGroup = new Adw.PreferencesGroup({title: 'Calendars'});
        behaviorPage.add(calGroup);

        addSwitchRow(calGroup, settings, 'show-jalali', 'Solar Hijri (خورشیدی)');
        addSwitchRow(calGroup, settings, 'show-qamari', 'Lunar Hijri (قمری)');
        addSwitchRow(calGroup, settings, 'show-gregorian', 'Gregorian (میلادی)');
        addSpinRow(
            calGroup,
            settings,
            'qamari-offset',
            'Lunar Hijri Day Offset',
            'Adjust ±1 or ±2 days to match Iran’s official crescent sighting (استهلال)',
            -2,
            2,
            1
        );
        addSwitchRow(
            calGroup,
            settings,
            'persian-digits',
            'Use Persian Numerals',
            'Display ۰–۹ instead of 0–9 for dates and events'
        );

        const eventsGroup = new Adw.PreferencesGroup({title: 'Occasions & Holidays'});
        behaviorPage.add(eventsGroup);

        addSwitchRow(
            eventsGroup,
            settings,
            'show-events',
            'Show Daily Occasions',
            'Fetch Iranian calendar occasions and holidays from holidayapi.ir'
        );
        addSwitchRow(
            eventsGroup,
            settings,
            'show-holiday-badge',
            'Show Official Holiday Banner',
            'Highlight official public holidays at the top of the popup'
        );
        addSwitchRow(
            eventsGroup,
            settings,
            'show-additional-description',
            'Show Additional Notes',
            'Include normalized event dates in parentheses when available'
        );

        const interactionGroup = new Adw.PreferencesGroup({title: 'Interaction'});
        behaviorPage.add(interactionGroup);

        const hoverAdjustment = new Gtk.Adjustment({
            lower: 0,
            upper: 10,
            step_increment: 0.1,
            page_increment: 0.5,
            value: settings.get_int('hover-delay') / 1000,
        });

        const hoverRow = new Adw.SpinRow({
            title: 'Hover Tolerance (seconds)',
            subtitle: 'Time the pointer must rest on the clock before the popup appears',
            adjustment: hoverAdjustment,
            digits: 1,
            numeric: true,
        });

        let syncingHover = false;

        hoverRow.connect('notify::value', () => {
            if (syncingHover)
                return;
            const ms = Math.round(hoverRow.get_value() * 1000);
            if (ms !== settings.get_int('hover-delay'))
                settings.set_int('hover-delay', ms);
        });

        settings.connect('changed::hover-delay', () => {
            syncingHover = true;
            hoverRow.set_value(settings.get_int('hover-delay') / 1000);
            syncingHover = false;
        });

        interactionGroup.add(hoverRow);

        addSpinRow(
            interactionGroup,
            settings,
            'animation-duration',
            'Fade Duration (ms)',
            'Set to 0 to disable fade animations',
            0,
            400,
            20
        );

        const resetGroup = new Adw.PreferencesGroup();
        behaviorPage.add(resetGroup);

        const resetRow = new Adw.ActionRow({
            title: 'Reset All Settings',
            subtitle: 'Restore default colors, typography, and calendar options',
        });
        const resetButton = new Gtk.Button({
            label: 'Reset',
            valign: Gtk.Align.CENTER,
        });
        resetButton.add_css_class('destructive-action');
        resetButton.connect('clicked', () => {
            for (const key of ALL_KEYS)
                settings.reset(key);
        });

        resetRow.add_suffix(resetButton);
        resetGroup.add(resetRow);
    }
}
