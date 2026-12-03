#!/usr/bin/env bash
# Provision a real ComfyUI for the contract check (docs/HARDWARE-CHECKLIST.md).
#
# CPU only, one pinned ComfyUI, one small checkpoint: enough to run the whole
# pipeline for real without a GPU. Nothing here lands inside the repository —
# the install lives in $FORGEUI_COMFY_HOME (default ~/.forgeui-comfy) so the
# multi-gigabyte parts stay out of git.
#
# Re-running is safe: each step is skipped when its result is already there.
#
# FORGEUI_COMFY_CHECKPOINT=0 skips the SD 1.5 download. Checking the bundled
# graphs (tests/contract/bundled_graphs_test.ts) needs no weights at all, so
# the pull-request CI job provisions without it.
set -euo pipefail

# The ComfyUI and node pack versions this repository is verified against.
# The Containerfile keeps the same values as ARG defaults, and
# tests/unit/comfy_pins_test.ts fails when the two disagree, so the ComfyUI
# the tests run is the one the image ships. A pack is pinned to a commit, not
# a branch: a pack that moves under you is the likeliest source of "it worked
# last week" (docs/DESIGN-AUDIO.md §6).
COMFY_VERSION=v0.46.4
# The speech workflows (breeze-tts-clone, breeze-tts-design).
BREEZE_NODES_REPO=https://github.com/Saganaki22/ComfyUI-Breeze-TTS-2.git
BREEZE_NODES_COMMIT=0a7f8db7990439d417f8d04f1629785aa35dd120

COMFY_VERSION="${FORGEUI_COMFY_VERSION:-$COMFY_VERSION}"
WANT_CHECKPOINT="${FORGEUI_COMFY_CHECKPOINT:-1}"
COMFY_HOME="${FORGEUI_COMFY_HOME:-$HOME/.forgeui-comfy}"
COMFY_DIR="$COMFY_HOME/ComfyUI"
VENV_DIR="$COMFY_HOME/venv"
PYTHON="${FORGEUI_PYTHON:-python3}"

# Stable Diffusion 1.5, fp16: ~2 GB, and the smallest checkpoint that produces
# a real image on a CPU in seconds. Comfy-Org mirrors the original weights.
MODEL_REPO="Comfy-Org/stable-diffusion-v1-5-archive"
MODEL_FILE="v1-5-pruned-emaonly-fp16.safetensors"
MODEL_DIR="$COMFY_DIR/models/checkpoints"

step() { printf '\n\033[1m==> %s\033[0m\n' "$1"; }

step "ComfyUI $COMFY_VERSION in $COMFY_DIR"
if [ -d "$COMFY_DIR/.git" ]; then
  current="$(git -C "$COMFY_DIR" describe --tags --always 2>/dev/null || echo unknown)"
  if [ "$current" != "$COMFY_VERSION" ]; then
    echo "checked out $current, moving to $COMFY_VERSION"
    git -C "$COMFY_DIR" fetch --depth 1 origin "refs/tags/$COMFY_VERSION:refs/tags/$COMFY_VERSION"
    git -C "$COMFY_DIR" checkout --quiet "$COMFY_VERSION"
  else
    echo "already at $COMFY_VERSION"
  fi
else
  mkdir -p "$COMFY_HOME"
  git clone --depth 1 --branch "$COMFY_VERSION" \
    https://github.com/comfyanonymous/ComfyUI.git "$COMFY_DIR"
fi

step "Python environment in $VENV_DIR"
if [ ! -x "$VENV_DIR/bin/python" ]; then
  if ! "$PYTHON" -c 'import ensurepip' >/dev/null 2>&1; then
    echo "$PYTHON cannot create virtual environments." >&2
    echo "On Debian/Ubuntu: sudo apt-get install -y python3-venv" >&2
    exit 1
  fi
  "$PYTHON" -m venv "$VENV_DIR"
fi
"$VENV_DIR/bin/python" -m pip install --quiet --upgrade pip

# The CPU wheels first and from PyTorch's own index: ComfyUI's requirements
# name torch/torchvision/torchaudio without pins, so an unsatisfied one would
# drag in the multi-gigabyte CUDA build.
step "PyTorch (CPU wheels)"
"$VENV_DIR/bin/python" -m pip install --quiet \
  --index-url https://download.pytorch.org/whl/cpu \
  torch torchvision torchaudio

step "ComfyUI requirements"
"$VENV_DIR/bin/python" -m pip install --quiet -r "$COMFY_DIR/requirements.txt"

# The custom node packs the bundled workflows use, at the pins above. Only each pack's own requirements are installed: like the
# Containerfile, nothing here lets a pack touch torch.
install_pack() {
  local name="$1" repo="$2" commit="$3"
  local dir="$COMFY_DIR/custom_nodes/$name"
  step "Node pack $name @ ${commit:0:7}"
  if [ ! -d "$dir/.git" ]; then
    git clone --quiet "$repo" "$dir"
  fi
  if [ "$(git -C "$dir" rev-parse HEAD)" != "$commit" ]; then
    git -C "$dir" fetch --quiet origin
    git -C "$dir" checkout --quiet "$commit"
  fi
  if [ -f "$dir/requirements.txt" ]; then
    "$VENV_DIR/bin/python" -m pip install --quiet -r "$dir/requirements.txt"
  fi
}
install_pack ComfyUI-Breeze-TTS-2 "$BREEZE_NODES_REPO" "$BREEZE_NODES_COMMIT"

step "Checkpoint $MODEL_FILE"
mkdir -p "$MODEL_DIR"
if [ "$WANT_CHECKPOINT" = "0" ]; then
  echo "skipped (FORGEUI_COMFY_CHECKPOINT=0)"
elif [ -s "$MODEL_DIR/$MODEL_FILE" ]; then
  echo "already downloaded ($(du -h "$MODEL_DIR/$MODEL_FILE" | cut -f1))"
else
  curl -fL --retry 3 --retry-delay 2 -C - --progress-bar \
    -o "$MODEL_DIR/$MODEL_FILE.part" \
    "https://huggingface.co/$MODEL_REPO/resolve/main/$MODEL_FILE?download=true"
  mv "$MODEL_DIR/$MODEL_FILE.part" "$MODEL_DIR/$MODEL_FILE"
fi

step "Ready"
cat <<EOF
ComfyUI   $COMFY_VERSION  $COMFY_DIR
python    $("$VENV_DIR/bin/python" --version)
torch     $("$VENV_DIR/bin/python" -c 'import torch; print(torch.__version__)')
model     $(ls "$MODEL_DIR/$MODEL_FILE" 2>/dev/null || echo "none (FORGEUI_COMFY_CHECKPOINT=0)")

  deno task test:comfy     the contract check, against this install
  deno task test:comfy:graphs   every bundled workflow, validated (no weights needed)
  deno task comfy:serve    run it in the foreground and print its URL

Both start ComfyUI themselves; set FORGEUI_COMFY_HOME if you moved the
install, or FORGEUI_COMFY_URL to point the tests at a ComfyUI of your own.
EOF
