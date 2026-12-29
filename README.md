# fit/analyzer

Client-side cycling dual-recording analyzer and live Web Bluetooth power meter comparison tool.

Live app: https://fit-analyzer-psi.vercel.app

## What it does

- **File comparison (`.fit`, `.tcx`, `.gpx`, `.csv`)**:
  - Load any number of activity files locally in the browser (nothing is uploaded).
  - Exact 1-second regular grid keeping `null` dropouts separate from `0 W` coasting.
  - UTC timestamp or elapsed alignment, cross-correlation auto-align, and manual `±1s` / `±10s` offset controls.
  - Synchronized zoomable charts (`uPlot`) for Power, Power Delta (W or %), HR, Cadence, Speed, Altitude, and L/R Balance with centered moving-average smoothing.
  - Raw 1s summary metrics (recalculated on the active zoom window): Avg, Avg ≠ 0, Coggan NP, Max, Work (kJ), Dropouts, Mean/Median Bias, MAE, RMSE, R², OLS fit (`a·x + b`), thermal/time drift (W/h), and `±2% / ±5%` tolerance bands.
  - Automatic ERG Power Smoothing detection and a Steady-State filter (`|ΔP| ≤ 15 W/s`).
  - What-if power scaling (%) and constant offset (W) simulation per track.
  - Power-band and cadence-band breakdowns, Mean Maximal Power (MMP) curve, and Bland-Altman / identity scatter plot.
  - Export aligned CSV, export individual tracks as `.fit` files, or copy a Markdown summary table.

- **Live BLE dual/multi-recording** (Chrome / Edge over HTTPS):
  - Pair 2+ Bluetooth Cycling Power meters (`0x1818` / `0x2A63`) and an optional HR strap (`0x180D`).
  - Zero-offset calibration (`0x2A66`) directly from the pairing screen when supported by the sensor.
  - FTMS smart trainer control (`0x1826` / `0x2AD9`) in **Slope (%)** (default, avoids ERG smoothing) or **ERG (W)** mode, with short guided tests.
  - Screen Wake Lock, Pause/Resume, auto-reconnect on drop, 10s localStorage crash recovery, and automatic lag alignment when opening the recorded session in the analyzer.

## Local development

```bash
npm install
npm run dev
```

Run tests and production build:

```bash
npm test
npm run build
```

## Notes on Web Bluetooth

- Works in **Chrome** and **Edge** on Windows, macOS, Android, and Chromebook.
- **Brave** disables Web Bluetooth on desktop by default (enable `Web Bluetooth API` in `brave://flags` or use Chrome/Edge).
- **Safari**, **Firefox**, and iOS browsers do not support Web Bluetooth; the file analyzer tab works in all browsers.
