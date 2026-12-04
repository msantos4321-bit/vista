#!/usr/bin/env bash
# Prueba la APK recién compilada en un emulador: que abra sin cerrarse y que la librería de YouTube funcione.
set -u
BT=$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)
U=$(ls app/build/outputs/apk/release/*.apk | head -1)
T="$RUNNER_TEMP/prueba"; mkdir -p "$T"
keytool -genkeypair -keystore "$T/p.jks" -storepass prueba -keypass prueba -alias p -keyalg RSA -keysize 2048 -validity 2 -dname "CN=prueba" >/dev/null 2>&1
"$BT/zipalign" -p -f 4 "$U" "$T/a.apk"
"$BT/apksigner" sign --ks "$T/p.jks" --ks-pass pass:prueba --key-pass pass:prueba --out "$T/prueba.apk" "$T/a.apk"
adb install -r "$T/prueba.apk" || { echo "::error::No se pudo instalar en el emulador"; exit 1; }
adb logcat -c
adb shell am start -n com.mauricio.vista/.MainActivity --ez vista_selftest true
for i in $(seq 1 45); do
  sleep 2
  adb logcat -d -s VistaSelfTest:* | grep -q "FIN" && break
done
sleep 5
adb logcat -d > "$T/logcat.txt"
echo "----- Prueba de YouTube -----"
grep "VistaSelfTest" "$T/logcat.txt" | head -40
FAIL=0
if grep -q "FATAL EXCEPTION" "$T/logcat.txt"; then
  echo "::error::La app se cerró en el emulador"; grep -A40 "FATAL EXCEPTION" "$T/logcat.txt" | head -60 | while IFS= read -r l; do echo "::error::$l"; done; FAIL=1
fi
if ! adb shell pidof com.mauricio.vista >/dev/null; then echo "::error::La app no siguió abierta"; FAIL=1; fi
if grep -q "VistaSelfTest.*ROTO" "$T/logcat.txt"; then
  echo "::error::La librería de YouTube no funciona con el código optimizado"; grep -A30 "ROTO" "$T/logcat.txt" | head -40 | while IFS= read -r l; do echo "::error::$l"; done; FAIL=1
fi
grep "VistaSelfTest.*NSIG" "$T/logcat.txt" | head -2 | while IFS= read -r l; do echo "::warning::$l"; done
grep "VistaSelfTest.*OK\|VistaSelfTest.*RED" "$T/logcat.txt" | head -5 | while IFS= read -r l; do echo "::notice::$l"; done
grep -E "Choreographer.*Skipped|ANR in com.mauricio" "$T/logcat.txt" | head -5 | while IFS= read -r l; do echo "::notice::$l"; done
exit $FAIL
