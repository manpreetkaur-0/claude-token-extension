# ⚡ Claude Token Meter — Chrome Extension

A free, open-source token counter for claude.ai with all the features of Tally.

## Features

| Feature | Description |
|---|---|
| 🔢 **Live Token Counter** | Real-time token estimate for the current conversation |
| 💬 **Messages Left** | Model-aware estimate of remaining messages (Opus burns ~5× faster than Sonnet) |
| ⏱️ **Reset Countdown** | Exact minutes until your 5-hour usage window resets |
| 📁 **Per-Project Caps** | Set a token cap per project with 80% warning + 100% hard alert |
| 🔀 **Cross-LLM Handoff** | Send your Claude conversation to ChatGPT, Gemini, or Grok in one click |

---

## Installation (Free, No Account Needed)

### Step 1 — Download
Download or clone this folder to your computer.

### Step 2 — Open Chrome Extensions
1. Open Google Chrome
2. Go to: `chrome://extensions/`
3. Enable **Developer Mode** (toggle in the top-right corner)

### Step 3 — Load the Extension
1. Click **"Load unpacked"**
2. Select the `claude-token-extension` folder
3. The extension icon (⚡) will appear in your Chrome toolbar

### Step 4 — Use It
1. Go to [claude.ai](https://claude.ai)
2. Start or open a conversation
3. Click the ⚡ icon in your toolbar to see the popup

---

## How It Works

- **Token counting**: Reads all message text on the page and estimates tokens using the standard ~4 chars/token formula
- **Usage tracking**: Intercepts Claude's SSE stream for real-time message limit data
- **Model detection**: Reads the model selector on the page (Opus/Sonnet/Haiku)
- **Handoff**: Copies your conversation text and opens the target AI with it pre-filled

## Privacy
- Everything runs locally in your browser
- No data is sent to any server
- No account or API key required

---

## Folder Structure

```
claude-token-extension/
├── manifest.json       ← Extension config
├── content.js          ← Runs on claude.ai, tracks tokens
├── background.js       ← Service worker, manages badge & handoff
├── popup/
│   ├── popup.html      ← The floating badge UI
│   └── popup.js        ← Popup logic
└── icons/
    ├── icon16.png
    ├── icon48.png
    └── icon128.png
```
