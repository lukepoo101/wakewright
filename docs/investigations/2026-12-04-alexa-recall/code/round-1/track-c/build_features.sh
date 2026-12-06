#!/bin/bash
# Decode backgrounds, then build all feature sets (idempotent). Run from this folder after the
# downloads described in the README are in $TC_ROOT/data/dl (TC_ROOT defaults to .).
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/mww-env.sh"
python "$HERE/prep_backgrounds.py"
python "$HERE/features.py" real --aug std
python "$HERE/features.py" real --aug light
python "$HERE/filter_synth_neg.py"
python "$HERE/features.py" synth
echo "$(date -Is) FEATURES DONE"
