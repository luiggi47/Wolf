# Wolf Monitor

A car-monitoring app for BMW's iDrive 7 (MGU) head unit, made for the B58.

> **Beta: tested in simulation only, not yet on a real car.** Use it at your own risk. Compare its values with a known reading before you rely on them, and keep relying on the car's own warnings.

![Monitor page](docs/screens/monitor.png)

## What it does

- **Monitor:** boost, oil pressure, intake air, transmission, coolant and oil temperature, and ethanol content, with your own limits that flash red
- **Warm-up:** when the oil, coolant and transmission are warm, and how many minutes are left
- **Tyres:** pressure, temperature and the car's target for each wheel
- **Exhaust:** open, close or hand back the exhaust valve (simulated until you arm it in Settings)
- **Tune:** engine map and Max Cooling for MHD, engine map for bootmod3, with an optional PIN
- **xDrive:** rear-wheel drive until the next ignition cycle (experimental, off by default)
- **Faults:** reads and clears stored fault codes

| Warm-up | Tyres | Faults |
|---|---|---|
| ![Warm-up page](docs/screens/warmup.png) | ![Tyres page](docs/screens/tyres.png) | ![Faults page](docs/screens/faults.png) |

## Install

You need a car with the [MGU Store](https://github.com/robertnisipeanu/mgu-store).

1. In the Store, open **Sources**, then **Add source**.
2. Type `luiggi47/Wolf` and choose the `main` branch.
3. Install **Wolf Monitor**. The head unit builds it from this source.

It needs the GPU renderer and Controller gate tools from [idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps), which the Store includes as a source.

## Good to know

- Warnings show only while the app is on screen.
- The limits are starting points, not BMW's figures. Set your own in Settings.
- The oil pressure identifiers are unconfirmed on the B58.
- Do not control the exhaust valve, engine map or xDrive from another app at the same time.
- Ethanol works with any flex fuel sensor the engine unit reads, if the tune fills a standard value or is a known bootmod3 build. For MHD there is an experimental search.
- Do not operate the app while driving.

More detail: [apps/wolf_monitor/README.md](apps/wolf_monitor/README.md).

## Try it on a computer

With Python 3 and Node.js installed:

```bash
node kit/tools/emu.js wolf_monitor
```

Then open http://localhost:8077. Tests: `node kit/tools/test_wolf_monitor.js`.

## Credits and licence

Built from M Vitals, Engine Config, Flex Fuel, Warm-Up and Fault Scanner in [idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps) by cauliflowermossgrape, with its app kit (`kit/`). The fault descriptions (`apps/wolf_monitor/dtc_db.pack`) are that project's file, unchanged. MIT, see [LICENSE](LICENSE); the fonts and the renderer code have their own licences beside them.

Not affiliated with BMW, MHD or bootmod3. This repository contains no BMW software. Never commit `oap-sdk`, `dist/` or a built `.mgu` / `.tgz`: those contain BMW's code.
