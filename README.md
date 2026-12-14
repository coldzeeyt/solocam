# solocam

Private phone camera to Meld relay.

- Phone: `/go?key=YOUR_KEY`, tap **Go live**.
- Meld: Browser layer with `/watch?key=YOUR_KEY&clean=1`.
- Status (PC only): `/status?key=YOUR_KEY`.

Watch page options: `clean=1` (no extra text), `fill=1` (crop to fill), `mute=1`, `brb=TEXT` (custom BRB text), `meld=0` (don't control Meld).

Phone features: auto quality, Twitch chat overlay, zoom, flashlight, mic meter, Meld scene buttons, PC status toggle.
When the feed stalls or the phone loses signal, the watch page shows BRB / buffering over the last frame. Ending the stream on purpose clears it.

Set `STREAM_KEY` in Railway variables.
