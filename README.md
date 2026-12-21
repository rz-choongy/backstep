# Backstep ↶

**A computer-use agent you can undo.**

Press `⌘⇧Space` (Mac) or `Ctrl+Shift+Space` (Windows) and tell it what to do. It drives your mouse and keyboard while you watch. Then say **"undo"** and everything it did is put back, with no model call and no waiting.

▶ **[Watch the 30-second demo](https://github.com/rz-choongy/backstep/releases/download/v0.1.0/backstep-demo.mp4)**: a real run on a local model, then "undo".

Every other open-source Skydive-style agent asks you to trust it before it acts. Backstep records an inverse for every action, so you can take it back afterwards.

| | Skydive | Other clones | **Backstep** |
|---|---|---|---|
| Undo what the agent did | ✗ | ✗ | **✓ whole task or back to any step** |
| Asks before actions that can't be undone | some | some | **✓ every click, Enter and shortcut (Careful mode)** |
| Any model, including local (Ollama, LM Studio) | ✗ | ✓ | ✓ |
| Mac + Windows | ✓ | ✓ | ✓ |
| Works in the EU, UK, Switzerland | ✗ | ✓ | ✓ |

## How undo works

Each action falls into one of three tiers, and each step on the timeline shows which tier it is in.

| Action | How it's undone |
|---|---|
| Move, rename, create, write, delete files (in your home folder) | **Exactly.** File work goes through dedicated tools. Deleted and overwritten files go to `~/.backstep/trash`, never a hard delete. Undo refuses to overwrite anything you created since. |
| Typing, Backspace, Delete | **With the app's own undo.** Text goes in as a single paste, so one `⌘Z` / `Ctrl+Z` takes it out. |
| Clicks, Enter, shortcuts, drags | **Can't be undone.** In Careful mode (the default), Backstep stops and shows you exactly where it's about to click. Nothing happens until you press Enter. |

**What if the task is irreversible?** Sending an email, posting, paying or submitting a form can't be taken back by anyone. Backstep handles that in two layers:

1. The agent is told never to do these without asking you first, in plain words.
2. Even if it tries, the click or Enter that would do it is a "can't be undone" action. In Careful mode it waits for your OK, with a zoomed preview of the target. Press **No (Esc)** and the agent is told you declined.

Switch to **Auto** in settings once you trust a workflow. Undo still covers the first two tiers.

## Models

Settings (⚙) → Model provider:

- **Claude.** Uses Anthropic's native computer-use toolset. This is the most reliable option.
- **OpenAI, OpenRouter, Gemini.** Any OpenAI-compatible chat API with tool calling and image input.
- **Ollama / LM Studio (local).** Runs entirely on your machine, and nothing leaves it. Use a vision model, e.g. `ollama pull qwen3-vl:8b`. Models without native tool calling still work: Backstep has them answer in JSON instead.

Every backend goes through the same journal, the same approval gate and the same undo.

## Install

Download the `.dmg` (Mac) or `.exe` (Windows) from [Releases](../../releases).

- **Mac:** allow Backstep under System Settings → Privacy & Security → **Screen Recording** and **Accessibility**. The builds aren't notarised yet, so the first time, right-click the app and choose Open.
- **Windows (beta):** built and unit-tested on Windows in CI, but not yet tested much on real machines, so please [open an issue](../../issues) if something breaks. The installer isn't code-signed yet. SmartScreen will warn; choose More info → Run anyway.

### From source

```sh
npm install
npm start          # dev
npm test           # unit tests (journal, undo, file tools, approval policy)
npm run dist       # build installers into release/
```

## Using it

- `⌘⇧Space` / `Ctrl+Shift+Space` shows or hides the panel.
- **Esc** stops the agent mid-task.
- "undo", "undo that", "take it back" or the **Undo** button undoes the last task. **back to here** on a step undoes that step and everything after it.
- The panel is hidden from the agent's screenshots, so it never clicks itself. Set `BACKSTEP_RECORDING=1` when screen-recording a demo so the panel shows in the video.

## Limits (v0.1)

- Windows is beta (see Install).
- Primary display only.
- App-level undo needs the app to still be open with the same document.
- Clicks can't be reversed in general. That's why Careful mode exists.
- No voice input yet.

## Licence

MIT
