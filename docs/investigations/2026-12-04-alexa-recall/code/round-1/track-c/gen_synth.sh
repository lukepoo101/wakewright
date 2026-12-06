#!/bin/bash
# Synthetic clips with piper-sample-generator (local GPU, no network).
# Needs: TTS_VENV (a virtualenv with piper-sample-generator's requirements), PIPER_SRC (a
# piper-sample-generator checkout) and the two generator models in $TC_ROOT/data/tts, downloaded
# by hand (see the README): en-us-libritts-high.pt and en_US-libritts_r-medium.pt.
# Output: $TC_ROOT/data/synth/{pos,neg}/<tag>/N.wav at 22.05 kHz; resampled to 16 kHz at feature time.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "${TC_ROOT:-.}" && pwd)
. "${TTS_VENV:?set TTS_VENV}/bin/activate"
export PYTHONPATH=${PIPER_SRC:?set PIPER_SRC}
T="$ROOT/data/tts"; O="$ROOT/data/synth"
cd "$T"
for n in en-us-libritts-high en_US-libritts_r-medium; do
  [ -f "$n.pt" ] || { echo "missing $T/$n.pt (see the README)"; exit 1; }
  cp -n "$PIPER_SRC/models/$n.pt.json" . || true
done
gen() { # text tag n model maxspk
  local out="$O/$2"
  if [ -f "$out.done" ]; then echo "skip $2"; return; fi
  rm -rf "$out"; mkdir -p "$out"
  python -m piper_sample_generator "$1" --model "$T/$4.pt" --max-samples "$3" --batch-size 100 \
    --max-speakers "$5" --slerp-weights 0.3 0.5 0.7 --length-scales 0.8 0.9 1.0 1.1 1.25 \
    --noise-scales 0.667 0.8 0.98 --noise-scale-ws 0.7 0.8 0.95 --output-dir "$out" 2>&1 | grep -v DEBUG | tail -1
  touch "$out.done"; echo "$(date -Is) $2 $(ls "$out" | wc -l)"
}
# positives: punctuation changes prosody
i=0
for txt in "Alexa." "Alexa!" "Alexa?" "Alexa," "alexa" "Alexa..."; do
  gen "$txt" "pos/hi_$i" 3500 en-us-libritts-high 800
  gen "$txt" "pos/rm_$i" 3500 en_US-libritts_r-medium 800
  i=$((i+1))
done
# sound-alike / partial negatives (word list in neg_phrases.txt)
i=0
while IFS= read -r txt; do
  [ -z "$txt" ] && continue
  gen "$txt" "neg/hi_$i" 500 en-us-libritts-high 800
  gen "$txt" "neg/rm_$i" 500 en_US-libritts_r-medium 800
  echo "$i	$txt" >> "$O/neg_index.tsv.tmp"
  i=$((i+1))
done < "$HERE/neg_phrases.txt"
sort -u -n "$O/neg_index.tsv.tmp" > "$O/neg_index.tsv"
echo "$(date -Is) SYNTH DONE"
