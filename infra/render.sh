#!/usr/bin/env bash
# Füllt ${SHIPLI_*} in einer Vorlage aus der Umgebung und gibt sie aus. Fehlt eine Variable, kommt gar nichts heraus
# (-0777: erst die ganze Datei ersetzen, dann ausgeben), damit nie ein halbes Manifest bei kubectl landet.
# Aufruf: infra/render.sh <datei>
set -euo pipefail
[ $# = 1 ] || { echo "usage: infra/render.sh <file>" >&2; exit 2; }
exec perl -0777 -pe 's/\$\{(SHIPLI_\w+)\}/exists $ENV{$1} ? $ENV{$1} : die "$ARGV: \${$1} is missing in the configuration\n"/ge' "$1"
