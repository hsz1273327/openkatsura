# Official `llama.cpp` (GGUF Local Runtime) Provider Plugin

Connects OpenKatsura to a local `llama-server` (and optional sibling `whisper.cpp` / GGUF TTS audio servers) using OpenKatsura's typed `local-runtime` provider contract.

## Features
- Probes `/health`, `/props`, and `/slots` on `llama-server` to detect the loaded GGUF model, context window (`n_ctx`), parallel slot count, and multimodal `mmproj` vision/audio capabilities.
- Adapts `runtimePolicy.maxConcurrentRequests` automatically from `/slots` and binds `chat`, `judge`, `speechRecognition`, and `speechGeneration` to a shared `hardwareAnchorKey` (`local-gpu:llama-cpp`) so concurrent workloads never OOM your local GPU.
- Keeps OpenKatsura core completely free of vendor-specific local runtime code (third-party `Ollama` / `LM Studio` / `vLLM` plugins can follow this exact template).

## Example `llama-server` Launch
```bash
llama-server -m /path/to/model.gguf --port 8080 --parallel 2
# With multimodal audio/vision mmproj:
llama-server -m /path/to/model.gguf --mmproj /path/to/mmproj.gguf --port 8080 --parallel 2
```
