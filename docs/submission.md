# Round 2 submission checklist (30 Nov 2026)

Submit once, by 11:59 pm. Three things, plus the optional live link.

## 1. Code on GitHub

- Repo (public): https://github.com/SaandeepB/Khalasi---V1 , branch `main`.
- One-command start: `docker compose up --build`, then open **http://localhost:3000**. Port 3000 shows the Khalasi console (Virtual mode, trip-setup scene), not a server page.
- No secret keys and no `.env` are needed; `.env.example` lists every variable with placeholders. Anything that needs a key (real Sarvam calls, Divyam analysis) is simulated and labelled.
- Smoke check used before submitting: `bash scripts/docker-smoke.sh` (builds, checks `/demo` and `/api/trips`, tears down). Passed on 30 Nov at 12:32 IST against Docker Engine 29.10.
- Own code written during the hackathon: backend engine, API, tests, web console changes, trip screens, eval harness, pilot generator (thousands of lines; `git log` shows the history from 22 Nov).

## 2. Demo video (YouTube, 3 minutes or less)

- Recorded walkthrough with on-screen captions, 1 min 58 s, 1600×1000 WebM (YouTube accepts WebM): `.context/khalasi-demo.webm` in the build workspace (not committed). Upload as unlisted or public; add voice-over if you want, the captions carry the story on their own.
- Scenes: trip setup and the first call at 12:00 am with the dinner question, silence while moving to the family alert at 2:30, the family alert page, night operations, pilot results.

## 3. Pitch deck (PDF)

- `docs/pitch-deck.pdf` (source `docs/pitch-deck.html`). Text-first: problem and solution, who it is for and how many, what it depends on and what happens if it gets costly or stops, launch plan, what works today, what is simulated or pending.

## 4. Live link (optional)

- https://khalasi-saandeepboda99-6390.vercel.app/demo (Vercel, tracks `main`).
