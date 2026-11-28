# Negah — نگاه

A lightweight GNOME Shell extension that shows today's **Solar Hijri (خورشیدی)**, **Lunar Hijri (قمری)**, and **Gregorian (میلادی)** dates along with Iranian occasions and official holidays whenever you hover over the top-bar clock.

افزونه سبک گنوم که با قرار گرفتن ماوس روی تاریخ در نوار بالای دسکتاپ، تاریخ خورشیدی، قمری و میلادی را به همراه مناسبت‌ها و تعطیلات رسمی ایران نمایش می‌دهد.

<!-- Uncomment after adding a screenshot:
<p align="center">
  <img src="assets/demo.png" alt="Negah Preview" width="420">
</p>
-->

## Features

- **Hover popup on the native GNOME clock** — no extra tray icon or background daemon.
- **Full RTL Persian layout** — aligns cleanly right-to-left even on English system locales.
- **Interactive GTK4 / Adwaita window** — click the popup (or right/middle-click the top-bar clock) to browse previous/next days, copy dates, refresh occasions, or inspect debug logs.
- **Offline-friendly & disk cached** — dates are computed locally and daily occasions are cached in `~/.cache/negah@linux/events-cache.json`. If the occasions API is unreachable, dates still display normally and failure reasons are logged to `~/.cache/negah@linux/debug.log`.
- **Customizable preferences** — font family (defaults to Vazirmatn), font size, Dark/Light/Custom themes, accent & holiday colors, opacity, popup width, corner radius, ±2 day Lunar Hijri offset (استهلال), Persian/Latin digits, and hover/animation timing.

## Compatibility

- GNOME Shell **48, 49, 50, 51** (Wayland & X11)
- Requires `gjs`, `gtk4`, `libadwaita`, and `libsoup3` (included by default on modern GNOME desktops)
- Recommended Persian font: [Vazirmatn](https://github.com/rastikerdar/vazirmatn)

## Installation

### From GitHub Releases (easiest)

1. Download `negah@linux.shell-extension.zip` from the [Releases](https://github.com/Amin8r/negah/releases/latest) page.
2. Install it:
   ```bash
   gnome-extensions install --force negah@linux.shell-extension.zip
   ```
3. Log out and log back in (Wayland), then enable it:
   ```bash
   gnome-extensions enable negah@linux
   ```

### From Source

```bash
git clone https://github.com/Amin8r/negah.git
cd negah
./install.sh
```

Then log out and log back in, and run:

```bash
gnome-extensions enable negah@linux
```

## Usage

- **Hover** over the top-bar date/clock to show the popup.
- **Click the popup** (or **right-click / middle-click** the top-bar clock) to open the interactive window.
- **Open settings** via Extension Manager or:
  ```bash
  gnome-extensions prefs negah@linux
  ```
- **Debug logs:** Click the terminal icon in the interactive window, or inspect `~/.cache/negah@linux/debug.log`.

## Uninstall

```bash
gnome-extensions uninstall negah@linux
rm -rf ~/.cache/negah@linux
```

## Credits

- Inspired by the Windows app [ayub-kokabi/segah](https://github.com/ayub-kokabi/segah)
- Iranian holidays and occasions data: [holidayapi.ir](https://holidayapi.ir/) (sourced from `time.ir`)

## License

[GPL-3.0](LICENSE)
