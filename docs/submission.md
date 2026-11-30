# Round 2 submission checklist (30 Nov 2026)

Submit once, by 11:59 pm. Three things, plus the optional live link.

## 1. Code on GitHub

- Repo (public): https://github.com/SaandeepB/Khalasi---V1 , branch `main`.
- One-command start: `docker compose up --build`, then open **http://localhost:3000**. Port 3000 shows the Khalasi console (Virtual mode, trip-setup scene), not a server page.
- No secret keys and no `.env` are needed; `.env.example` lists every variable with placeholders. Anything that needs a key (real Sarvam calls, Divyam analysis) is simulated and labelled.
- Smoke check used before submitting: `bash scripts/docker-smoke.sh` (builds, checks `/demo` and `/api/trips`, tears down). Passed on 30 Nov at 12:32 IST against Docker Engine 29.10.
- Own code written during the hackathon: backend engine, API, tests, web console changes, trip screens, eval harness, pilot generator (thousands of lines; `git log` shows the history from 22 Nov).

## 2. Demo video (YouTube, 3 minutes or less)

- Narrated walkthrough, 2 min 24 s, 1600×1000 MP4 (H.264 + AAC), Indian English text-to-speech voice with matching on-screen captions: `.context/khalasi-demo-narrated.mp4` in the build workspace (not committed, 6 MB). Upload as unlisted or public. A silent captioned WebM (1 min 58 s) is beside it as `khalasi-demo.webm`.
- Scenes: trip setup and the first call at 12:00 am with the dinner question, silence while moving to the family alert at 2:30, the family alert page, night operations, pilot results.

## 3. Pitch deck (PDF)

- `docs/pitch-deck.pdf` (source `docs/pitch-deck.html`): 14 slides, one idea per slide, product screenshots, all key points as text: problem and solution, who it is for and how many, what it depends on and what happens if it gets costly or stops, launch plan, what works today, what is simulated. A longer appendix version is `docs/pitch-deck-detailed.pdf`.

## 4. Live link (optional)

- https://khalasi-saandeepboda99-6390.vercel.app/demo (Vercel, tracks `main`).
