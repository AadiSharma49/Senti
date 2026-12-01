# Screen context history — offline browser proof

This Windows integration test opens two **hidden, sandboxed Electron browser pages**, not the user's signed-in app. One renders an owned document whose text and batch/build number change during the run; the other mounts the real `SettingsPanel`. The test clicks the real background-watching toggle. Electron grants `getDisplayMedia` access to **only the source page's WebFrameMain**, without audio. No displays or other windows are enumerated.

The unmodified `screenShare.contextStill` and `screenContext` watcher handle capture, JPEG encoding, change detection, timing, and store updates. Instead of a device credential or a remote vision service, the test bridge posts the watcher's original request to an endpoint served by the test process. That endpoint gives the received JPEG file to **Windows.Media.Ocr**. For these text documents, the recognized first line supplies the app, the second supplies the label, and the remaining text supplies the summary. A simple label rule sets the activity or returns `unknown`. This is OCR, **not a run of the production vision model**. The harness never calls `pushContext`, `clearHistory`, or `setState`. Unrelated offline speech recognition is excluded from the test bundle.

## Run

Install `desktop` dependencies including Electron 30 and a Windows English OCR language pack. From the repository root:

```powershell
# Use the assigned test-only port, if not already present in the environment.
# $env:PASEO_PORT2 = '<your assigned test port>'
node desktop/tests/screen-context-history/run.mjs
```

`HISTORY_ELECTRON` may point to an existing Electron executable instead of the npm-installed download. The server must successfully bind its own `127.0.0.1:$PASEO_PORT2` listener before Chromium starts; no fallback/connect-to-existing behavior. Only the run-specific paths are served, outbound page requests are blocked, and debugging uses Electron's in-process API (no debug port). The isolated profile and temporary files are removed on exit.

## Evidence

`evidence/before.png` and `after.png` are screenshots of the live Settings renderer, before and after one browser input click on **Clear history**. `before.json` and `after.json` are JSON serializations of the actual `useScreenContextStore.getState()` (function properties are not JSON data). `continued.json` captures the first new observation after clearing: the watcher was never toggled or restarted. `watcher-*.jpg` are the exact frames received for OCR; `ocr.json` records their hashes, raw OCR lines and derived fields. Only owned source documents are saved. Each successful rerun replaces this evidence using a fresh randomized number.
