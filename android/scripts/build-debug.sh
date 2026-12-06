#!/bin/bash
# Build de debug na VPS ARM. As ferramentas nativas do SDK (aapt2, zipalign) são
# binários x86_64 oficiais do Google executados via qemu-user (binfmt), usando a
# sysroot x86_64 privada em ~/tools/x86_64-root.
set -euo pipefail
cd "$(dirname "$0")/.."
export ANDROID_HOME=/home/ubuntu/android-sdk
export QEMU_LD_PREFIX=/home/ubuntu/tools/x86_64-root
export PATH=/home/ubuntu/tools/gradle/bin:$PATH
BT=$(ls "$ANDROID_HOME/build-tools" | sort -V | tail -1)
./gradlew --no-daemon assembleDebug \
  -Pandroid.aapt2FromMavenOverride="$ANDROID_HOME/build-tools/$BT/aapt2" "$@"
ls -la build/outputs/apk/debug/
