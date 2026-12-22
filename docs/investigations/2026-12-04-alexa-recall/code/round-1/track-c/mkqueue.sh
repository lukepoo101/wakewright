#!/bin/bash
# mkqueue.sh CFG SEED ARCH [make_config args...] -> queue lines for 4 fold models + the all-folds model
# (CFG "synth*" with --real none needs only the all model)
cfg=$1; seed=$2; arch=$3; shift 3
if [[ " $* " == *" --real none "* ]]; then
  echo "${cfg}__s${seed}__all $seed $arch $*"
else
  for k in 0 1 2 3; do echo "${cfg}__s${seed}__f$k $seed $arch $* --exclude-fold $k"; done
  echo "${cfg}__s${seed}__all $seed $arch $*"
fi
