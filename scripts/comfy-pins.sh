# The ComfyUI and custom node pack versions this repository is verified
# against. `scripts/setup-comfy.sh` sources this file. The Containerfile keeps
# its own ARG defaults, and tests/unit/comfy_pins_test.ts fails when the two
# disagree, so the ComfyUI the tests run is the one the image ships.
#
# A pack is pinned to a commit, not a branch: a pack that moves under you is
# the likeliest source of "it worked last week" (docs/DESIGN-AUDIO.md §6).
#
# A pack is two lines, <NAME>_NODES_REPO and <NAME>_NODES_COMMIT:
# setup-comfy.sh installs every pair it finds here, into a folder named after
# the repository. Give the Containerfile the same two ARGs.

COMFY_VERSION=v0.46.4

# The speech workflows (breeze-tts-clone, breeze-tts-design).
BREEZE_NODES_REPO=https://github.com/Saganaki22/ComfyUI-Breeze-TTS-2.git
BREEZE_NODES_COMMIT=0a7f8db7990439d417f8d04f1629785aa35dd120
