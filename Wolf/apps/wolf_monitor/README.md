# Wolf Monitor

Boost, oil pressure, intake air, transmission, coolant, oil temperature and ethanol with your own warning limits, exhaust valve, engine map, Max Cooling and xDrive control, and a fault reader. Built from M Vitals, Engine Config, Flex Fuel and Fault Scanner (MIT, see `LICENSE`).

- **Warnings** show only while the app is on screen: an app here cannot put itself on top of another. While the engine runs and another app is open, the values are read more slowly, and an alarm from that time is listed when you come back.
- **Limits** (Settings, Warning limits) are starting points, not BMW's figures. `Off` disables one. The oil pressure limit rises from the idle value at 1,000 rpm to the other at 4,000 rpm, and is judged only with the engine running.
- **Identifiers** are in `app.json`, `config.dids`, tried in order. The oil pressure ones come from another BMW engine unit's description and are unconfirmed on the B58. Compare with a known reading before relying on them. A value that never moves is shown as "not confirmed".
- **bootmod3 ethanol** from its own memory channel needs `config.bm3Ethanol.address` for your engine software; without it the standard identifiers are used.
- **Tyres** come from the car's own tyre signal; a car that does not fill it is asked at the stability control (0x29, reads only). The sensors send only once the car has moved, so the page may be empty right after a start. Limits: `Tyre pressure too low` (1.8 bar) and `Tyre too hot` (90 °C). Amber also marks a tyre more than 10 % under the car's target. BMW's own tyre warning stays the one to rely on.
- **Warm-up** shows oil, coolant and transmission against the temperatures set in Settings, Warm-up (80 / 80 / 60 °C), the minutes left (measured rise, a typical rate for the first two minutes) and a rev limit to keep to until the oil is warm. It only advises: nothing limits the engine.
- **Exhaust valve** is simulated until armed in Settings, Exhaust valve.
- **Engine map** (MHD or bootmod3, maps 1 to 4) and **Max Cooling** (MHD only) appear on the Tune page once the platform is picked in Settings. One press sends. The map is not sent to an engine with two engine units; Max Cooling goes on only with the engine running. `tune.js`, `bm3_*.js` and `mhd.js` are Engine Config's, unchanged.
- **xDrive** (experimental, its own setting, off by default) switches to rear-wheel drive until the next ignition cycle: two presses, standing still, the other conditions on the page. `xdrive.js` is Engine Config's, unchanged: see [idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps) for the cars it was tried on. `RWD` shows on every page while it is known or asked to be off.
- **PIN for the engine map** (setting, off by default): 4 digits, chosen on the Tune page the first time; locked again when the app leaves the screen; 5 wrong ones block it for 60 s. It covers the map, not Max Cooling. Only a salted hash is saved. Forgotten: delete the app's settings or reinstall it.
- **Hold the Cancel key** (experimental, off by default): the cruise control's Cancel held 2 to 4 s opens the exhaust valve and holding it again goes back, or switches xDrive (standing still, its own setting on). The key is read from the body unit through the shared link (`wheel_link.js`); it works while the app runs, also in the background. If the key is not known on your car, choose Learn.
- Use the exhaust valve, map and xDrive from one app only, not from Engine Config as well.
- **Clearing faults** takes two presses and a car known to stand still.

Test: `node kit/tools/test_wolf_monitor.js`. Emulator: `node kit/tools/emu.js wolf_monitor`. Logo: `python3 kit/tools/make_wolf_logo.py`.
