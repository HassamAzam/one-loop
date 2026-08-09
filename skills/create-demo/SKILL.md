---
name: create-demo
description: Use when the user asks to create a demo, walkthrough, annotated screenshot guide, screen recording, or narrated demo video of a feature, flow, ticket, or MR in this ERP app — e.g. "create a demo of X", "make a walkthrough for the reviewer", "show QA how this works with screenshots", "record a video with voiceover", "attach a demo to the ticket".
---

# Create Demo

Produce a step-by-step demo of a feature: drive the flow in a browser, screenshot each step, annotate every click target (numbered marker + box + callout), and assemble a `DEMO.md` the user can share.

## Preconditions

- The app must be running locally (Django serves backend + frontend on `localhost:8000`; conda env `erp`).
- **Never self-drive a login.** If the flow needs an authenticated session, ask the user for test credentials (local `/admin` can reset passwords), or ask them to log in themselves first. Do not guess credentials.
- Screenshots must be saved to disk for annotation, so drive the flow with the **Playwright MCP** (`mcp__playwright__*`). Claude-in-Chrome cannot save screenshots to files — use it only for pre-checking what the flow looks like.

## Output layout

Never write demo files inside the repo. Create:

```
~/Documents/erp-demos/<slug>-<YYYY-MM-DD>/
  raw/          # untouched screenshots, 01-<step>.png, 02-<step>.png ...
  annotated/    # annotated copies (same stem + _annotated)
  NN-spec.json  # one annotation spec per step, at demo root — keep them for re-annotation
  DEMO.md       # the deliverable
```

## Procedure

1. **Script the flow first.** From the ticket/MR/user description, write the step list (navigate → click → fill → observe). Confirm target URL and role with the user only if genuinely unclear.
2. **Open the page**: `playwright_navigate` with an explicit viewport (`width: 1280, height: 720`) and `headless: true` — headless keeps the capture scale at 1.0 and avoids popping a browser window. Only go headful if the user wants to watch, and expect 2× captures on a Mac (the scale check below handles both). Keep the viewport fixed for the whole demo.
3. **Per step, BEFORE acting**:
   a. Get the target element's geometry and page scale in one `playwright_evaluate` call:
      ```javascript
      (() => {
        const el = document.querySelector('<selector>');
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height,
                 innerWidth: window.innerWidth, innerHeight: window.innerHeight };
      })()
      ```
   b. Screenshot the current state: `playwright_screenshot` with `savePng: true`, `downloadsDir: <demo>/raw`, `name: "01-<step-slug>"`, `storeBase64: false`. **The MCP appends a timestamp to the filename** (`01-fill-team-2026-…Z.png`) — immediately `mv` it to the clean `01-<step>.png` name so spec paths and `DEMO.md` links resolve.
   c. **Scale check (critical)**: read the saved PNG's pixel width (`sips -g pixelWidth <file>` or PIL). `scale = pixelWidth / innerWidth`. Multiply every rect coordinate by `scale` before annotating — unscaled annotations on a 2× bitmap land in the wrong place.
   d. Then perform the action (`playwright_click` / `playwright_fill`).
4. **Annotate each raw screenshot** with the `image-annotation` plugin (installed at `~/.claude/plugins/cache/danielrosehill/image-annotation/<version>/scripts/annotate.py`; resolve `<version>` with `ls` — currently `1.1.0`). Its default font path is Linux-only, which makes all text microscopic on macOS, so **always run it through this wrapper**:
   ```bash
   python3 - --input raw/01-step.png --spec 01-spec.json --output annotated/01-step_annotated.png <<'PY'
   import sys, glob
   sys.path.insert(0, glob.glob(f"{__import__('os').path.expanduser('~')}/.claude/plugins/cache/danielrosehill/image-annotation/*/scripts")[-1])
   import annotate
   annotate.DEFAULT_FONT = "/System/Library/Fonts/Supplemental/Arial Bold.ttf"
   annotate.main()
   PY
   ```
   Spec JSON per step — box the click target, number it, and label the action (all coords already scaled):
   ```json
   {
     "operations": [
       {"type": "box", "xy": [X, Y, W, H], "color": "red", "width": 4},
       {"type": "marker", "xy": [MX, MY], "number": 1, "color": "red", "radius": 20},
       {"type": "callout", "target": [X + W/2, Y + H], "label": [LX, LY], "content": "Click 'Save'", "color": "red", "size": 26},
       {"type": "highlight", "xy": [X, Y, W, H], "color": "yellow", "opacity": 96},
       {"type": "text", "xy": [X, Y], "content": "...", "color": "red", "size": 24, "background": true}
     ]
   }
   ```
   **Placement is a judgment call, not a formula.** Put the marker ~30 px off whichever side of the box is empty — check the neighbouring elements' rects first; a hardcoded "left of the box" offset lands on the adjacent field when controls sit side by side. The callout label needs ~350×40 px of clear space; on a dense ERP screen, Read the raw screenshot back and pick label coordinates by eye before writing the spec. One more op exists: `arrow` (`{"type": "arrow", "from": [x,y], "to": [x,y], "color": "red", "width": 4}`).
5. **Capture and assert the outcome**: after the final action, `playwright_evaluate` the changed element — both to confirm the expected state actually happened (visible banner, new row, changed text) and to get its rect for a `highlight`/`text` annotation. **If the assertion fails, stop and report — never ship a screenshot of a silent failure.** Then screenshot the result state.
6. **Assemble `DEMO.md`** (ticket/MR line only if one exists):
   ```markdown
   # Demo — <feature title> (#<ticket, if any>)
   <one-line context: what this demonstrates; branch/MR link if applicable>

   ## Step 1 — <action>
   <one sentence: what is being done and why>
   ![Step 1](annotated/01-step_annotated.png)
   ...
   ## Result
   <what the user should observe>
   ![Result](annotated/NN-result_annotated.png)
   ```
7. **Verify before delivering**: Read every annotated image back and check each marker/box sits on the right element. If one is off, there are two causes: a wrong scale factor (everything drifts uniformly — recompute 3c) or a bad manual offset (one annotation overlaps a neighbour — re-pick its coordinates). Originals are never modified, so re-annotating a raw file is always repeatable.
8. Optional: bundle to PDF with Pillow — `Image.save("demo.pdf", save_all=True, append_images=[...])` over the annotated images (the plugin's `to-pdf.sh` needs img2pdf, usually absent on macOS).

## Common mistakes

- **Screenshot after clicking** — the click target may be gone (menu closed, page navigated). Always capture before acting.
- **Unscaled coordinates** — annotations drift toward the top-left. Symptom: marker at half the expected position → you forgot `scale`.
- **Trusting the screenshot filename** — the MCP adds a timestamp suffix; rename before referencing.
- **Formulaic marker offsets** — side-by-side controls make "left of the box" land on the wrong element; check neighbour geometry or the rendered image.
- **Running annotate.py directly** — tiny unreadable text on macOS (Linux font path). Always use the wrapper.
- **Writing demos into the repo** — pollutes `git status`; use `~/Documents/erp-demos/`.
- **Driving login yourself** — ask the user for credentials or a logged-in session.

---

# Extension — Narrated Video Demo (screen recording + TTS voiceover)

Proven pipeline (first used for #8461, MR !10743). Working templates live in `scripts/` next to this file:
`record-video-template.js` (Playwright recording, arrow overlays, audio-sync timeline), `build-docx-template.js` (annotated-screenshot .docx via docx-js), `start-worktree-webpack.sh` (launcher — see gotcha 4).

## Pipeline

1. **Narration first.** Write one short paragraph per step. Synthesize each with macOS TTS:
   `say -v Samantha -o segN.aiff "<text>"`, measure with `afinfo segN.aiff | grep "estimated duration"`.
   Build the timeline: segment N starts at `T_N` (1.5 s lead-in, ~1.2 s gaps). Total runtime = last end + 2 s tail.
2. **Record with Playwright's `recordVideo`** (the MCP does not expose it — write a standalone Node script; `npm install playwright@<MCP version> --no-save` in the scratchpad, browsers are already in `~/Library/Caches/ms-playwright`).
   - Login trick: a throwaway context navigates to `/login/`, injects the DRF token into localStorage (mint via `Token.objects.get_or_create(user=...)`), `storageState()` is passed to the *recorded* context so the video starts clean. Never type credentials.
   - The script `syncTo(t)`-waits so each step's UI transition lands at its narration mark `T_N`.
   - Arrows/labels are throwaway DOM overlays injected per step (`__demoArrow` helper in the template) — never app-code changes.
   - Attach files with `page.setInputFiles` (works on hidden inputs); trigger rejection cases by dispatching a `change` event with a `DataTransfer`-built `File`; react-toastify toasts auto-dismiss in ~5 s — pin a **clone** of the toast node (`transform:none;animation:none`) to keep it in frame.
3. **Mux**: `npm install ffmpeg-static --no-save` (system ffmpeg is absent; Playwright's bundled ffmpeg is VP8-only — no AAC/x264). Place segments on the timeline and combine:
   `-filter_complex "[0]adelay=<T1 ms>:all=1[a1];... amix=inputs=N:normalize=0,apad=whole_dur=<total>"` → then
   `ffmpeg -i video.webm -i narration.wav -c:v libx264 -crf 27 -preset veryfast -pix_fmt yuv420p -c:a aac -b:a 96k -movflags +faststart out.mp4` (~85 s of 720p UI ≈ 1.7 MB). Never `-shortest`.
4. **Verify** by extracting frames (`ffmpeg -ss <t> -frames:v 1`) at each narration mark and Reading them — arrows must match what the voiceover says. Assert the final app state in the script (e.g. "[ Sent ]") and refuse to ship a silent failure.
5. **Attach to GitLab** with `mcp__gitlab-mcp__upload_markdown` (returns embeddable markdown; MP4 renders as an inline player) + `create_issue_note` on the ticket. Get user approval before posting.

## Isolated worktree run (when the feature branch isn't in the main checkout)

Follow the full-stack variant in memory `reference_isolated_mr_testing` (Django `:8001`, webpack `:3001`). Demo-data staging must be scripted twice: a **stage** script (invoice/status/fixtures the flow needs) and a **restore** script run afterwards — leave the local DB as found.

## Proving side effects for real (e.g. "is the file actually in the email?")

UI success ≠ side effect. `SEND_MAIL=False` short-circuits to `True` without building a message, and the PATCH returns 202 even when the send fails. To prove content end-to-end, append to the worktree's `hrdb/local_settings.py`:
`SEND_MAIL = True`, `EMAIL_BACKEND = "django.core.mail.backends.filebased.EmailBackend"`, `EMAIL_FILE_PATH = "<scratchpad>/outbox"` —
then drive the flow and parse the captured message with Python's `email` module: assert MIME part filenames and byte-compare payloads to the source files. `local_settings.py` is loaded at the END of `hrdb/config.py`, so appended lines win.

## Hard-won gotchas

1. **`webpack-stats.dev.json` is written from `frontend/config/localPaths.js` at compile time.** If you revert the `3000→3001` sed and restart webpack, the manifest points at `:3000` → the page on `:8001` loads the MAIN checkout's bundle → API calls hit `:8000` → failures wipe localStorage and bounce to `/login` ("crashed on login", "Network Error" toaster). Re-apply the sed **before** starting webpack, and verify with `grep -o "localhost:300[01]" static/webpack-stats.dev.json`.
2. **Settings checks must run from the worktree cwd** — `hrdb.settings` resolves the *cwd's* `local_settings.py`; checking from the main checkout reads the wrong file.
3. Missing media files: local DB invoice rows reference `media/...` files that don't exist on this machine; `attachment.read()` then 500s (pre-existing path). Drop any real file at the expected `MEDIA_ROOT` path before demoing sends.
4. Background `Bash` calls can lose a leading `cd` in compound commands — launch servers via a small `#!/bin/zsh` script with the `cd` inside (see `scripts/start-worktree-webpack.sh`).
5. `npm install X --no-save` **prunes previously `--no-save`-installed packages** — install everything you need in one command, or expect to reinstall.
6. Blocking first-login modals (e.g. "Confirmation of External Commitments") are driven by `HistoryDualEmploymentCompliance` — create a `status=True` row for the demo user for the current half-year instead of submitting the form; delete it during restore.
7. The deliverable doc: `.docx` via docx-js (landscape US Letter fits 1440×900 shots) — validates with the docx skill, uploads to Google Drive as a Google Doc. LibreOffice is not installed locally, so no PDF re-render — verify by unzipping and counting `word/media/` entries instead.
