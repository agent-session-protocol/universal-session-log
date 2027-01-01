#!/bin/bash
# Package existing release binaries. With usl-layerfs check, both are under
# the same external CARGO_TARGET_DIR. No builds or package downloads here.
set -euo pipefail
[[ $(uname -s) == Darwin ]] || { echo "macOS is required" >&2; exit 1; }
root="$(cd "$(dirname "$0")/.." && pwd)"
if [[ ${1:-} == --out || ${1:-} == --out-dir ]]; then shift; fi
[[ $# == 1 ]] || { echo "Usage: $0 [--out] <output directory or path/SESDB.app>" >&2; exit 2; }
case "$1" in
  *.app) destination=$1 ;;
  *) destination="$1/SESDB.app" ;;
esac
[[ ! -e "$destination" && ! -L "$destination" ]] || { echo "Refusing to overwrite $destination" >&2; exit 1; }
daemon="${CARGO_TARGET_DIR:-$root/target}/release/sesdbd"
desktop="${CARGO_TARGET_DIR:-$root/crates/sesdb-desktop/target}/release/sesdb-desktop"
for file in "$daemon" "$desktop"; do
  [[ -x "$file" ]] || { echo "Build the release executable first: $file" >&2; exit 1; }
done
dir=$(dirname "$destination")
mkdir -p "$dir"
stage=$(mktemp -d "$dir/.sesdb-bundle.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
app="$stage/SESDB.app"
mac="$app/Contents/MacOS"
mkdir -p "$mac" "$app/Contents/Resources"
install -m 644 "$root/crates/sesdb-desktop/THIRD_PARTY_NOTICES" "$app/Contents/Resources/"
install -m 755 "$daemon" "$desktop" "$mac/"
for file in "$mac/sesdbd" "$mac/sesdb-desktop"; do
  strip -S -x "$file"
  codesign --force --timestamp=none --sign - "$file"
done
# The ICNS ic09 chunk stores a 512x512 PNG as-is.
python3 - "$root/crates/sesdb-desktop/icons/icon.png" "$app" <<'PY'
import pathlib, plistlib, struct, sys
png = pathlib.Path(sys.argv[1]).read_bytes()
if png[:8] != b"\x89PNG\r\n\x1a\n" or struct.unpack(">IIBB", png[16:26]) != (512,512,8,6):
    raise SystemExit("Expected a 512x512 RGBA icon")
contents = pathlib.Path(sys.argv[2]) / "Contents"
(contents / "Resources/AppIcon.icns").write_bytes(struct.pack(">4sI4sI", b"icns",len(png)+16,b"ic09",len(png)+8)+png)
(contents / "Info.plist").write_bytes(plistlib.dumps({
    "CFBundleDisplayName":"SESDB Workbench","CFBundleName":"SESDB",
    "CFBundleExecutable":"sesdb-desktop","CFBundleIconFile":"AppIcon.icns",
    "CFBundleIdentifier":"dev.usl.sesdb","CFBundlePackageType":"APPL",
    "CFBundleShortVersionString":"0.4.0","CFBundleVersion":"1",
    "CFBundleInfoDictionaryVersion":"6.0","LSMinimumSystemVersion":"11.3",
    "NSHighResolutionCapable":True,"NSPrincipalClass":"NSApplication",
    "NSAppTransportSecurity":{"NSAllowsLocalNetworking":True}
}))
PY
plutil -lint "$app/Contents/Info.plist"
codesign --force --timestamp=none --sign - "$app"
codesign --verify --strict --deep "$app"
mv "$app" "$destination"
python3 - "$destination" <<'PY'
import json, pathlib, sys
path = pathlib.Path(sys.argv[1])
size = sum(p.stat().st_size for p in path.rglob("*") if p.is_file())
print(json.dumps({"app":str(path),"bytes":size,"MiB":round(size/1048576,4),"under25MiB":size<25*1048576}))
PY
