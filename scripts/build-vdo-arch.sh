#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
root=$PWD
if [[ $(uname -m) != x86_64 ]]; then
  printf '%s\n' 'VDO AppImage packaging currently requires x86_64.' >&2
  exit 1
fi

export PATH="$root/node_modules/.bin:$PATH"
export YOJI_RELEASE=0
export YOJI_APP_ID=dev.vdo.desktop

npm run build:electron
package_version=$(node -p "require('./package.json').version")
image_name="VDO-$package_version-linux-x86_64.AppImage"
electron-builder --linux AppImage --x64 --publish never \
  -c.productName=VDO \
  -c.linux.icon=resources/vdo.png \
  -c.appImage.artifactName="$image_name"

stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
cp "dist/$image_name" "$stage/VDO.AppImage"
cp packaging/arch/{vdo,vdo.desktop,vdo.svg} "$stage/"
arch_version=${package_version//-/_}
sed "s/@VERSION@/$arch_version/" packaging/arch/PKGBUILD.in > "$stage/PKGBUILD"
mkdir -p "$root/dist/arch"
(
  cd "$stage"
  makepkg -g >> PKGBUILD
  PKGDEST="$root/dist/arch" makepkg --force --nodeps
)
