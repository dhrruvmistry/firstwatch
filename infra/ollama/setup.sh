#!/usr/bin/env bash
# Pulls the free local model and creates the firstwatch-qwen3 variant FirstWatch uses by default.
set -euo pipefail
cd "$(dirname "$0")"
ollama pull qwen3:8b
ollama create firstwatch-qwen3 -f Modelfile
