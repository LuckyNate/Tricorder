# Tricorder AR modes — rebuild spec

This spec replaces the "Runtime structure" part of `docs/3D_SPATIAL_SPEC.md` and
adds the missing rules for radar range solving. The spatial maths, the target
model and the no-invented-values rule stay as they are written there.

## 1. What this rebuild must fix

Two faults, both reported on the phone at commit `5769177`:

- **Mirror.** North is correct, but a router that is in front of the phone shows
  behind it. The flat solve rejects a mirrored answer about the line through the
  samples. The new three-dimension solve does not, so it can return the mirrored
  answer, which is the same place reflected through that line.
- **AR not working.** No AR tracking, or no targets, are not shown to the user.
  The pose arrives from Android as a list of positional arguments; one missing
  or extra value silently shifts every value after it, and the view then shows a
  wrong camera basis with no message.

The rebuild must also remove the shared-state tangle: two files hold 985 and
724 lines, each one owning several jobs at once.

## 2. Invariants (unchanged)

- Local axes: `x` = east, `y` = up, `z` = north, in metres, phone at the origin.
- One geographic conversion, one camera basis, one projection: `core/pose.js`.
- One range solver: `core/solve.js`. No view solves a position.
- One target registry: `core/store.js`. No view keeps its own copy of targets.
- Missing data stays missing. No zero, no guess, no default that reads as a
  measurement.
- Missing samples never overwrite the last good state.
- A mirrored or ambiguous answer is not shown as a position.

## 3. Data contracts

Every module passes these plain objects. No module adds fields it does not own.

```
Pose      { heading, matrix[9], declination, displayRotation,
            eyeHeight, floorKnown, arPosition{east,north,up}|null, view }

Sample    { x, y, z|null, d, s, t }        // east, north, up, range, spread, time

Estimate  { x, y, z|null, zSigma|null, sigma, updatedAt, samples }

Target    { key, kind, name, samples[], estimate|null, lastSeen, live }
```

`solve.js` returns `{ x, y, z|null, zKnown, zSigma, sigma, cost }` or `null`.

## 4. Range solving rules (`core/solve.js`)

1. **Flat solve** when the samples carry no height: the existing two-dimension
   grid search, the mirror test, and the spread test.
2. **Full solve** when the samples carry a height: a grid search over east,
   north and up.
3. **Mirror test in both solves.** The correct answer must score clearly better
   than its reflection in the vertical plane that holds the sample track. If the
   two scores are close, return `null` (position unknown), never one of them.
4. **Height is optional.** A height is returned only when the samples really
   changed height, the readings pin it to two metres or better, and its mirror
   about the sample plane is clearly worse. Otherwise `z` is `null` and the
   view draws that target level with the camera, with its distance and spread.
5. **Fusion is monotonic.** A worse candidate never replaces a better estimate.
   The estimate is cleared after a fixed silence period only.

## 5. AR pose rules

- Android sends **one JSON string**: `{"matrix":[…9…],"focal":…,"image":[w,h],
  "eyeHeight":…,"floor":true|false,"tracking":true|false,"position":[e,n,u]}`.
  No positional arguments across the WebView bridge. A field that is missing is
  treated as missing, and the view says so.
- ARCore owns the camera direction, the lens and the floor while it tracks. The
  sensor matrix and the compass stand aside (`pose.js` already does this).
- The turn of the AR world against true north is **live, ten times a second**,
  like every other reading. It is never taken once and kept. The turn is the
  bearing of a phone axis in the AR world, minus the true bearing of the same
  axis. Any axis gives the turn, so a flat, upright or tipped phone all work;
  the axis closest to horizontal is used.
- The GPS course sets the turn while it is fresh (under 3 s) and the phone moves
  (speed 0.5 m/s or more), because it has no magnetic error. The compass matrix
  sets it at every other time. The world eases to a new turn at most 2° per
  reading, so it never jumps.
- No direction reading is a reason to send no pose. The picture starts at once
  and the world turns to north when the first reading lands.
- Every reading keeps its place in the AR world, which never moves. The turn to
  north is live, so it is put on a reading only when the reading is used, and
  never when it is taken. A change of north can therefore not move a reading
  that was already taken, and readings taken a minute apart still fit together.
- The height of the camera, the range of a target and its spread do not depend
  on north. Only the direction is turned, once, at the moment it is shown.
- The AR view must always state one of: `Starting AR tracking`, `No ARCore on
  this phone`, `Tracking lost`, or nothing.
- The AR view needs no floor and no horizon line. A device is placed by its
  bearing and its distance from the phone, over the live camera picture.
- The direction stored with a reading is the way the phone is **pointed**: the
  camera axis (`-Z`) while it is within a fifth of level, and the top of the
  screen (`+Y`) when the phone lies flat and the camera points at the floor. A
  vertical axis has no compass direction and reads as north, so it must never
  decide where a device is drawn. The bearing and the camera direction come
  from the same model, which is why a wrong north cannot move a marker.
- `position` is metres east, north and up from the AR start, to about 1 cm. It
  is the only source of sample movement while AR runs.

## 6. Module tree

```
app/src/main/assets/
  index.html                     one script list, load order below
  core/
    math.js                      finite, clamp, wrapDegrees, toRadians, round
    geo.js                       geoToEnu, enuToGeo, eastNorthToBearing,
                                 bearingToEastNorth          (pure)
    pose.js                      pose state, sensor matrix, declination,
                                 camera basis, focal, project  (was world-model)
    solve.js                     flat solve, full solve, mirror test, fusion
    store.js                     targets, sample intake, mode filter, listeners
    format.js                    every displayed number and unit string
    dom.js                       element helpers, render loop, view switching
    bridge.js                    native callbacks into pose + store
  sensors/
    wifi.js                      Wi-Fi scan intake
    bluetooth.js                 Bluetooth intake
    sound.js                     stereo microphone level and bearing
    telemetry.js                 live sensor readout
  views/
    detector.js                  Detector view
    radar.js                     Radar view (top-down)
    map.js                       OSM map view
    ar3d.js                      AR view: camera picture, target markers
  styles.css  radar.css  detector.css  ar3d.css
  app.js                         boot only: wire the modules, no maths, no drawing
```

Load order in `index.html`:

```
core/math.js, core/geo.js, core/pose.js, core/solve.js, core/store.js,
core/format.js, core/dom.js, core/bridge.js,
sensors/*.js, views/*.js, app.js
```

## 7. Dependency rules

- `core/math.js` and `core/geo.js` import nothing.
- `core/pose.js` uses `math`, `geo`. `core/solve.js` uses `math` only.
- `core/store.js` uses `math`, `solve`, `geo`.
- `core/bridge.js` uses `pose`, `store`.
- A sensor uses `store`. A view uses `store`, `pose`, `format`, `dom`.
- **A view never reads another view.** A view never solves. A view never keeps
  targets, samples or pose of its own.
- Any number a view shows comes from `format.js`, so units and rounding are the
  same everywhere.
- One public object per module: `window.TricorderCore.*`, `window.TricorderViews.*`.
  The old flat `window.Tricorder.onX` callbacks stay, because Android calls them.

## 8. Checks before any phone test

- `node --check` on every file.
- `node` tests for `geo.js`: round trip geo → ENU → geo, four bearings, the
  east/north pair for 0°, 90°, 180°, 270°.
- `node` tests for `solve.js`: a target in front is solved in front; its mirror
  is rejected; a flat track gives no height; a good three-dimension track gives
  the right height; a short track gives `null`.
- Browser harness: each view opens, shows the same targets, and prints no page
  error. AR pose JSON with a missing field leaves the view working and says
  what is missing.
- The 2D map view draws exactly as it does now (the map is not part of this
  rebuild).
