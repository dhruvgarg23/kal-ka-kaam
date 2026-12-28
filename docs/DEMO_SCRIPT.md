# 90-second demo script — Kal Ka Kaam

**Goal:** Show a messy chore becoming done work in 90 seconds — text, bill photo/PDF and voice note in, with a plan, draft, calendar file, voice nudge and reminders out.

**Live demo:** https://kal-ka-kaam.onrender.com/  
**Repo:** https://github.com/dhruvgarg23/kal-ka-kaam

---

## Before recording

- [ ] Open the live link in a fresh incognito window (or clear cookies and `localStorage`) so the demo starts clean.
- [ ] Confirm `/api/health` returns `ok: true` and `/api/config` returns `hasSarvamKey: true`, `creditsExhausted: false`.
- [ ] Make sure voice nudges are configured on the host (`SARVAM_TTS_MODEL`, `SARVAM_TTS_SPEAKER` or `SARVAM_TTS_VOICES` set in Render → Environment). Locally, the same values live in `.env`.
- [ ] Use a 1280×800 desktop browser at 100% zoom, bookmarks bar hidden, notifications quiet, system sound on.
- [ ] Do one dry run of the electricity bill sample so the first live TTS call is warm.
- [ ] When talking about the voice feature, say **“Sarvam’s latest TTS model”** — never name the specific model or paste a docs link.

---

## Shot-by-shot script

| Time | On screen | Voiceover |
|---|---|---|
| 0:00–0:08 | Open `https://kal-ka-kaam.onrender.com/`. Let the hero and the three input tabs settle. | “What are you putting off? Kal Ka Kaam turns messy chores into done work — in your language.” |
| 0:08–0:24 | Click the **Electricity bill** sample chip. Show the live progress (“Reading your document…”), then the extracted bill fields (vendor, amount, due date, reference) with confidence bars, the starter step, remaining plan and ready-to-send draft. | “Drop a bill photo or PDF. Sarvam Document AI reads the vendor, amount and due date, then Sarvam 105B plans the next step and drafts the reply.” |
| 0:24–0:40 | Switch the language selector to **हिन्दी**. The UI and task card translate through Mayura. Tap **Nudge me**, wait a few seconds, play a second or two of the audio player and show **Download audio**. | “Switch to any of 10 Indian languages — the whole interface and the plan translate. Tap Nudge me for a spoken reminder in that language, voiced by Sarvam’s latest TTS model.” |
| 0:40–0:55 | Scroll to the task footer. Point at **Add to calendar** (click to show the `.ics` download), then click **Snooze 1 hour** — show the **Snoozed** badge and next-reminder line. Click **Bring back now** to return to **Ready**. | “Export the deadline and its reminders as a calendar file. Snooze for an hour or till tomorrow, and bring the task back whenever you’re ready.” |
| 0:55–1:12 | Switch back to **English**, open the **Voice** tab and run the **LIC renewal** sample. Show “Listening to your voice note…”, the transcript with detected language, then the plan and draft. | “Or just speak — a 30-second voice note in Hinglish or any Indian language. Saaras transcribes it, detects the language and builds the same plan.” |
| 1:12–1:23 | On the voice-note task, click **Done** (green done state), then **Undo** to show the reversible state. Briefly show the mobile-width layout or scroll the page. | “Mark it done, undo it, and let reminders arrive in the app. It works on desktop and mobile, runs in Docker, and is tested end to end.” |
| 1:23–1:30 | End on the task card with the live link visible. | “Kal Ka Kaam — tomorrow’s work, done today. Try it live at kal-ka-kaam.onrender.com.” |

---

## 60-second cutdown (if needed)

1. **0:00–0:15** Electricity bill sample → extracted fields → plan and draft.
2. **0:15–0:35** Switch to Hindi → translated card → **Nudge me** → play audio.
3. **0:35–0:48** **Add to calendar** → **Snooze 1 hour** → **Bring back now**.
4. **0:48–0:55** Voice tab → LIC sample → transcript + plan.
5. **0:55–1:00** **Done** / **Undo** → logo + live link.

---

## After recording

- Upload to YouTube (unlisted or public) or Loom, then add the link to the README **Demo** section and the hackathon submission form.
- Keep the clip under 90 seconds and make sure the live link and UI text are readable at 1080p.
- Do not include terminal windows, `.env` values, local file paths or any internal design notes in the recording.
