# HumKeys

Hum a melody into your phone and get it back as keyboard notes, with chords and a bass line. Export to MIDI or WAV for beat making.

## Put it online (GitHub Pages)

1. Create a new empty repo on GitHub, for example `HumKeys`.
2. Add all the files in this folder to the repo root: `index.html`, `style.css`, `config.js`, `music.js`, `audio.js`, `app.js`.
3. In the repo go to Settings, then Pages. Set the source to the `main` branch and the `/ (root)` folder.
4. Open the link GitHub gives you on your phone. The mic only works on https pages, and GitHub Pages is https.

For Netlify later, connect the same repo. There is no build step, so leave the build command empty and publish the root folder.

## How it works

- **Mic**: the browser mic runs with echo cancellation, noise suppression and auto gain turned off. The mic is never played back through the speaker. The beat is shown on screen, and the optional click only plays if you tick the headphones option.
- **Pitch**: the pitch is read about 40 times a second (YIN method). Steady stretches become notes. Very short blips are removed.
- **Key**: the app can find the key from your humming, or you can set it. Notes are snapped to the key. It also measures if you hummed a little sharp or flat overall and corrects for that.
- **Chords and bass**: for each bar the app picks the chords that fit your melody best, with common progressions favoured. Tap a chord above the piano roll to try another.
- **Export**: MIDI with three tracks (melody, chords, bass), melody only MIDI, or a WAV audio file.

## Supabase

The app saves to the `hk_projects` and `hk_notes` tables in the quiz game Supabase project (see `supabase-schema.sql`). Each phone sends a random device id and can only see its own rows. `config.js` holds the project URL and the publishable key, which is safe to expose.

## iPhone notes

- Turn the silent switch off if playback is quiet.
- The first time, Safari asks for mic permission. Tap Allow.
