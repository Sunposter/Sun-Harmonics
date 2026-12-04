# Sun Harmonics

Turn images of any size into sound, damage the signal the way a radio would, and decode it back into a picture.

![Sun Harmonics: a test card encoded as FM audio, passed through echo and noise, and decoded](docs/screenshot.png)

Sun Harmonics is inspired by the look of pictures that have been sent over slow-scan television (SSTV). Real SSTV is slow (tens of seconds to minutes per picture) and limited to small images. Sun Harmonics keeps the analogue character but packs the picture much more densely, so a 640×480 image becomes about 11 seconds of audio and a full HD image about a minute. Because the signal stays analogue, damage shows up as grain, ghosts, streaks and slants instead of a broken file.

It is one self-contained HTML page. Everything runs in your browser; no image or audio leaves your computer.

## Using it

1. **Load an image.** Drop, paste or click in the Source box. A test card loads at start.
2. **Choose how it is encoded.** New images default to FM wide, YUV colour and a density of 1 sample per pixel.
3. **Add effects** from the signal chain on the right. The picture updates automatically.
4. **Listen** with *Play signal* (damaged) or *Clean*. A line moves down the picture showing which part is being sent.
5. **Save** the decoded picture as PNG, or the audio as WAV to process in other software, then use *Import audio* to decode it again.
6. **Feed back** re-encodes the decoded picture so damage builds up over generations.

### Encoding modes

| Mode | How a pixel is carried | Character |
|---|---|---|
| Baseband | The sample's level is the brightness | Densest (1 sample per pixel); sounds like harsh noise |
| FM wide | Brightness sets a frequency spread across the audio band | Grain and colour shifts under noise; tunable |
| Classic SSTV | Brightness sets a frequency between 1500 and 2300 Hz, like real SSTV | Slow and warbly; the authentic sound |

Colour can be sent as RGB (three scans per line), YUV (brightness plus half-resolution colour, like SSTV's Robot modes) or mono. **Density** (samples per pixel) trades length for robustness: lower is shorter and effects hit harder.

Every signal starts with a short tone header that records its settings, so a WAV that has been edited, resampled or padded with silence still decodes automatically. If the header is destroyed, enter the settings by hand under *Decode › Manual parameters*.

### Effects

Effects run top to bottom, roughly in the order a real signal meets them:

- **Transmitter:** overdrive
- **Studio:** multipath, echo, flanger, phaser
- **Sky-wave propagation:** Watterson HF channel, selective fading, auroral flutter, mistune and Doppler, satellite pass, fading (QSB), dropouts
- **Other signals on the channel:** crosstalk (QRM) from a second picture you choose, carrier interference and mains hum, noise and static crackles
- **Receiver and recording:** bandwidth filter, tape speed with wow and flutter, lossy codec, bit crush

*Randomise* switches on two or three effects at gentle settings. The **seed** sets the random pattern of noise, crackles and dropouts.

### Decoding

- **Lock** follows each line's sync pulse; **Free-run** ignores it, so speed errors become slants and tears.
- **Clock trim** and **H offset** shift the picture deliberately.
- **Line AGC** re-levels baseband lines; **Auto-tune** cancels FM mistuning.

## Running it

Open `index.html` in a modern browser (Chrome, Edge, Firefox or Safari). No server or install is needed.

### Publishing on GitHub Pages

1. Push this repository to GitHub.
2. In the repository, go to **Settings › Pages**.
3. Under *Build and deployment*, choose **Deploy from a branch**, pick your main branch and the **/ (root)** folder, and save.

After a minute the app is live at `https://<your-username>.github.io/<repository-name>/`.

## Development

The page is built from two source files:

- `src/dsp.js`: the signal engine (encoder, header, effects, decoder, spectrogram, WAV reading and writing). It runs in a Web Worker and also loads in Node for tests.
- `src/app.html`: the interface. It contains a `/*DSP*/` placeholder where the engine is inlined.

After editing either file, rebuild and test (Node 18 or later; no dependencies):

```sh
npm run build   # writes index.html
npm test        # encode/decode round trips for every mode, header detection, WAV import, every effect
```

Commit the rebuilt `index.html` so GitHub Pages serves the latest version.

### Limits

- Signals are capped at 32 million samples (about 11 minutes at 48 kHz) to keep browser memory in check. For very large images, lower the density, use YUV, or set *Max size*.
- Audio imported from compressed formats (MP3, OGG and so on) decodes, but with extra artefacts from the compression.

## Licence

[MIT](LICENSE)
