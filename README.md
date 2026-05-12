# pi-ollama-image-bridge

Multimodal bridge for [pi coding agent](https://github.com/earendil-works/pi-mono). Uses Ollama Cloud VL models (qwen3-vl) to describe images, read PDFs, and analyze videos — so text-only models can understand multimodal content.

## Features

- **Auto image intercept**: When you paste an image with a text-only model, it automatically calls qwen3-vl to generate a high-fidelity description with element types, positions, sizes, and styling
- **`pdf_read` tool**: LLM can read PDFs — pages are rendered via pdftoppm, then qwen3-vl extracts all text
- **`video_describe` tool**: LLM can analyze videos — ffmpeg extracts keyframes, qwen3-vl describes scenes, people, and actions
- **Zero config**: Uses the same Ollama Cloud auth token as other pi plugins

## Install

```bash
pi install git:github.com/inouemoby/pi-ollama-image-bridge
```

## Requirements

| Tool | For | Install |
|------|-----|---------|
| (none) | Image descriptions | Built-in |
| `pdftoppm` | PDF reading | `apt install poppler-utils` / `brew install poppler` / MiKTeX |
| `ffmpeg` | Video analysis | `apt install ffmpeg` / `brew install ffmpeg` |

## Commands

| Command | Description |
|---------|-------------|
| `/bridge-model` | Show or change the VL model (default: qwen3-vl:235b) |

## How It Works

```
Text-only model (e.g. deepseek-v4-pro)
         │
    User pastes image / LLM calls pdf_read / LLM calls video_describe
         │
    ollama-image-bridge intercepts
         │
    Content converted to image(s) if needed (PDF pages, video frames)
         │
    Sent to qwen3-vl:235b for description
         │
    Text description injected back into conversation
         │
    Text-only model can now "see" the content
```

## API Auth

Set your Ollama Cloud API key via environment variable:

```bash
export OLLAMA_API_KEY="ollama-sk-..."
```

Or leave unset to use the default pi plugin token.

## Limitations

- **No native video/PDF API**: Ollama Cloud currently only exposes `image_url` and `input_audio` in its API. PDF and video support requires local conversion tools.
- **Video accuracy depends on keyframe sampling**: Only 8 evenly-spaced frames are extracted. Fast actions may be missed.

## License

MIT
