# shellcheck shell=bash
# Source this to activate the micro-wake-word virtualenv ($MWW_VENV) with the CUDA libraries
# from its nvidia-* wheels on LD_LIBRARY_PATH.
. "${MWW_VENV:?set MWW_VENV to the micro-wake-word virtualenv}/bin/activate"
NV="$(python -c "import nvidia,os;print(os.path.dirname(nvidia.__path__[0]))")/nvidia"
LIBS="$(ls -d "$NV"/*/lib | tr '\n' ':')"
export LD_LIBRARY_PATH="$LIBS${LD_LIBRARY_PATH:-}"
export TF_FORCE_GPU_ALLOW_GROWTH=true TF_CPP_MIN_LOG_LEVEL=2
