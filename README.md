# ConsentReceipt

Paste a privacy policy or upload a searchable PDF, Word `.docx`, or UTF-8 text file and get a **consent receipt**: five plain-English disclosures (what's collected, how it's used, who it's shared with, your rights, how long it's kept). Every disclosure is backed by an exact quote that the app **verifies against the original text**, and you can **listen to the summary** read aloud. Download the finished report as a PDF.

- **AI:** Ollama running locally
- **Backend:** Python + FastAPI. **Frontend:** plain HTML/CSS/JS (no build step)
- **Voice:** your browser's built-in text-to-speech (free, no extra API)

---

## Local setup (Windows + VS Code)

### 1. Prerequisites
Python 3.10 or newer (`python --version`), [Ollama](https://ollama.com), and Chrome, Edge, or Safari.

> **Tip:** put the project in a simple folder like `C:\dev\consent-receipt`, not inside OneDrive. OneDrive syncing can break virtual environments.

### 2. Start Ollama locally
Install Ollama, then open a terminal and pull the configured model:
```powershell
ollama pull qwen3.5:4b
ollama serve
```
Keep Ollama running while using ConsentReceipt.

### 3. Open the folder in VS Code
**File > Open Folder**, choose `consent-receipt` (the folder that contains `requirements.txt`). Open a terminal with **Ctrl+`**.

### 4. Create a virtual environment
```powershell
python -m venv .venv
.venv\Scripts\Activate.ps1
```
(Mac/Linux: `python3 -m venv .venv` then `source .venv/bin/activate`.) If PowerShell blocks it, run `Set-ExecutionPolicy -Scope Process Bypass` first. You should see `(.venv)` in the prompt. Activate it again whenever you open a new terminal.

### 5. Install dependencies
```powershell
python -m pip install -r requirements.txt
```

### 6. Create your `.env` file
Copy `.env.example` to a new file named exactly `.env`. The defaults use Ollama at `http://localhost:11434`:
```
OLLAMA_MODEL=qwen3.5:4b
OLLAMA_URL=http://localhost:11434
OLLAMA_NUM_CTX=8192
```

### 7. Check that Ollama works
```powershell
python -m scripts.check_providers
```
You want an `OK` line. If it says FAIL, confirm that Ollama is running and that the model name is installed.

### 8. Run it
```powershell
uvicorn app.main:app --reload
```
Open <http://127.0.0.1:8000>. Check <http://127.0.0.1:8000/api/health>: it should list `ollama`.

### 9. Try it
1. Click **Use sample policy**, then **Generate receipt**.
2. Click **Show in policy** on a card to jump to the highlighted source passage.
3. Click **Listen to summary** (or **Listen** on one card). Choose a voice and speed.
4. Click **Download report (PDF)**.

Results can be translated into Spanish, French, Hindi, Arabic, Simplified Chinese, Portuguese, or German. Translation uses the configured local Ollama model and does not translate or alter quoted evidence or the original policy. Speech requests a voice matching the selected language; available voices depend on the browser and operating system.

Policies are analyzed sequentially in sections of about 10,000 characters. The progress bar reports the share of policy text in fully processed sections; it is not an estimate of tokens generated within the current section. There is no application-enforced policy-length or upload-size cap; very large inputs still require enough memory and take longer to process. Scanned PDFs without selectable text need OCR before upload. Legacy Word `.doc` files should be saved as `.docx` first.

### 10. Tests and evaluation
```powershell
pytest
python -m scripts.evaluate
```
`evaluate` runs 4 labeled fictional policies in `eval/` and prints status accuracy, citation validity, the "we do not sell" check, and speed. The expected labels are author-written, so have a teammate review them.

---

## How local Ollama requests work
The app sends requests to Ollama at `OLLAMA_URL` using `OLLAMA_MODEL`. It retries malformed responses a few times, and the receipt records the provider/model used.

| Provider | Configuration | Notes |
|---|---|---|
| ollama | `OLLAMA_URL`, `OLLAMA_MODEL` | Runs on your computer; no API key or cloud request |

Model names and Ollama versions change. Run `python -m scripts.check_providers` before the event.

## How it works
1. The policy goes to the AI with a strict prompt asking for five categories in a fixed JSON shape.
2. `app/verification.py` searches the **original policy** for each returned quote (ignoring case, spacing, curly quotes). Missing quotes get a warning in the UI.
3. `app/receipt.py` builds the receipt: five categories, a SHA-256 policy fingerprint, timestamp, verification stats.
4. The browser highlights verified quotes and reads the summary with the Web Speech API.

**Honest limits:** "verified" means the quote exists in the policy, not that the summary reads it correctly. This is not legal advice or a legal certification. Pasted text is sent only to the local Ollama provider configured on this computer.

## Project structure
```
consent-receipt/
├── app/            main.py (routes), analyzer.py (Ollama), models.py, verification.py, receipt.py
├── static/         index.html, style.css, app.js
├── eval/           labeled policies + cases.json
├── scripts/        check_providers.py, evaluate.py
├── samples/sample_policy.txt
├── tests/
└── requirements.txt  .env.example  .gitignore
```

## Troubleshooting
| Problem | Fix |
|---|---|
| `No module named ...` | Activate the venv (step 4) and rerun step 5 |
| Ollama connection problem | Start Ollama, confirm `OLLAMA_URL=http://localhost:11434`, and check that `OLLAMA_MODEL` is installed |
| Ollama request failed | Read the returned error, verify the model name, and restart Ollama if needed |
| Voice silent or no voices | Use Chrome/Edge/Safari and check system volume |

## 2-minute demo script
1. Paste the sample policy and generate the receipt.
2. Show **Who they share it with**: "We do not sell" is summarized correctly and the vague ad-partner sharing is flagged.
3. Click **Show in policy** to prove the quote is real.
4. Play the voice summary.
5. Show the **Unclear** retention card: the tool says what the policy *doesn't* say.
