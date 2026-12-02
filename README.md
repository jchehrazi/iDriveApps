# iDriveApps: apps for the BMW MGU (iDrive 7)

A collection of apps for the MGU Store, one folder each under `apps/`. The repository is a Store **repo tree**
(`mgu-repo.json`), the same layout `idrive7-apps` uses: the head unit builds each app from source with the kit's
`build.py`, using the `mgu-python` the Store installs. Add the repository once and every app in it shows up.

## Apps

| App | Folder | What it does |
|---|---|---|
| **Dashcam** | [`apps/dashcam`](apps/dashcam/README.md) | Your own drive recorder on the surround cameras: the whole drive in loop segments, or event clips up to 2 min before and 10 min after, all eight views, kept clips, telemetry and subtitles beside each clip, USB export. |
| **Exterior lights** | [`apps/exterior_lights`](apps/exterior_lights/README.md) | ambient_config's Sequencer for the outside lights only, every light in a beat triggered at the same time. Offroad and private property only. |

## Adding it to the Store

1. **Add source** → `jchehrazi/iDriveApps` → channel **branch** (`main`). Each new commit then shows up as an
   update. The repository is public, so the Store needs no token for it.
2. Install the apps you want from the list.

Car parked and on stable power for any install, as always.

## Repository layout

```
mgu-repo.json            the Store's manifest: every apps/<id> with an app.json, built with kit/tools/build.py
apps/<id>/               one app: app.json, main.js, icon.png, its other modules, NOTICE, README.md
kit/                     MGU App Kit runtime and build tools, shared by every app, vendored unchanged from
                         cauliflowermossgrape/idrive7-apps @ 454e47f (MIT, kit/LICENSE)
tools/<id>/              an app's tests and helper scripts (kept out of apps/<id>: see below)
```

No BMW code is in this repository. The head unit generates the `oap-sdk` from one of its own apps when it builds
(`"sdk": "oap-sdk"`). `.gitignore` keeps a local copy out of commits.

## Adding an app

1. Make `apps/<id>/` with at least `app.json` (its `id` the same as the folder name, and a `version`), `main.js`
   and a 140x140 `icon.png`. Licences of any derived code go in `NOTICE`.
2. Put its tests and scripts in `tools/<id>/`, **not** in `apps/<id>/`. The build packages every `.js` file in the
   app folder, and packs every **subfolder** into the app as a data file, so a `tests/` folder there would ship to
   the car. A `README.md` there is fine: it isn't packaged.
3. Add a row to the table above.

## Building locally

Put the SDK in `oap-sdk/` (from the dev pack; never commit it) and run:

```bash
python kit/tools/build.py                   # every app -> dist/<id>@<version>.tgz
python kit/tools/build.py exterior_lights   # just one
```

## Tests

```bash
node tools/exterior_lights/test_sequencer.js
node tools/dashcam/test_dashcam.js        # the recorder engine, storage, telemetry (virtual time, no car)
node tools/dashcam/preview.js             # the dashcam's pages as PNGs, from made-up states
```
