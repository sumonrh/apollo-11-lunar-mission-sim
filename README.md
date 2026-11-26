# APOLLO 11 · MISSION SIMULATION

An interactive, real-time 3D reconstruction of the Sun–Earth–Moon system and the complete Apollo 11 mission, built with Three.js r187 and plain ES modules. Run it locally, launch from Pad 39A, fly the translunar coast, land the Eagle, and splash Columbia down in the Pacific.

> **Live simulation:** true SI units, an N-body celestial model, adaptive high-order integration, patched-conic targeting, a camera-relative floating origin, a functional AGC/DSKY-inspired overlay, and an automatic mission state machine with a phase scrubber.

---

## Open it

**Double-click `index.html`.** It is a fully self-contained build: the application bundle, CSS, Three.js and all planet textures are embedded in that single file. No server, install, terminal command or network connection is required.

Optional development server (also serves the original modular page):

```bash
npm start
# http://localhost:5173            standalone build
# http://localhost:5173/index-modular.html   modular source page (requires HTTP)
```

The modular ES-module sources remain in place for development. After changing them, regenerate the single-file build with:

```bash
npm run build:standalone
```

That command bundles Three.js, the app modules, the CSS and the local textures into `index.html`.

---

## What is simulated

### 1. Physics and celestial mechanics

- **True SI units** — metres, kilograms, seconds — throughout `physics.js`, `missionController.js`, and the guidance layer.
- **Newtonian N-body gravity** for the Sun, Earth, Moon, and the active spacecraft. Massless spacecraft do not perturb the planets, but they feel every planet and moon, plus their thrust.
- **Classical RK4** with adaptive sub-stepping. The controller chooses a step based on phase and proximity: about 30–120 s during coast, 2 s near a body, 0.5 s during powered ascent/descent/docking, and 0.05–0.25 s during entry and parachute descent. The time-warp cap prevents the integrator from being asked to do absurd work during critical flight.
- **Initial conditions** use real masses/radii, Earth's 0.0167 orbital eccentricity, the Moon's 384,400 km semi-major axis, 0.0549 eccentricity and 5.145° inclination to the ecliptic. The Earth–Moon pair is embedded in a barycentric heliocentric state.
- **True orbital motion** is preserved independent of the visual scale. The Sun is not pinned: the initial state removes the centre-of-mass drift and the total momentum.

### 2. Floating origin, precision and scale

A 1 AU scene cannot be rendered naively in 32-bit WebGL coordinates. The renderer:

- keeps all positions in **double-precision JavaScript metres**;
- renders the scene in a **camera/focus-relative origin** recomputed every frame;
- uses `logarithmicDepthBuffer: true` with a near plane of 8 cm and a far plane of 2.2 × 10¹³ m;
- optionally exaggerates body radii (Sun ×2.2, Earth ×3.2, Moon ×4.0) and lifts spacecraft just above the exaggerated surface near a planet, without changing the physics.

A **TRUE / VISUAL** switch in OPTICS blends between the physically correct radii and the readable visual-scale view. Camera framing, orbit lines, labels, and local terrain all respond to the scale blend.

### 3. Visuals

- Procedural star field with a Milky Way band.
- A shader Sun with granulation, limb colour, corona sprites and directional sunlight.
- Earth with day/night terminator, city lights, cloud layer, ocean specular highlight, normal-map detail, and an atmospheric rim shader.
- Moon with the LRO-based 2K map, bump detail, a Mare Tranquillitatis landing-site marker, a local regolith patch and cratered terrain.
- Hand-built Saturn V (S-IC/S-II/S-IVB/SLA/CSM/escape tower), modular CSM, Command Module, and LM descent/ascent stages. Stages actually disappear at the modelled separation events; the LM descent stage stays on the Moon after ascent.
- Engine plumes, staging puffs, transposition/extraction animation, RCS final approach, plasma entry glow, parachutes, flag, dust, and splash rings.
- Dynamic osculating orbit lines, a translunar / lunar conic, a rolling spacecraft trail, and HTML labels projected into 3D.

### 4. Mission profile

The automated sequence in `missionController.js` implements:

1. **Launch and staging** — a guided ascent reference with S-IC/S-II/S-IVB timing, pitch-over, staging, and a P11-style insertion into a 185 km parking orbit. The ascent is a guided, force-shaped trajectory; free flight from orbit insertion onward is fully N-body.
2. **Translunar injection** — a Lambert search over the launch window, B-plane offset targeting for a safe lunar perilune, an S-IVB impulse with burn plume, transposition, LM extraction and a visible docking configuration.
3. **Midcourse corrections and lunar approach** — two MCCs use the cached N-body ephemeris to hold the arrival target; a 500 km safe lunar orbit is captured, with the orbit plane arranged to pass over the landing site.
4. **Powered descent and landing** — LM undocking, a PDI on the desired orbital phase, AGC-style P63 braking, P64 approach, P66 vertical descent, a 1202 alarm, contact light, flag deployment and dust.
5. **Lunar ascent and rendezvous** — a P12-inspired ascent to the CSM's orbit, Lambert rendezvous planning, terminal RCS translation, and docking.
6. **TEI and return** — LM jettison, a lunar escape/TEI burn, a geocentric return MCC, a daylit guided entry-interface condition, plasma entry, parachute deployment, ocean splashdown, and a mission-complete card.

The **FLIGHT PLAN** scrubber can jump to Launch, TLI, LOI, Landing, Ascent, Return, or Reentry. Each jump reconstructs a physically consistent state vector at the chosen epoch from the cached ephemeris; it does not replay a canned animation.

### 5. AGC / DSKY layer

`agcGuidance.js` is a modern JavaScript port of the **concepts and program state machine** of the Apollo Guidance Computer, not an AGC emulator. It implements:

- **P11** Earth-orbit insertion (launch/insertion telemetry)
- **P30** external Δv (TLI, LOI, TEI)
- **P20** rendezvous
- **P12** lunar ascent
- **P63** braking, **P64** approach, **P66** vertical descent
- **P61** entry
- thruster/attitude helpers and the DSKY keypad/display state

The DSKY exposes PROG / VERB / NOUN, three 5-digit registers, AGC status lights, the mission-appropriate source (`Comanche055` for the CSM and `Luminary099` for the LM), and a working keypad. During the descent, a simulated **1202 executive overflow** appears with the historical "guidance continuing" response; `RSET`/`KEY REL` clears it.

The original AGC source is available at [chrislgarry/apollo-11](https://github.com/chrislgarry/apollo-11). The reference files used for the mapping comments include:

- `Comanche055/P11.agc`, `P30-P37.agc`, `P20-P25.agc`, `CM_ENTRY_DIGITAL_AUTOPILOT.agc`, `EXECUTIVE.agc` (the `OCT 1202` bailout)
- `Luminary099/P12.agc`, `ASCENT_GUIDANCE.agc`, `THE_LUNAR_LANDING.agc` (P63 braking), `LUNAR_LANDING_GUIDANCE_EQUATIONS.agc` (P64/P66), `GENERAL_LAMBERT_AIMPOINT_GUIDANCE.agc`

---

## Controls

| Input | Action |
|---|---|
| Drag / wheel | Orbit / zoom the camera |
| `Space` | Play / pause |
| `H` or `?` | Flight-operations briefing |
| `T` | True ↔ visual scale |
| Timeline buttons | Jump to a mission phase |
| OPTICS buttons | Focus Sun / Earth / Moon / Columbia / Eagle |
| Time-compression slider | Target warp 1×–100,000× |
| DSKY keypad | Enter VERB/NOUN/PROG values |

The **AUTO DIRECTOR** switch keeps the camera on the action (vehicle during burns, LM during the landing) unless you take manual focus. The **ADAPTIVE LIMIT** badge in the time bar shows when the guidance cap is lower than the requested warp.

---

## Files

```
index.html            generated single-file app (open this by double-clicking)
index-modular.html    modular ES-module development page (requires HTTP)
build-standalone.mjs  esbuild bundle + texture inliner
styles.css            mission-control design system + responsive layout
main.js               renderer, floating origin, camera, time loop, scene wiring
missionController.js  mission state machine, burns, landings, jumps, telemetry
physics.js            SI N-body, RK4, ephemeris, Lambert, conics, atmosphere
agcGuidance.js        DSKY, P11/P12/P20/P30/P61/P63/P64/P66 concepts, ascent path
models.js             celestial views, Saturn V / CSM / LM, plumes, effects
ui.js                 mission panel, DSKY, timeline, labels, modals
config.js             constants, visual scale, phase table, historical epochs
server.js             zero-dependency static server
vendor/               three.module.js, three.core.js, OrbitControls.js (r187)
assets/               Earth day/night/cloud/spec/normal maps, Moon 2K
```

---

## Accuracy and intentional simplifications

This is a simulation built for exploration, not a flight-certified reconstruction. The important orbital mechanics is real; the following choices keep it readable and robust:

- **Simplified Earth orientation.** The Earth's spin axis is ecliptic north; obliquity and precession are not modelled. The simulated launch site is an equatorial node chosen so the ascent plane is the Moon's orbital plane. A local Cape Canaveral-style complex and a 16 km land/sea terrain render the site. The UI labels it “Launch Complex 39A · SIM.”
- **Guided ascent.** Launch and lunar ascent use a smooth reference ascent trajectory so the stage timeline is reliable. Earth orbit insertion is handed to the N-body integrator with a P11-style circular trim. Everything after orbit insertion is integrated.
- **Orbital maneuvers are impulsive patched-conic solutions** with finite-burn visual plumes. Lambert/aim-point targeting uses the cached N-body ephemeris. MCCs correct the resulting trajectory. Powered descent/ascent, the final RCS approach, atmosphere and parachutes are force-integrated.
- **Safe lunar orbit.** The operational lunar orbit is 500 km, not Apollo's 110 km. The coarser MCC/B-plane solution can guarantee a safe 500 km capture; the descent from there is a valid powered descent and the LM still lands at Tranquility Base. The entry in the DSKY/README uses the actual simulated altitude.
- **Compressed timeline.** The TLI and lunar phases use a launch-window search and a shortened lunar-orbit checkout. The surface stay is compressed for the demo. The scrubber dates in the FLIGHT PLAN are the alternate, precomputed jump epochs; the continuous mission has its own equivalent sequence.
- **Transposition** is represented by a short visual extraction animation and the modular CSM/LM flight configuration.
- **No post-processing bloom**; the glows are additive sprites and shaders. This keeps the app dependency-free and fast.

These are documented in code comments where they occur.

---

## Performance notes

- One directional sunlight + low ambient/fill; no shadow maps (space lighting).
- The celestial ephemeris is pre-integrated once at startup (11.5 days), then sampled for targeting and jump states.
- Orbits and trails rebuild at a few Hz; UI telemetry at about 11 Hz; labels every frame.
- If your GPU is modest, reduce the browser zoom / window size; the renderer caps device pixel ratio at 2.

---

## Credits and licenses

- **Three.js r187.0** — MIT. Vendored under `vendor/`.
- **Earth 8K day, 4K Black Marble night, 4K cloud, ocean specular & topography normal maps** — NASA Visible Earth / Blue Marble Next Generation (July), NASA Earth Observatory Black Marble 2016, MODIS/VIIRS global cloud maps, GEBCO/SRTM elevation.
- **Moon 8K albedo & 4K LOLA elevation/normal maps** — NASA Scientific Visualization Studio (SVS 4720) CGI Moon Kit (Lunar Reconnaissance Orbiter WAC & LOLA), public domain.
- **Live satellite tile streaming** — NASA Moon Trek LRO WAC 303ppd WMTS, Esri World Imagery, and optional user-supplied Google Map Tiles API key (`tileGlobe.js`).
- **AGC reference code** — the Apollo Guidance Computer source transcription at [chrislgarry/apollo-11](https://github.com/chrislgarry/apollo-11); NASA/AGC heritage. The modern guidance port is original.
- **Procedural artwork** — sun texture, star field, foil/regolith textures, Saturn V livery, UI, and models were made for this project.
- **Saturn V / Apollo hardware** — geometry is a modular approximation for visualisation, not engineering CAD.

---

*“The Eagle has landed.” — Tranquility Base, 20 July 1969.*
