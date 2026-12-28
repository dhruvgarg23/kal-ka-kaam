# 90-second demo script — Smaran

**Goal:** Show a messy chore becoming done work in 90 seconds — text, bill photo/PDF and voice note in, with a Prism triage read, plan, draft, calendar file, voice nudge, dubbed nudge, Cowork follow-through chat and reminders out.

**Live demo:** https://kal-ka-kaam.onrender.com/  
**Repo:** https://github.com/dhruvgarg23/kal-ka-kaam

---

## Before recording

- [ ] Open the live link in a fresh incognito window (or clear cookies and `localStorage`) so the demo starts clean.
- [ ] Confirm `/api/health` returns `ok: true` and `/api/config` returns `hasSarvamKey: true`, `creditsExhausted: false`, and `products: { dictate: true, prism: true, dubbing: true, cowork: true }`.
- [ ] Make sure voice nudges and nudge dubbing are configured on the host (`SARVAM_TTS_MODEL`, `SARVAM_TTS_SPEAKER` or `SARVAM_TTS_VOICES` set in Render → Environment). Locally, the same values live in `.env`.
- [ ] To show phone calls, configure the Voice Agents settings (`SARVAM_VOICE_AGENTS_*`) and keep a phone you can answer nearby; otherwise the call panel shows “Voice calling is not configured right now.”
- [ ] Use a 1280×800 desktop browser at 100% zoom, bookmarks bar hidden, notifications quiet, system sound on.
- [ ] Do one dry run of the electricity bill sample so the first live TTS call is warm and the `smaran-follow-through` Cowork agent is already deployed.
- [ ] When talking about the voice feature, say **“Sarvam’s latest TTS model”** — never name the specific model or paste a docs link.
- [ ] Never show terminal windows, `.env` values or internal design notes on screen.

---

## Shot-by-shot script

| Time | On screen | Voiceover |
|---|---|---|
| 0:00–0:08 | Open `https://kal-ka-kaam.onrender.com/`. Let the chat home, sidebar and three input tabs settle. | “What are you putting off? Smaran turns messy chores into done work — in your language.” |
| 0:08–0:21 | Click the **Electricity bill** sample chip. Show the user message, live progress (“Reading your document…”), the extracted bill fields with confidence bars, then Smaran’s reply in the chat thread with the **Sarvam Prism read** chips (urgency, quick-win, put-off risk), starter step and ready-to-send draft. | “Drop a bill photo or PDF. Sarvam Document AI reads the vendor, amount and due date, Sarvam 105B plans the next step and drafts the reply, and Sarvam Prism reads how urgent and easy to put off this task is.” |
| 0:21–0:34 | Switch the language selector to **हिन्दी**. The UI and Smaran’s reply translate through Mayura. Tap **Nudge me**, wait a few seconds, play a second or two of the audio player and show **Download audio**. | “Switch to any of 10 Indian languages — the whole interface and the plan translate. Tap Nudge me for a spoken reminder in that language, voiced by Sarvam’s latest TTS model.” |
| 0:34–0:47 | In the nudge panel, pick **English** (or another Indian language) under **Dub this nudge** and click **Dub nudge**. Show the dubbing progress bar, then the new audio player and **Download dubbed audio**. | “Want the reminder in another language? Content Studio dubs the nudge — upload, live progress, and a ready-to-play audio file.” |
| 0:47–0:59 | Scroll to the bottom of Smaran’s reply. Point at **Add to calendar**, then click **Snooze 1 hour** and **Bring back now** to show the reversible state. | “Export the deadline and its reminders as a calendar file. Snooze for an hour or till tomorrow, and bring the task back whenever you’re ready.” |
| 0:59–1:12 | Switch back to **English**, click **New chat**, open the **Voice** tab and run the **LIC renewal** sample. Show “Listening to your voice note…”, the transcript with detected language, then the plan and triage chips. | “Or just speak — a 30-second voice note in Hinglish or any Indian language. Sarvam Dictate transcribes and cleans it up, detects the language and builds the same plan.” |
| 1:12–1:24 | In the **Ask Cowork** panel, type: “I keep putting this off. What’s one tiny first step?” Show the **Asking…** state, then the Cowork reply bubble. | “Stuck? Ask Cowork for one tiny next step or a ready-to-send line — it coaches you in the language you write in.” |
| 1:24–1:30 | Click **Done** (green done state), then **Undo**. End on the chat thread with the live link visible. | “Mark it done, undo it, and let reminders arrive in the app. Smaran — tomorrow’s work, done today. Try it live at kal-ka-kaam.onrender.com.” |

---

## Optional call shot (adds ~8 seconds)

After the nudge/dub segment, scroll to **Call me about this task**, enter a phone number you can answer, and tap **Call me**. Show the **Call initiated** entry in **Recent calls** (and, if the webhook is configured, the **Connected** status and **Call transcript** after the call ends).

> “Still stuck? Smaran can ring your phone with Sarvam Voice Agents and remind you in your language — then log the call outcome and transcript.”

---

## 60-second cutdown (if needed)

1. **0:00–0:14** Electricity bill sample → extracted fields → Prism triage chips → plan and draft.
2. **0:14–0:30** Switch to Hindi → translated reply → **Nudge me** → play audio → **Dub nudge** to English → play dubbed audio.
3. **0:30–0:42** **Add to calendar** → **Snooze 1 hour** → **Bring back now**.
4. **0:42–0:52** Voice tab → LIC sample → transcript + plan (Sarvam Dictate).
5. **0:52–0:58** **Ask Cowork** → reply bubble.
6. **0:58–1:00** **Done** / **Undo** → logo + live link.

---

## After recording

- Upload to YouTube (unlisted or public) or Loom, then add the link to the README **Demo** section and the hackathon submission form.
- Keep the clip under 90 seconds and make sure the live link and UI text are readable at 1080p.
- Do not include terminal windows, `.env` values, local file paths or any internal design notes in the recording.
