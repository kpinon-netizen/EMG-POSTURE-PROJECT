# EMG Posture Classifier

Detects whether the user is **standing** or **laying down** from surface EMG on the calf
(gastrocnemius/soleus). The calf stays tonically active while standing for balance and is
nearly silent when laying down. Classification uses time-domain + FFT features and a
logistic regression model trained in the browser.

## Files

| File | What it is |
|---|---|
| `game.js` | Tap Brawl, the multiplayer platform fighter loaded by `index.html`. |
| `eyes.js` | Eye control tab: webcam gaze tracking with clicks by foot tap. |
| `race.js` | Sky Race, the multiplayer 3D bird racer (Three.js). Boost = flex intensity and foot taps. |
| `usc-data.js` | Real USC University Park Campus geometry from OpenStreetMap (© OpenStreetMap contributors, ODbL): buildings with heights, roads/paths, lawns/pitches, stadiums, trees, lamps, benches, fountains, POIs. Origin 34.0205N 118.2855W. Loaded before `race.js`. |
| `la-data.js` | Same format for downtown Los Angeles (about 2,300 buildings up to 335 m, 7,800 road/path ways). Origin 34.0505N 118.2475W. |
| `index.html` | Main web app (no build, no dependencies). Reads the ESP32 over Web Serial, filters, computes FFT features, records labeled data, trains, predicts live, saves/loads models. Open in Chrome or Edge. |
| `esp32_emg_stream/esp32_emg_stream.ino` | Arduino firmware for ESP32-S3. Samples GPIO4 at 2 kHz, prints one 12-bit value per line over USB serial. |
| `amplifier-schematic.html` | Schematic, parts list and design math for the analog front end. Published as an Artifact: https://claude.ai/artifact/PHzTN2T7YtHohTr5mfEKxc |
| `prompt.md` | Reusable project brief to paste into a new AI session. |

## Signal chain

```
Calf electrodes → 10k series R → INA333 (G=11, REF=VREF)
  → Sallen-Key HPF 20 Hz (U1B) → Sallen-Key LPF 500 Hz (U1C)
  → non-inverting gain ×101 (U1D; Rg 1k returns to VREF through Cg 47 µF, so DC gain = 1)
  → 100 Ω → ESP32-S3 GPIO4 (ADC1)
Shin electrode → VREF. VREF = 1.65 V from a 10k/10k divider buffered by U1A.
Single 3.3 V supply from ESP32 3V3 through a 10 Ω + 10 µF + 100 nF filter. Battery only.
```

- Total gain ≈ 1,111 in the passband. Output idles at ~1.65 V ≈ 2,180 raw counts (ESP32-S3 at 12 dB attenuation reads ~0–3.1 V; varies by chip). `cfg.mid` = 2048 is fine because the high-pass removes the DC.
- Cg is required: without it, MCP6004 offsets (up to ±4.5 mV per section) × 101 can shift the output by >1 V.
- U1 = MCP6004 (quad rail-to-rail). U2 = INA333 (MSOP-8, needs a breakout).
- INA333 pins: 1 & 8 = RG (gain resistor only), 2 = −IN, 3 = +IN, 4 = V−/GND, 5 = REF, 6 = OUT, 7 = V+.
- MCP6004 pins: A = 1/2/3 (out/−/+), B = 7/6/5, C = 8/9/10, D = 14/13/12, 4 = V+, 11 = GND.

## Settings that must stay in sync

- **Sample rate**: `FS` in the `.ino` must equal "Sample rate" in the web app (default 2000 Hz). The header pill shows the measured rate and turns orange if it is off by >10%.
- **ADC pin**: must be an ADC1 pin (GPIO1–10); ADC2 conflicts with Wi-Fi.
- **Serial protocol**: plain text, one integer per line (commas also accepted). Baud 921600 (ignored on native USB CDC).
- **Band-pass high cutoff** must be < 0.45 × sample rate (validated in `applyConfig`).

## Web app internals (`index.html`)

- Pipeline per sample: subtract ADC midpoint → 4th-order Butterworth HP + LP (cascaded RBJ biquads) → mains notch + harmonics → ring buffer.
- Every hop (N/2 samples) a window of N samples (default 512 = 256 ms) → `extract()`:
  ln RMS, ln MAV, ln waveform length, zero-crossing rate, mean freq, median freq,
  ln band powers and relative band powers for bands `[lo,50,100,200,hi]`.
- Model: class-balanced L2 logistic regression (`fitLR`), standardized features. Held-out test = last 25% of each recording take (time-contiguous, avoids overlap leakage). Final model is refit on all data.
- Prediction: P(standing), averaged over the last `smooth` windows.
- Persistence:
  - `localStorage['emgPosture.model']`: last trained/loaded model, auto-restored on page load.
  - `localStorage['emgPosture.dataset']`: recorded windows, saved when a take stops.
  - "Save model" downloads JSON: `{type:'emg-posture-logreg', version, trained, cfg, features, mu, sd, w, b, heldOutAcc, ...}`. Loading a model restores its `cfg` so features are computed identically.
  - CSV export/import for raw feature data (first line `# fs=..;lo=..;...`).
- Features are tied to settings via `cfgKey()`. Data/models from different settings are ignored or flagged.
- Demo mode generates synthetic standing/laying EMG for testing without hardware.

### Tabs
1. **Record & Train**: everything above.
2. **Test: FFT vs ML**: compares two detectors built by `train()` from the same data.
   - **FFT rule** (`model.fftRule`, no ML): one FFT-derived feature (total/band/relative power, mean/median freq) + one threshold. `fitThreshold` sweeps thresholds for best balanced accuracy; "auto" picks the best feature. Score = sigmoid(dir·(x−thr)/scale) so it can be smoothed like ML.
   - **ML**: the logistic regression.
   - **Guided protocol**: 5 s lead-in, then alternating postures with spoken cues. The first `settle` seconds of each posture are excluded from accuracy.
   - **Metrics** (`testMetrics`): accuracy, per-class recall, reaction time (first of 3 consecutive correct windows after a cue), missed transitions, false flips. Results export as CSV.
   - In demo mode the simulated posture follows the cues.
   - The guided protocol is `makeTester(opts)`, shared with the Foot tap tab (`PT` = posture, `KT` = tap).
3. **Share live**: everyone streams **raw ADC samples**. Each page classifies every person with its *own* posture model and FFT rule (`peerSamples` runs the full filter → FFT → model pipeline per peer). Nobody reports a status by hand.
   - Topic `emgposture/v2/<room>/sig/<clientId>`, non-retained JSON `{v:2,name,fs,mid,seq,d}` every 250 ms. `d` = base64 of a Uint16Array (~500 samples, ~5 KB/s per person).
   - A peer whose `fs` differs from local `cfg.fs` is shown as "rate mismatch".
   - **Monitoring** (`TRK`, one tracker per person, you included, even outside a room). `trackWindow()` is fed from `onWindow` (you) and `peerSamples` (peers). It keeps:
     - the posture state with hysteresis (0.6 / 0.4), time spent standing or down, and the number of changes
     - a 10-minute per-second timeline
     - a 60 s median-frequency trend
   - **Alerts** are computed locally for everyone. They show as a sticky banner on every tab, with beeps, optional speech and a flashing page title.
     - Possible fall: P(standing) drops from >0.8 to <0.2 within `alFallWin` s, then stays down for `alConfirm` s.
     - Inactivity: down for longer than `alInactive` minutes.
     - Standing up clears a fall alert. Calf EMG can't tell sitting from laying, so a fast sit-down can also trigger a fall alert.
   - **Fatigue test** (`FAT`): records (t, median freq, RMS) for a chosen person, you or a peer. Windows below 30% of the median RMS are dropped as rest. A linear fit gives the slope in Hz/s, % per minute and R². Exports CSV.
     - The demo state `raise` simulates a tiring calf: the band shifts about 45% lower over 60 s.
4. **Foot tap**: separate dataset/model (`TAP`, localStorage `emgPosture.tapDataset` / `emgPosture.tapModel`, file type `emg-tap-logreg`). Classes `tapping` / `still` while seated (heel taps use the calf).
   - Features = the 14 posture features + std, range and mean of ln RMS over the last 8 windows.
   - `TAP.state` (ML or FFT rule, chosen with `kMethod`) gates the fast 32 ms envelope detector `envBlock()`. That detector fires one `emgtap` window event per burst onset, with a 150 ms refractory period.
5. **Tap Brawl** (`game.js`): online platform fighter. Keyboard moves the fighter; an `emgtap` event (or J, if enabled) attacks.
   - 9 **original** fighters in `ROSTER`, drawn procedurally on canvas. Don't replace them with characters from existing franchises.
   - Network topics under `emgposture/v1/game/<room>/`: `s/<id>` = state at 20 Hz; `h/<victimId>` = hit (QoS 1, the attacker detects hits and the victim applies knockback); `c` = match start `{type:'start',m,ids}`.
   - Fighters appear at random spots above the platforms that don't move (`spawnSpots`/`randomSpot`; entering, arena change, after a KO). At a match start `matchSpot(matchId, index)` shuffles identically on every client so players get different spots. There is no practice dummy (the user asked for it to be removed).
   - Each client simulates only its own fighter. Remote fighters are extrapolated and smoothed. 3 stocks; last fighter standing wins.
   - 6 original arenas in `ARENAS` (Sky Ruins, Twin Peaks, Floating Isles, Cloud Ferry, Frozen Lake, Ember Tower), each with its own platforms, spawn points, respawn point, `grip` (ice = 0.22) and background decoration.
     - Moving platforms are timed by `Date.now()`, so every client sees them in the same place. Fighters standing on one are carried by its `dx`.
     - Picking an arena publishes `{type:'arena',a}` on `c` so the whole room switches. The start message carries `a`.
   - `game.js` talks to the page only through `window.EMG` (`loadMqtt`, `randCode`, `broker`, `name`, `tapReady`, `activeTab`, `css`).
6. **Flex intensity** (in `index.html`, `FLEX`): regression of effort 0–100% from the same windows. localStorage `emgPosture.flexDataset` / `emgPosture.flexModel`, file type `emg-flex-ridge`.
   - Features = the 14 posture features + linear RMS (`flexFeat`). Labels are the calibrated levels 0/0.25/0.5/0.75/1.
   - **ML** = standardized ridge regression (`fitRidge`, λ = 0.03·n, solved with `solveLin`). **RMS curve** (no ML) = median linear RMS per level, forced monotonic, interpolated (`fitCurve`/`predictCurve`). Held-out = last 25% of each take; reports MAE and R².
   - Guided calibration (`flexCalStart`/`flexCalTick`): 3 s lead-in, then each level for `xDur` s per round, first `xSettle` s not recorded, then trains automatically. In demo mode the `flex` demo state follows the cue; the `demoFlex` slider sets the simulated level.
   - Live output `FLEX.level`: chosen method → dead zone → EMA (`xTau`). Exposed as `window.EMG.flex()` → `{ready, level, method, trained}`.
7. **Sky Race** (`race.js`): 3D bird racing. Keyboard steers (arrows/WASD, R = back on course); boost = `EMG.flex().level` plus foot taps (`tapBoost`; Space = keyboard boost if enabled).
   - Three.js **0.160.0** ES module, dynamically imported from jsDelivr the first time the tab opens (needs internet, like eye control). Nothing else external besides MQTT.
   - 4 **real bird species shown in class** (see "Class birds and flight" below) in `BIRDS` (stats spd/acc/hnd/boost/stam, `tough`, `quick`; `look` drives the procedural model in `buildBird`). Keep them real birds; no characters from existing games.
   - 3 original courses in `COURSES` (Coastal Cliffs, Red Rock Canyon, Aurora Fjord): Catmull-Rom loop of `pts`, procedural terrain carved below the course (`carve`), sky/water shaders, trees, clouds.
   - Performance: `adaptScale` lowers the render pixel ratio when frames take >25 ms and raises it again (capped) when they take <19 ms. Trails and speed lines write straight into their buffers (no per-frame allocations). Detail that costs no triangles: terrain grain/strata in a patched fragment shader (`q.detail`), two rings of distant mountains (`buildHorizon`, follow the camera), shore colour + foam in the water shader from a 512² depth `DataTexture`, shaded cloud puffs, and 65% of trees placed within ~380 m of the course.
   - **Real-map cities** (`usc` USC Campus and `la` Downtown Los Angeles; `co.usc` flag + `co.data` = `'USC_DATA'`/`'LA_DATA'`): built by `buildUSC` from OpenStreetMap files `usc-data.js` and `la-data.js` (regenerate from Overpass with a converter that writes `{o,gr,b,r,a,st,tr,pl,l,bn,fo,art,bs,poi}`; buildings can have courtyard holes `hl` from OSM multipolygon relations, which is where Doheny Library, Mudd Hall and the Medicine Crow Center (ex Von KleinSmid) come from; local metres, x east, z south). `uscPrep(co)` indexes buildings into a 32 m spatial grid per dataset (cached in `UC`); `bAt(x,z)` returns the tallest building at a point. **Looks** come from `uscStyle` + `USC_STYLE` (per-building overrides researched from USC/LA Conservancy sources: Romanesque Revival brick with limestone trim, arched windows, clay-tile roofs, Bovard/Mudd Hall towers, globe-topped Medicine Crow tower with a 10-pillar arcade, Coliseum peristyle and torch) and shader wall kinds `aKind` 1 punched, 2 parking, 3 glass, 4 brick+arches, 5 ribbon, 6 stucco, 7 concrete slots, 8 tile roof. Rectangular footprints get gable/hip roofs (`rf`, collision height `h` = wall `hw` + 0.85×rise). Towers/crowns/colonnade/peristyle go through `xAdd` into one merged mesh. **Performance**: buildings and trees are split into 320–420 m tiles (frustum culling + shadows per tile), palm fronds are 8-triangle cones (they were 560-triangle spheres: ~2.6M → ~0.35M triangles per frame), city terrain uses a 72² grid, fountains/statues are instanced, people/cars far from the camera are not updated. Ground = canvas painted from roads/paths/lawns (+ crosswalks, lane dashes, grain); buildings = one merged mesh, with windows, cornices, parking slits and glass curtain walls (`aKind` 3, towers ≥46 m) drawn in the shader (`aUV`, `aKind`, `aH`), hip roofs on small houses, rooftop units, crowns and masts on towers. Street furniture (`buildUscProps`): lamps, benches, bus shelters, fountains, statues. Instanced trees/palms, walking people and cars on the real roads. Landmarks use `by:` (building name, `@Tommy`, `@st:`, `@pl:`).
     - **Texture over geometry**: trees/palms are crossed painted-leaf cards (`leafTexture`, `palmTexture`, `cardGeo`, 16 triangles); street furniture are merged multi-part kits (`furnitureKits`: benches with slats, lamps, bins, bike racks, planters, café tables with umbrellas, bus shelters, tiered fountains, statues). `makePool` keeps every item's matrix in a typed array and copies only items within a radius of the camera into one instanced draw call (one call per kind). Wall shader adds base AO, eave shading, grime, doors, window glow at night (`uNight`, globals `gW`/`gC`) and roof gravel; the ground shader adds grain, mown stripes and paving joints from world position; the Coliseum bowl has arches, seat rows and aisles (`stadiumMaterial`).
     - **Time of day + weather** (`ENV`, `applyEnv`, city maps only; selects `rTod`, `rWeather`, saved in `emgPosture.env`): keyframed sky/fog/hemisphere colours by hour (`TOD_KEYS`), sun/moon direction and colour, stars, night windows and lamps; `Live cycle` runs a day in 6 minutes. Weather: overcast greys everything, rain adds `LineSegments` drops and rain hiss, fog shortens the fog range.
     - **Missions** (`MISSIONS`, `startMission`, key M or the Missions panel): ring tours over landmarks and 10-ring street runs; gold/silver/bronze times, best times in `emgPosture.missions`; compass and minimap mark the next ring.
     - **In-game flex calibration**: button or key F runs the Flex intensity tab's guided routine through `window.EMG.flexCal` and draws the cue/target bar over the game (`drawCalOverlay`).
     - **Name labels** (`buildUscLabels`/`updateLabels`): 16 pooled sprites; every 0.25 s the nearest in-view sources (named buildings, places, cafés, artworks, streets) get a label painted on a fixed 512×64 canvas.
     - **People startle** (`updateUsc`): a pedestrian within ~12 m + 0.34×speed of the bird (bird under 46 m) runs away along its path for 3–5 s, arms up, with a hop.
     - Roofs count as ground (`groundAt` = max(terrain, roof)); flying into a wall slides you out (`uscPush`). There is no landing/walking (removed for performance). The camera is pulled out of buildings rather than lifted onto roofs.
   - Track = `M`=1200 samples with frames P/TG/S/U. Progress = lap + idx/M; laps count when crossing idx 0 after passing the halfway checkpoint. `TUBE` = soft course radius; far off course → respawn.
   - Obstacles placed from the course seed (same for everyone): rock, orbit (moving), balloon (bobbing), turbine (spinning blades), pillar, storm (slow zone). Moving ones are timed by `Date.now()`. Golden rings = updraft (+speed, +stamina).
   - Boost drains stamina; exhausted until it refills to 35%. Rocket start: flex level 45–75% at GO; >90% stalls.
   - Solo races add computer birds (`botInput`, light rubber-banding). Room races have no bots.
   - Network topics under `emgposture/v1/race/<room>/`: `s/<id>` = state at 15 Hz `{n,c,x,y,z,yw,pt,rl,v,b,g,l,f,m}`; `c` = `{type:'start',m,ids,k,laps}`, `{type:'course',k,by,n}`, `{type:'fin',m,id,n,time}`. Each client simulates only its own bird; remotes are extrapolated and smoothed.
   - **Controls** (`ctrl`, select `rControl`): `all` = keyboard + eyes + flex (keys win over gaze while pressed), `kb` = keyboard only (flex ignored, Space boosts/flaps), `eyes` = hands-free (gaze steers, flex = speed, keys ignored). Gaze steering (`gazeSteer`) reads `EyeControl.gaze()`: offset from the view centre outside a 14% dead zone → turn / climb, scaled by `rEyeSens`. While eye-steering on this tab, `eyes.js` hides its cursor and foot taps don't click buttons (`SkyRace.eyeSteering()`).
   - **Travel mode** (`mode='travel'`, select `rMode`): no laps, bots, gates or crashes. `stepTravel`: flex = flapping effort (glide at 0), diving gains speed, climbing costs it, ground = soft bounce, world edge turns you back, solid things push you aside. Race-only meshes live in `W.raceG`, travel-only ones in `W.travelG` (`applyModeVis`).
     - 5 landmarks per place in `LANDMARKS`, placed by rule (`WHERE`, then `LOOSE`, then any flat spot) away from the course; models in `LM_BUILD`. Flying within `L.rad` discovers one; found names persist in localStorage `emgPosture.travel` and show in the Travel journal panel.
     - Ambient: flocks (instanced wings), boats, rising warm air columns (`W.thermals`, lift you), chimney/campfire smoke, drifting clouds, boulders/shrubs, a hill-shaded minimap (`buildMapImg`), compass with landmark markers.
     - A room `start` message switches everyone to race mode.
   - Keys: C camera (chase/wide/side), H hide HUD, P photo (PNG download with a caption; optionally on foot tap in travel, `rTapPhoto`). Ambient WebAudio (wind follows speed, surf near the sea, bird calls) behind the `rSound` checkbox; starts on the first key/click in the view.
   - `window.SkyRace` exposes state and helpers for tests (`setMode`, `stepTravel`, `eyeSteering`, `takePhoto`, `LANDMARKS`).
8. **Eye control** (`eyes.js`): webcam gaze tracking with **MediaPipe Face Landmarker** (tasks-vision 0.10.14 from jsDelivr, model from Google storage; replaced WebGazer, whose pixel-patch ridge gave a restricted, unreliable cursor). Video is processed locally. Works from `file://`.
   - Features per frame (`featuresFrom`, 12): iris position relative to the eye corners (landmarks 468/473), upper lid, eye opening, `eyeLook*` blendshapes, head yaw/pitch/roll and translation from the 4x4 transform. Blinks come from `eyeBlink*` against the user's own open-eye level.
   - Model (`fitGaze`): one weighted ridge per axis, unpenalised intercept, equal weight per dot, scaled with a per-feature `FLOOR`; ridge strength and linear/curved chosen by leave-one-dot-out; 60% of the measured compression is applied as an output gain. **Don't pick a smoother ridge "within a few %" of the best**: that is what shrank the old tracker's range.
   - Targets are stored as **screen** coordinates, so moving or fullscreening the window keeps the calibration.
   - Calibration is hands-free: 13 dots, an 8 s head-movement step (`eyHead`, teaches head compensation), then 5 unseen check dots (reported accuracy and cursor travel), then a refit on everything. Runs where the cursor would barely follow (travel < 25% or leave-one-out > 20% of screen) are rejected and the previous model is kept. **Quick touch-up** (`eyTouch`, 5 dots) refits only offset + gain per axis (`model.touch`).
   - Smoothing: median of 3 → One-Euro (resting cutoff 3.6 / Smoothing, beta 0.004), with an immediate jump on a confirmed saccade. `eyLearn` only nudges the offset (`S.bias`) from confident clicks.
   - Storage: `emgPosture.eyeModel2` (`{model, groups, acc, bias}`), profiles `emgPosture.eyeProfiles` (max 6), log `emgPosture.eyeCalLog` (new entries have `eng:'mp'`).
   - Gaze is a *region* (`regionTarget`/`pickRegion`) with optional dwell click. An `emgtap` event (or K) clicks; works on every tab except Tap Brawl. A page cannot move the OS pointer.
   - Target practice: 10 targets; reports misses, click accuracy, time per target and gaze error.
   - Testing: `EyeControl._m` (pure functions), `EyeControl._state()`. To test end to end, give Chrome a face video with `--use-file-for-fake-video-capture`, then replace `_state().lm` with a stub whose `detectForVideo` returns one real result with irises/blendshapes/head matrix moved toward the current `.cal-dot`. This checks the pipeline and maths, **not** accuracy on a real person.
- CSS has a global `[hidden]{display:none!important}`, because `.row{display:flex}` would otherwise override `hidden`.
- Real-browser testing works with playwright-core and the installed Chrome (`--use-fake-device-for-media-stream` for the camera; `--use-angle=swiftshader --enable-unsafe-swiftshader` for WebGL in headless mode, ~6 fps).
- mqtt.js 5.10.1 is lazy-loaded from unpkg **only** when joining a share room or arena.
- Names from other people are rendered with `textContent` or canvas `fillText` (untrusted input). Numeric fields are clamped.
- Model JSON is `version: 2` (adds `fftRule`, `fftHeldOutAcc`). v1 models still load but need one retrain for the test tab.

## Conventions

- Keep `index.html` a single self-contained file. Everything except live sharing, eye control and Sky Race must work offline from `file://`. External libraries are lazy-loaded only by the tab that needs them (MQTT, MediaPipe, Three.js).
- If the feature vector changes, bump the model `version` and keep `featureNames()` in the same order as `extract()`.
- Test JS changes headlessly: extract the `<script>` block and run `node --check`. For logic, stub `document`/`localStorage` and feed demo samples through `processSample()`.
- Safety: never suggest powering the electrodes from anything mains-connected.

## Added later (summary)
- **Files**: `brawl3d.js` (Tap Brawl 3D view, Three.js, lazy; game.js feeds it bodies/projectiles/particles and draws name tags + HUD on the 2D canvas above it; checkbox `gView3d`), `hands.js` (optional hand gestures for Sky Race travel: MediaPipe Hand Landmarker lazy-loaded from jsDelivr, model from Google storage; open hand = flap, fist = glide, hand position = steer relative to a neutral spot, pinch = bird call; `rHand` select), `sounds-data.js` (real bird calls cut from xeno-canto recordings, credits in `sounds/CREDITS.txt`; CC BY-NC-SA mostly, so keep the project non-commercial).
- **Bird sounds**: `playCall` plays a random excerpt of the recorded clip (`playRealCall`, decoded on first use) and falls back to the synthesised `CALLS`. Switching birds runs `stopBirdSounds()` (silences the old bird's call and wing hum) and the new bird calls once. Keys: B = call.
- **Fullscreen**: Sky Race (`G`, button), Tap Brawl (`#gFull`), eye target practice (`#eyArenaFull`) via `data-fs`. Only the fullscreen element is drawn, so `eyes.js` (`adoptFs`) moves the gaze region, calibration layer and webcam preview into it. In Sky Race fullscreen a corner Menu button (look at it ~1 s, or tap while looking at it, or press `O`) opens a big-button menu; steering stops and dwell selection is forced on while it is open.
- **Fonts**: DM Sans + Fraunces from Google Fonts when online (system fallbacks offline); HUD canvas text uses DM Sans.
- **USC scale**: on real-map cities the bird is 0.55× and the camera 0.62× as far, speeds ×1.0 (was 0.72) (`CITY_BIRD`).
- **Interactive calls** (`interactCall`, key B tap/hold, click on the view, hard flex, hand pinch): short excerpt on tap, long on hold (`playRealCall` opt `long`), Shift/Ctrl change pitch, volume follows your flex. Other birds answer from a random side (`scheduleReplies`, gold arcs on the HUD), people within ~45 m look up and wave (`w.greet`), pigeons scatter (`scatterPigeons`). Pigeons (`buildUscPigeons`), cyclists (`buildUscBikes`), cardinal/gold flags (`buildUscFlags`), jacaranda trees, cardinal/gold awnings, water shimmer and stadium yard lines were added to the USC map. `rBirdSize` (Tiny/Small/Medium/Large) sets the bird size on city maps.

- **Reaction sounds** (`emote(kind,power)` in race.js): `roar` when flex crosses 0.7 upward (3.5 s cooldown; pitch-bent, distorted long clip, lower for big birds), `ouch` on crashes, bumps and ground hits (short clip with a falling pitch bend plus a feather puff). Both use the current bird recording and are silenced by `stopBirdSounds`.
- **USC round 3**: only the current bird ever makes sound (ambient and reply calls use `me.c`). Roof/street Trojan flags: `buildUscFlags` = up to 420 instanced poles + one instanced cloth with a painted SC texture and a vertex-shader wave. `addLayers` adds base course, belt courses, cornice, parapet and rooftop step-back to rectangular buildings (merged extras). Labels are painted signage (`paintLabel`: cardinal plaque with floors/height, green street sign, park sign, small tags, tail pointing at the target). Ground: soft lawn mottling on the canvas, smooth value-noise detail (`vn`/`fbm`) in the shader instead of hard texel noise, AA paver joints; leaf cards are 512 px. **Travel together**: room state carries the course `k`; a newcomer lands on the room map; name tags with distance, edge arrows to off-screen friends, emotes (keys 1-5) and call bubbles over friends (`${base}/e` topic), T flies to the nearest friend, "Copy invite link" (`#sr=ROOM&course=..&mode=travel` auto-joins).
- **USC landmarks**: `LM_BUILD.usc` has a detailed Tommy Trojan (stepped pedestal with bronze relief panels and plaques, crested helmet, pleated skirt, belt, greaves, sword point-down, Shield of Courage, cardinal/gold paving ring) and the Shumway Fountain (landmark `by:"@fo:Hahn Plaza"` = nearest OSM fountain). The beam starts above them. Street `K.statue` and `K.fountain` kits are bigger and more detailed.
- **Real scale on cities**: `cityBirdScale(r)` draws each bird at its real wingspan x 2.2 at "Small" (`REAL_SPAN`: peregrine 1 m, eagle 2 m, hummingbird 14 cm, swallow 34 cm...) so buildings, houses, statues and trees tower over it; the Bird size menu multiplies that (Tiny 0.64x, Medium 1.45x, Large 2.2x). Camera sits closer (`sk`), collision radius uses 0.7x `citySize()`.
- **Final USC pass**: buildings are drawn 1.3x taller than the survey heights on the USC map only (`CITY_H`, labels still show the real height/floors via `U.hs`); kerbs painted along every road; ground shader noise is branch-free and 2-octave; the shadow map renders every other frame (`sm.autoUpdate=false`, `needsUpdate` on even frames) which removed about 78 of 179 draw calls on alternate frames.
- **Persistence (all training)**: every save goes through `saveLS` (red banner if the browser refuses); posture/tap/flex datasets and models, plus the processing settings (`SET_IDS`, key `emgPosture.settings`) are restored on load; an unfinished recording is autosaved every 4 s and on tab hide/close (`flushAll`); `navigator.storage.persist()` is requested; "Back up all training" / "Restore backup" download and reload every `emgPosture.*` key (use it to move training between file:// and a hosted site, which have separate storage).
- **Flex live test** (Flex intensity tab, step 3): shuffled levels, scores RMS curve vs ML (average error in points, RMSE, within +-10, correlation, bias, time to reach a new level, per-level mean +- sd, plain-language verdict, CSV export, last result saved in `emgPosture.flexTestLast`). The Foot tap tab already has its own FFT-vs-ML live test (`KT = makeTester`).


- **Sky Race: nature maps** (`buildNature`/`updateNature` in `race.js`, coast / canyon / fjord): painted-card trees, grass, flowers (`pineTexture`, `grassTexture`, `agaveTexture`, reusing `leafTexture`/`bushTexture`/`cardGeo`), cacti, hoodoos, villages of merged-kit houses (solid via `W.solids`, fjord windows glow via `W.glowMat`), jetties and moored boats, wandering boats/ferries, leaping dolphins and whales, land animals that flee a swooping bird (instanced, only those within 380 m simulated), waterfalls (shader), GPU snow (fjord) and dust (canyon), dust devils, place and peak labels (`wideLabel`). Everything is in `W.nat`; `natPool` is `makePool` for these maps (radius-culled instancing). The old icosahedron trees and desert shrubs are no longer built. The fjord height function now carves fjord arms below sea level (before, it had almost no water).
- **Time of day and weather work on every map** (`applyEnv`): `ENV.mode` `native` keeps each map's own sky (default); the saved key is `emgPosture.env2`. Water, horizon tint and window glow follow it.
- **Travelling together** (`// travelling together, part 2`): room messages on `<base>/c`: `env` (sky; existing members send it to a newcomer, `fresh` is false while `joinSync`), `found` (shared discoveries). State carries `md` (mode); a newcomer adopts the room's mode and map. `T` flies to a friend (switches map first if needed, `warpTo`), `Y` follows in formation (`followInput`, breaks when you steer with the keys), "Friends in this room" panel (`rFriends`).
- **Hearts** (travel mode, `rHearts` checkbox, saved `emgPosture.hearts`): 3 of 5 hearts, `hurtMe()` on bumping a building, solid or obstacle, or diving into the ground (`dive<-0.3`); 1.5 s of invulnerability (bird blinks); floating hearts (`buildHearts`, 14 per map, 18 on cities) give one back and reappear after 45 s; at 0 you restart with 3. `window.SkyRace.life` exposes get/set/hurt for tests.


- **Speed pass** (backups in `.bak/pre-speed/`): `usc-data.js`, `la-data.js`, `sounds-data.js` are no longer script tags; `loadThree` in `race.js` loads them (`DATA_FILES`) when Sky Race first opens (this replaces "Loaded before race.js" above). Bird pictures render one per tick. Google Fonts load without blocking. Flex output updates every N/4 samples (`flexLive`), and its smoothing time shrinks to as little as 1/4 on large changes. Posture smoothing is unchanged on purpose: a fast-switch rule either doubled false flips on stray bursts or gained only 20-40 ms.

- **Flex output calibration** (`fitOutputCal`/`applyCal`, `model.cal` per method): ridge and noisy level medians compress readings (relaxed read well above 0, a full flex about 60). Each method's raw output is mapped through its own per-level quantiles on the calibration data (0% anchor = 85th percentile of relaxed, top = 35th percentile of hardest; non-rising levels merged). Old saved models get `cal` on load from the saved recordings. Training resets `xLo`/`xHi` to 0/100; the temporary fixed 23-58 stretch is removed (`emgPosture.flexRange3`). `flexSignalCheck` warns when the RMS itself doesn't grow with effort. Drift between sessions (moved electrodes, fatigue) still needs "Fit my relaxed & max" or recalibration.
- **Walking panel** (`WALK`, `walkBlock`, `walkState`): while the smoothed posture is `walking`, calf bursts in the 64-sample envelope are counted as strides (valid 0.7-2.2 s apart); steps = 2 x strides, cadence from the median of recent intervals. Demo walking (1.1 s stride) reads about 107 steps/min. Not validated on real gait.
- **Header**: `.brand` (logo, name, one status line holding `connPill`/`fsPill`/`dataPill`) and `.device` (Connect or Disconnect, whichever applies, plus the Firmware menu). The grouped tab menu is unchanged.

- **Eye tracker runs in a Web Worker** (`workerMain`/`startWorker` in `eyes.js`, built as a Blob from the same `featuresFrom`). On the page's thread each detection took about 16 ms and Sky Race fell from 120 to about 52 fps; in the worker it stays at 120 (measured: AMD 780M, USC travel mode, medium and high). One frame in flight, new camera frames only (`requestVideoFrameCallback`), at most about 30 a second. `gaze()` returns a position that glides between camera frames at the display rate (`S.disp`, 40 ms). The brightness check is also in the worker. **Don't move detection or camera readback back onto the page's thread.** Falls back to the page if a worker can't start or fails; tests that stub `_state().lm` must set `_state().forceMain=true` before `start()`.
- **Navigation is deliberately subtle** (user's preference): `drawGaze` is a small soft dot plus a short stroke only while steering (no long arrow, big circle or dead-zone ring), the compass has no box, the corner maps are `MAP_SIZE` 122 at `MAP_ALPHA` 0.58, and the fullscreen Menu button is faint until looked at.

## Class birds and flight (2026-11-30; replaces older notes about the nine birds, their calls and the flight camera)

- **Birds:** the 21 species of the EE 250 slides (`lec` = lecture): every one named in text or picture labels, plus the
  California Condor from Lecture 11's photos. Slides: `Desktop/Lecture Slides`. Unnamed photos (a snowy owl, a parakeet,
  a raptor, a meadowlark-like bird in L1-L2) were left out. Model extras in `look`: `mask`, `maskEdge`, `eyeLine`,
  `breast`, `streak`, `spot`, `rump`, `crest`, `forehead`, `ruff`, `under`, `wax`, `legFeet`, `tailUp`, `tailEdge`.
- **Sounds:** `sounds-data.js`. Clip kinds: `song`/`call` where the recordist labelled it; `long`/`short` for unlabelled
  iNaturalist clips (don't call those songs); the condor is **synthetic** (`synthetic: true`) and labelled an imitation.
  Tap B = call/short, hold B = song/longer. Only the flown bird's audio is decoded up front. Credits: `sounds/CREDITS.txt`
  (mostly non-commercial licences). Nobody has listened through all clips yet; replace any that sound wrong.
- **Song box (right side, under the map):** our own radix-2 `fft` on the clip being played (1024 samples, Hann window).
  Top: spectrum now with peak frequency; bottom: sonogram. `analyser().upTo()` computes a few columns per HUD update;
  don't analyse a whole clip at once during flight (about 30 ms hitch).
- **Eye flying:** `eyes.js` `steerGaze()` is a quicker signal than the cursor (`steerFilter`; no 3-frame median).
  `race.js` eases it with a critically damped spring (`spring`, `EYE`). Gaze sets the **climb angle** (`inp.aim`),
  middle = level; face lost = level out. Turning starts at once and the bank adds to it.
- **Camera:** smoothed **relative to the bird** (`R.off`, `R.rel`). Don't lerp its world position: it trails further
  behind at speed and feels like lag. Views: chase, wide, side, **bird's-eye** (`birdEyes`, `setOwnBody`; key C, menu
  `rView`). Wider view with speed, wings tuck in dives.
- **Speed:** travel `(24+58*flex)*spd*flightSpeed()` (`rSpeed`: relaxed/fast/very fast); race `48*spd+40*boost*flex`.
- **Instructions PDF:** header button `btnGuide` downloads `EMG-setup-guide.pdf` via `guide-data.js` (the same PDF as
  base64, so it works from `file://`). **If the PDF changes, regenerate both.** The PDF covers two *separate* front
  ends: MyoWare 2.0 (VIN→3V3, GND, **RAW**→GPIO4) or the INA333 + MCP6004 circuit. Never chain them. The MyoWare path
  has not been tried on real hardware.
- Tested with scripted stand-ins for the eyes, not a real face: try it with the webcam before tuning further.
- **Smoothness. Most "lag" the owner felt was visual, with a good frame rate:**
  - **Never move the camera with the wingbeat** (it trembled the whole picture 8-17 times a second). No bob in any view.
  - **Wingbeats are capped for the screen** (`shownBeat`, under 7 a second, so at least 8 frames per beat at 60 Hz).
    Don't restore true warbler rates.
  - Near city walls the camera's pull-in is eased (`R.pull`), not applied in steps.
  - A new map is drawn once with culling off (warm-up) so it doesn't freeze when things first come into view.
  - HUD redraws about 60 times a second (`HUD_MS`); shadows every frame when frames are quick, else every other one.
  - The owner's screen is 120 Hz. Measure shake as well as frame times; uncapped results vary a lot between runs, so
    alternate and repeat before drawing conclusions.

## Wi-Fi signal path (added 2026-11-30)

- `esp32_emg_wifi/esp32_emg_wifi.ino`: Wi-Fi + MQTT (built-in `mqtt_client.h`, no extra libraries) and the same USB
  text output. `esp32_emg_stream/` stays as the proven USB-only sketch, and `firmware/` (the browser installer) is
  still built from it. **Not yet run on a real board** (compiles on esp32 core 4.0.0, 87% of flash).
- Wi-Fi name, password and device code are sent over USB (`EMGCFG	ssid	pass	code`) and kept on the board.
  **Never put Wi-Fi credentials in the repo.** Board replies start with `#EMG `.
- Topic `emgposture/v1/device/<code>/emg` (+ `/status`). Binary, little-endian: `0xE5, 1, fs u16, seq u32,
  200 x u16`. Board: `mqtts://broker.emqx.io:8883`; page: `wss://broker.emqx.io:8084/mqtt` (`WF_BROKER`; tests set
  `window.EMG_WIFI_BROKER`). If the layout changes, change `wifiPacket()` too.
- Anywhere that needs a live signal must check `port||wifiLink||demoTimer`.

## Built-in models (so visitors can test without training)

- `default-models.js` sets `window.EMG_DEFAULT_MODELS` (`null` = none yet). Make it from the owner's **Back up all
  training** file: `python tools/make_default_models.py <backup.json>`. Trained models only; never commit raw
  recordings, and **never ship a model trained on the demo signal** as if it were real.
- `loadBuiltIn()` uses each one only if the browser has no model of its own; `builtin` models are never saved to
  localStorage.

- **Current built-in file = demo models** (owner asked for no setup; no real recordings or models were found on the
  owner's computer). They are marked `demo:true`, the page says they did not learn from real muscle, and a warning
  shows when a real sensor connects. With them, `startAutoDemo()` runs the demo signal and `AUTO_DEMO_STATE` picks the
  signal per tab (quiet on games and eyes). Replace with real models when the owner exports a backup (no `--demo`).

- Sky Race sits in the **Foot tap** menu group (owner's request). Each `emgtap` adds to `tapDrive` (`tapBoost`), which drains in about 3 s and feeds `myFlex`; off in keyboard-only mode, with `rTapBoost` unchecked, or when taps take photos. Flex still works too.

## Shared model (`shared.js`, added 2026-12-07, owner's request)

- Recordings and guided tests from a **real sensor** (posture and tap; not flex, never the demo signal) upload
  automatically after the visitor says yes once. Unchecking "Share my readings" deletes their upload.
- One retained message per browser and kind: `emgposture-shared/v1/<id>/{posture,tap}` on **broker.hivemq.com**
  (broker.emqx.io did not keep retained messages). Window features only: no name, no raw signal.
- Visitors without their own model get one trained from the pool (needs 50 windows per required state).
- Limits: public, anyone can read, write or erase it, and the broker may drop it. For durable, protected storage move
  to a real database. Tests must set `window.EMG_SHARE_ROOT` so they never touch the live topic.
