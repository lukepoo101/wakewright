#!/bin/bash
# train.sh NAME SEED ARCH   (config must exist: $TC_ROOT/runs/NAME/training.yaml; TC_ROOT defaults
# to .; MWW_SRC is a micro-wake-word checkout)
# ARCH: base   = upstream notebook mixednet ([5],[7,11],[9,15],[23])
#       stock  = kernel sizes read from the published alexa.tflite ([5],[9],[13],[21])
# Resumable: restores the latest checkpoint; skips if the quantized streaming model exists.
set -u
NAME=$1; SEED=$2; ARCH=${3:-base}
HERE=$(cd "$(dirname "$0")" && pwd)
R="$(cd "${TC_ROOT:-.}" && pwd)/runs/$NAME"
. "$HERE/mww-env.sh"
export MWW_GPU_MEM_MB=${MWW_GPU_MEM_MB:-5000}
OUT="$R/model/tflite_stream_state_internal_quant/stream_state_internal_quant.tflite"
if [ -f "$OUT" ]; then echo "skip $NAME"; exit 0; fi
case "$ARCH" in
  base)  K="[5], [7,11], [9,15], [23]";;
  stock) K="[5], [9], [13], [21]";;
  *) echo "bad arch"; exit 2;;
esac
echo "$ARCH seed=$SEED" > "$R/arch.txt"
cd "${MWW_SRC:?set MWW_SRC}" || exit 2
python "$HERE/run_train.py" "$SEED" --training_config="$R/training.yaml" --train 1 \
  --restore_checkpoint 1 --test_tf_nonstreaming 0 --test_tflite_nonstreaming 0 \
  --test_tflite_nonstreaming_quantized 0 --test_tflite_streaming 0 \
  --test_tflite_streaming_quantized 1 --use_weights best_weights \
  mixednet --pointwise_filters "64,64,64,64" --repeat_in_block "1, 1, 1, 1" \
  --mixconv_kernel_sizes "$K" --residual_connection "0,0,0,0" \
  --first_conv_filters 32 --first_conv_kernel_size 5 --stride 3 >> "$R/train.log" 2>&1
rc=$?
echo "$(date -Is) exit $rc" >> "$R/train.log"
[ -f "$OUT" ] && touch "$R/done"
exit $rc
