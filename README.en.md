# PrismUI

[日本語](README.md) | English

A web UI for image generation that uses ComfyUI / Stable Diffusion WebUI Forge Neo as the generation engine and Ollama as the LLM.
History on the left, the canvas in the middle and a workbench on the right: you can write prompts, generate, and organize your saved images and models, all in one place.

ComfyUI / Forge Neo do the actual generation. PrismUI handles everything before and after: writing, sending, saving and organizing.
Both backends use the same screen and the same prompt syntax.

The UI is available in English and Japanese. It follows your browser's language, and you can change it in Settings. The screenshots below show the Japanese UI.

![Studio (generation screen)](.github/images/studio.png)

## Features

- **Two backends, one UI**: use ComfyUI and Forge Neo from the same screen with the same prompt syntax
- **Profiles**: switch between SDXL / Anima / Krea 2. Folders and generation settings are remembered per profile
- **A prompt editor that is easy to write in**: syntax colors, Danbooru tag completion (also searchable in Japanese), dictionary and wildcards, comments, weight up/down
- **Generation queue**: queue the next job while one is generating
- **img2img / inpaint / ADetailer**: work the same on ComfyUI and Forge Neo, with no extensions needed
- **LLM (Ollama)**: turn tags into natural sentences, create tags from a description, organize a prompt
- **Gallery**: search and filter saved images, keyboard control, a rejects bin, PNG Info reading
- **Model management**: list, organize and delete local models; fetch info from Civitai and download
- **Auto VRAM**: when you run ComfyUI and Forge Neo (and Ollama) side by side, frees only as much memory from the other one as needed

## Requirements

- **Windows 10 / 11**
- [uv](https://docs.astral.sh/uv/) (uv takes care of Python and the rest)
  - `start.bat` asks first and then installs it inside the PrismUI folder (`.tools`). A uv already on your PC is not used. Nothing system-wide is changed
- Generation engine: [ComfyUI](https://github.com/comfyanonymous/ComfyUI) or [Stable Diffusion WebUI Forge Neo](https://github.com/Haoming02/sd-webui-forge-classic/tree/neo) (either one is enough)
- Optional: [Ollama](https://ollama.com/) (for the LLM features)

PrismUI itself does not use the GPU, so it does not take VRAM away from generation.

## Install and launch

### Install from the zip (recommended)

1. Download `PrismUI-x.y.z.zip` from [Releases](https://github.com/fonx-fon/PrismUI/releases/latest)
2. Right-click the zip → "Properties" → check "Unblock" at the bottom and press OK
   - Without this, Windows may show a security warning every time you open `start.bat`
3. Extract it anywhere you like. A `PrismUI` folder is created
   - You choose the image output folder in the first "Quick setup" (the default is `outputs` next to the `PrismUI` folder; it can be changed in Settings later)

### Install with git

```powershell
git clone https://github.com/fonx-fon/PrismUI.git
cd PrismUI
.\start.bat
```

### Launch

1. Start the generation engine(s) you use first (only the one you use is fine)
   - ComfyUI: start with `--preview-method auto` to see previews while generating
   - Forge Neo: start with `--api`
     - If the browser opening on every start bothers you, start with `--nowebui` and set the URL in the "Forge Neo" tab to `http://127.0.0.1:7861`
2. Run `start.bat` and open **http://localhost:7870** in your browser

The first launch downloads what it needs, so it takes a little while.

On the first start, `start.bat` asks whether to install uv. Answer Y and it puts the official uv release (the version PrismUI was tested with) inside the PrismUI folder (`.tools`), together with Python and the caches. A uv or Python already on your PC is not used. Nothing system-wide is changed, so deleting the PrismUI folder removes it all.

## First-time setup

"Quick setup" opens the first time. Point it at your StabilityMatrix folder and it fills in the model folders and the ComfyUI / Forge Neo addresses, and checks for missing launch arguments (such as `--api`) and whether they can be reached. You also choose the image output folder and the wildcards folder there (wildcards folders used by StabilityMatrix extensions are offered if found). You can open it again later from "Settings" → "Quick setup" / "Connection check".

If you don't use StabilityMatrix, set things up by hand:

In "Settings" (top right) → "Models & folders", set the checkpoint and LoRA folders for each profile.
Folders such as VAE are found automatically near those folders if left empty.

**ComfyUI / Forge Neo must be able to see the same folders** (StabilityMatrix's shared model folder works as is).

The ComfyUI / Forge Neo addresses are in the "ComfyUI" and "Forge Neo" tabs, and the Ollama address is in the "LLM (Ollama)" tab.
The image output folder is in "Image saving", the Civitai API key is in "General", and Auto VRAM is in the "VRAM" tab.

## Usage

### Studio (generation screen)

- In the top bar, switch the backend (Comfy / Forge) and the profile (SDXL / Anima / Krea 2), and pick a model
- **Ctrl+Enter** generates. You can queue more while generating
- "Interrupt" stops only the image in progress and moves on to the next. Remove waiting jobs from the queue with ×
- **Save mode**: with "Temp", images are cleaned up automatically on the next launch. Handy for test runs
- **History**: on the far left. "Use these settings" brings back the inputs used for that image
- **PNG Info**: drop an image onto the screen (or press Ctrl+V) to read its prompt and settings
- **Presets**: save and load a whole prompt under a name
- The ⓘ on a model or LoRA card shows details such as trigger words and sample images
- **Shortcut list**: press `?` outside a text field, or use the keyboard button at the top right

### Prompt syntax

| Syntax | Meaning |
|---|---|
| `<lora:name:0.8>` | Use a LoRA |
| `$name` | Dictionary. Replaced with the registered content |
| `__name__` | Wildcard. Picks one line from a txt / yaml in the wildcards folder |
| `{a\|b}` | Pick one of the options |
| `// …` `/* … */` | Comment (not used for generation) |

- **Ctrl+/** toggles a comment
- **Ctrl+↑↓** raises or lowers the weight of the word at the cursor
- Danbooru tag suggestions appear as you type (even when turned off, Ctrl+Space shows them)

#### Where wildcards live

Put a txt (or yaml) file with one option per line in the wildcards folder and use it as `__filename__`. Files in a subfolder are `__folder/filename__`.

- The default folder is `userdata/wildcards` inside PrismUI
- If you already have a `wildcards` folder for an A1111 / Forge extension (such as sd-dynamic-prompts) or ComfyUI's Impact Pack, set that folder in "Settings" → "Models & folders" and it works as is (files are not moved)
- The current folder is shown above the wildcards list in "Prompts". "Open folder" opens it in Explorer

### img2img / inpaint / ADetailer

Switch with `txt2img` / `img2img` / `ADetailer` at the top right.

- **img2img**: redraws an input image. Turn on "Mask" to inpaint, which redraws only the painted area
- **ADetailer**: finds faces and the like automatically and redraws just those parts cleanly. It can also run automatically after generation
  - Bring your own detection models (`.pt` / `.onnx`) and put them in the ADetailer folder

Compare the result with "Original / Generated / Side by side" below the image. Zoom with the wheel and drag to move; in side by side, both sides move together so they show the same spot. Hold `B` to see the original while keeping the zoom (`0` or a double-click goes back to fit).

In mask editing, left-drag paints and right-drag erases. Zoom with the wheel; hold Space (or Ctrl) and drag to pan.
The most-used controls are shown at the bottom of the screen.

![Mask editing for inpaint](.github/images/inpaint.png)

### Prompts

The "Prompts" tab at the top is where you edit dictionary entries, wildcards and presets together.
Missing dictionary entries, LoRAs and the like are listed to the right of the editor.
Right-click an item in the list on the left to insert it into the Studio, copy, duplicate or delete it without opening it.

![Prompts](.github/images/prompts.png)

### Gallery

A list of your saved images. Switch between "Saved", "Temp" and "Rejects".

- Filters: text, date, model, LoRA
- Keyboard: ←→↑↓ to select, `X` to reject, `S` to save a temp image, `Enter` to use these settings, `Space` to view large
- Select many: `Ctrl+click` or `C` for one at a time, `Shift+click` for a range, `Ctrl+A` for everything shown (`Esc` to clear). The bar at the top, or `X` / `S`, then rejects, restores, saves or deletes them all at once
- Compare side by side: select 2–6 images and press "Compare side by side". Wheel zoom and drag move them all together, and each image shows the settings and tags that differ from the others
- Rejected images are not deleted right away. In Settings you can have them deleted automatically after a number of days

![Gallery](.github/images/gallery.png)

### Model management and downloads

- **List**: shows your local models by type; check sizes, add notes, organize
- **Fetch info**: fetches model info and preview images from Civitai
- **Download**: paste a Civitai model URL and it is saved to the right folder.
  Models that require login need a Civitai API key ("Settings" → "General")

### LLM (Ollama)

Use it from the "LLM" button on the prompt editor.

- **Convert to prose**: turns tags into natural English sentences (for Anima)
- **Create from description**: creates tags from a description of a scene (English or Japanese)
- **Organize**: sorts tags by kind. The tags themselves are not changed

Choose the model and whether it thinks at the bottom of the "LLM" button's menu (the same choice is used for every function).

### Auto VRAM

For when you use both ComfyUI and Forge Neo ("Settings" → "VRAM", or "Auto VRAM" in the status bar at the bottom).
When on, it frees memory from the backend not in use only when VRAM runs short, then generates.

## Saving images

PrismUI saves the images (by default to `outputs` next to the PrismUI folder; change it in "Settings" → "Image saving"). They are saved even if the browser is closed.
The current folder is shown at the bottom left of the Gallery, and "Open folder" opens it in Explorer.
The prompt and settings are recorded in the image, so A1111's PNG Info and Civitai can read them as is.

You can change the folder and file names under "File naming" in "Settings" → "Image saving". The syntax is the same as A1111 / Forge.

| Field | Default | Example |
|---|---|---|
| Folder | `[date]` (e.g. `2026-12-06`) | `[date]/[model_name]` |
| File name | `[number]-[seed]` (e.g. `00012-3556442133`) | `[number]-[model_name]-[prompt_words]` |

Tokens: `[number]` (sequence), `[seed]`, `[date]`, `[datetime]`, `[time]`, `[model_name]`, `[prompt_words]`, `[width]`, `[height]`, `[sampler]`, `[steps]`, `[cfg]`, `[profile]`, `[backend]`

- Temp images get this name when you save them
- If the name is taken, `_1` and so on is added. Already saved images are not renamed

## Where data is stored

| Location | Contents | |
|---|---|---|
| `userdata/` | Settings, dictionary, presets, the prompt you are writing, etc. | **Back this up.** It cannot be recovered if lost |
| `.cache/` | Thumbnails, etc. | Safe to delete |
| `userdata/wildcards/` | Wildcards (can be changed in Settings) | |
| `../outputs/` | Generated images (can be changed in Settings) | |
| `logs/` | PrismUI logs (last 5 runs) | Safe to delete |
| `.tools/` | uv and Python installed by PrismUI | Deleting them means installing again |

Up to v1.1.2, the default wildcards folder was `wildcards` next to the PrismUI folder. If there are files there, PrismUI keeps using that folder after the update.

## Updating

Your settings and history (`userdata/`) and the installed uv (`.tools/`) are not in the zip, so overwriting does not remove them. To be safe, back up `userdata/` before updating.

Files that were in the old version but are gone in the new one are moved to `.cache/obsolete/` on the first start after updating (not deleted). Files you edited yourself are left as they are, because their contents differ from what was shipped.

PrismUI checks for new releases once a day and shows a notice in the status bar at the bottom when one is out.

**Updating from the UI**: click "Update" in the notice (also in the "Version" card in Settings). PrismUI downloads and checks the new version, replaces its program files and restarts; the page reloads by itself. You cannot update while images are being generated, an engine is being installed or models are downloading. This works only when PrismUI was started with `start.bat` (if you installed with git, use `git pull` below).

The previous version is kept in `.cache/update/backup-<old version>-<date>/` with the same layout as the PrismUI folder (the `app` folder, `start.bat` and so on; the last 2 updates). If the new version does not start, delete the `app` folder in the PrismUI folder and move the contents of that backup folder back into the PrismUI folder.

You can also update by extracting the zip over the old one.

If you started v1.3.1 or earlier with a uv installed on your PC, the first start after updating asks whether to install uv and sets up Python and packages again in `.tools` (this takes a while, once). The Python and caches that uv left on your PC (`%APPDATA%\uv\python`, `%LOCALAPPDATA%\uv\cache`) are no longer used by PrismUI. If nothing else uses uv, you can delete them.

- **Installed from the zip**: extract the new zip where your current `PrismUI` folder is, and choose "Replace the files"
  - Example: if you use `D:\AI\PrismUI`, extract to `D:\AI`. Windows "Extract All" suggests a folder named after the zip (`PrismUI-x.y.z`), so remove that part and use `D:\AI`
  - Extracting somewhere else creates a new PrismUI without your settings or dictionary. In that case, copy `userdata` from the old `PrismUI` folder into the new one
- **Installed with git**: run `git pull` in the `PrismUI` folder

## Using your own ComfyUI workflow

Not needed normally; it works out of the box.
To use your own workflow, give the nodes the titles below in ComfyUI, export it with "Export (API)", put it in `workflows/` and select it in Settings.

| Title | Node |
|---|---|
| `POSITIVE` | Positive prompt |
| `NEGATIVE` | Negative prompt (optional) |
| `SAMPLER` | KSampler or similar |
| `LATENT` | Image size (optional) |
| `CHECKPOINT` | Model loader (optional) |
| `VAE` | VAE loader (optional) |
| `CLIP` | Text encoder loader (optional) |

You don't need LoRA nodes or a save-image node (PrismUI handles those).

## Development

The program itself is in `app/` (your data, such as settings and logs, stays outside `app/`, directly in the `PrismUI` folder).

```text
server.py      startup and route registration
services.py    shared pieces: queue, backends, gallery, etc.
routes/        API (per feature)
core/          display language, shared helpers, settings and profiles
gen/           generation queue, image saving, img2img / inpaint / ADetailer, X/Y/Z Plot
prompt/        prompt expansion, LLM, tag autocomplete
modellib/      model lists, registry, Civitai downloads
system/        VRAM measurement, ComfyUI / Forge Neo management, updates
backends/      connections to ComfyUI / Forge Neo
static/        the UI (plain HTML / CSS / JS, no build step)
```

- Add or remove dependencies by running `uv add` / `uv remove` in `app/`
- After changing Python code, run `uv run ruff check --select F .` in `app/` to check it
- When you run uv in `app/`, set the environment variable `UV_PROJECT_ENVIRONMENT` to the `.venv` directly in the `PrismUI` folder (as an absolute path). Otherwise uv creates a separate `app/.venv` instead of using the `.venv` that `start.bat` uses
- Access logs are off by default. To turn them on, add `"access_log": true` to `userdata/config.json` and restart

## License

This software is released under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0). See `LICENSE` at the top of the repository for the full text.
It follows the license of [Ultralytics](https://github.com/ultralytics/ultralytics), which ADetailer detection uses and which is AGPL-3.0.

- You are free to use, modify and redistribute it. If you distribute a modified version, publish its source code under AGPL-3.0 as well.
- If you run a modified version on a server and let others use it over a network, you must also make its source code available to those users (this is where the AGPL differs from the GPL).

### Bundled and external data

- `app/data/tags_ac.json.gz` (the bundled tag completion data) is built from [qdlabs/danbooru-tags](https://huggingface.co/datasets/qdlabs/danbooru-tags) (Apache License 2.0). The source and changes are in `app/data/NOTICE.md`, and the full license text is in `app/data/LICENSE-Apache-2.0.txt`.
- The data fetched with "Update tag list" in Settings (qdlabs/danbooru-tags, [newtextdoc1111/danbooru-tag-csv](https://huggingface.co/datasets/newtextdoc1111/danbooru-tag-csv)) is not bundled. Each user's PC downloads it directly from Hugging Face, and it is subject to each dataset's license.
- Dependencies (`app/pyproject.toml`) are subject to their own licenses.
