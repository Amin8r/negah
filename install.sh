#!/usr/bin/env bash
set -euo pipefail

UUID="negah@linux"
PACK_ONLY=false

if [[ "${1:-}" == "--pack-only" ]]; then
    PACK_ONLY=true
fi

for cmd in gnome-extensions glib-compile-schemas; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
        echo "Error: '$cmd' is required but not installed." >&2
        exit 1
    fi
done

echo "Packing ${UUID}..."
gnome-extensions pack --force \
    --extra-source=calendarData.js \
    --extra-source=window.js \
    --schema=schemas/org.gnome.shell.extensions.negah.gschema.xml

ZIP_FILE="${UUID}.shell-extension.zip"

if [[ "$PACK_ONLY" == true ]]; then
    echo "Created ${ZIP_FILE}"
    exit 0
fi

echo "Installing ${ZIP_FILE}..."
gnome-extensions install --force "${ZIP_FILE}"
rm -f "${ZIP_FILE}"

echo ""
echo "Installed ${UUID} successfully."
echo "Next steps:"
echo "  1. Log out and log back in (required on Wayland to load new/updated code)."
echo "  2. Enable the extension:  gnome-extensions enable ${UUID}"
echo "  3. Open settings:         gnome-extensions prefs ${UUID}"
