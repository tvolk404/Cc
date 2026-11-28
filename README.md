# Sound Level Meter

A web app that measures noise levels in decibels with your device's microphone. It runs fully in the browser with no build step and no dependencies, and audio never leaves the device.

## Features

- **Live level** in dB(A) or dB(Z), with standard **Fast (125 ms)** and **Slow (1 s)** time weighting
- **A-weighting** filter based on IEC 61672 (0 dB at 1 kHz, −19 dB at 100 Hz), so readings track how loud sounds seem to people
- **Session stats**: Min, Max, Peak, Leq (the energy average) and duration
- **60-second history chart** with the 85 dB hearing-risk line
- **Safe listening time** from the session Leq (NIOSH: 85 dB(A) for 8 h, 3 dB exchange rate)
- **Reference scale** of everyday sounds that highlights the current level
- **Calibration offset**, saved on the device
- Echo cancellation, noise suppression and auto gain are turned off so the browser doesn't change the signal
- Light and dark theme; keeps the screen awake while measuring where supported

## Run it

Browsers only allow microphone access on `https://` or `localhost`, so serve the folder instead of opening the file directly:

```bash
python3 -m http.server 8000
# then open http://localhost:8000
```

To use it on your phone, host it over HTTPS. The easiest way is GitHub Pages: repository **Settings → Pages → Deploy from a branch**, then pick the branch and `/ (root)`.

## Accuracy

Phone and laptop microphones are not calibrated measuring instruments, so readings are estimates. The app measures the signal in dBFS (decibels relative to the microphone's maximum) and adds a calibration offset, 100 dB by default, to estimate sound pressure level. For better accuracy, put the device next to a calibrated sound level meter and move the **Offset** slider until both show the same number.

Most mobile microphones also lose accuracy below about 30–35 dB and above about 100–110 dB.

## How it works

| File | Role |
| --- | --- |
| `index.html` | Page structure |
| `styles.css` | Styling and light/dark theme |
| `app.js` | Microphone setup, A-weighting filter, stats, chart and UI |
| `meter-worklet.js` | AudioWorklet that squares every sample and applies Fast/Slow integration on the audio thread |

Signal chain: microphone → A-weighting (three biquad filters, normalized at 1 kHz) or bypass → level meter worklet → main thread, 20 updates per second.
