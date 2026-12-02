# Dashcam: your own drive recorder for the BMW MGU (iDrive 7)

An app for the MGU Store that records the car's own surround cameras (it needs Parking Assistant Plus, as BMW's
Drive Recorder does). It uses the same head-unit services as BMW's recorder, without that app's limits:

| | BMW's Drive Recorder | Dashcam |
|---|---|---|
| Recording | a clip when you ask (or after a crash) | **the whole drive, in loop segments**, or a clip per event |
| Before a trigger | 0 to 20 s | 0 to 120 s (as far as the buffer reaches) |
| After a trigger | 0 to 20 s | 0 s to **10 min**; a trigger during a clip adds the next one seamlessly |
| Clips kept | 10 | as many as fit the storage limit (4 to 64 GB); the oldest go first, **kept clips never** |
| Camera views | all four, front + rear, front, rear | those, plus left, right, left + right and the 3D view |
| Buffer, bitrate | 20 s, 17.5 Mbit/s | 20 to 120 s, 8 to 35 Mbit/s |
| Triggers | the camera button, a crash | the camera button, the screen, a crash, a g-force threshold |
| With each clip | BMW's metadata | speed, rpm, gear, g, steering and GPS: a **CSV**, a **GPX track**, and **subtitles** (.srt) that any video player shows over the clip |
| Export | to USB by hand | to USB by hand, or by itself (kept clips or all) |

## Before you start

- **Switch BMW's Drive Recorder off** (its settings: *Allow recordings* off). Both apps use the one video buffer in
  the head unit, and BMW's sets it back to 20 s every time it starts.
- Then switch **Recording** on here (the Recorder page, or Settings). It records whenever the car is ready to drive
  and for 30 s after (Settings: *Keep recording after the drive ends*).
- Check your local rules on dashcams before recording. No sound is recorded.

## The pages

**Recorder**: what it is doing now (REC, the clip's time, *Ready*, or why it is waiting), the buffer the head unit
took, where clips go, the space used. **Recording: on / off**, and **Keep this moment** (loop) or **Save now**
(events). Beside it the settings you change most: the mode, the camera view, the segment length or the time before
and after a trigger.

**Clips**: every clip, newest first, with its kind (loop, saved, button, crash, g-force), length, size and flags
(KEPT, ON USB, the triggers in it). Tap one, then **Keep** (it is never loop-deleted) or **Unkeep**, **Export** to
the USB stick, or **Delete** (press twice). **Export kept** copies every kept clip not yet on the stick.

**Diagnostics**: everything the app knows: the camera unit's state and stream, the buffer asked for and the one in
use, clips saved and failed, gaps, where it tried to save and why each place was or wasn't taken, the USB sticks,
the car's state and GPS. **Write report** saves all of it to the app's data folder (`diagnostics.json`).

## How it works

While the car is ready to drive, the head unit keeps the last few seconds of the cameras in its **video buffer**
(icam2proxy). A clip is that buffer's past plus some seconds of future, which the head unit writes itself into a
folder the app names. In **loop** mode the app starts the next segment the moment one is saved, reaching back over
the second or two the head unit took to write it, so nothing is lost between segments (the Diagnostics page counts
any gap). A trigger then marks the segments that cover its time before and after as **kept**.

### Where clips go

Never into BMW's recorder folders: every time BMW's app starts it deletes anything there it doesn't know, and all
but its newest 10 recordings. The app makes its own folder on the head unit's hard disk (89 GB, shared with other
data) at the first of these it may write in:

```
/var/opt/hdshare/oap/hu/dashcam
/var/opt/hdshare/oap/dashcam
/var/opt/hdshare/dashcam
/var/opt/hdshare/ent/dashcam
```

If the head unit then saves no clip there, that place is marked and the next one is used; failing all of them, the
USB stick (`DashCam/` on it, kept writable while recording). *Save clips on* in Settings chooses: the head unit, the
USB stick, or the head unit first.

Exported clips land in `DashCam/<clip>/` on the stick: the head unit's `.ts` video, its thumbnails and metadata,
the `.csv` and `.gpx`, and the `.srt` under each video's name.

## Settings

| Setting | Default | |
|---|---|---|
| Recording | off | on: records while the car is ready to drive |
| Mode | Loop | Loop (the whole drive) or Events only |
| Loop segment length | 3 min | 1, 2, 3, 5, 10 min |
| Before a trigger | 20 s | 0 to 120 s, as far back as the buffer holds |
| After a trigger | 30 s | 0 s to 10 min |
| Camera view | All four | eight views; the four BMW's recorder doesn't offer are untested |
| Video buffer | 30 s | 20 (BMW's) to 120 s; the Diagnostics page shows what the head unit took |
| Video bitrate | 17.5 Mbit/s | 8 to 35 Mbit/s (about 3.6 to 16 GB an hour) |
| Storage limit | 16 GB | 4 to 64 GB; 2 GB of the disk are always left free |
| Save clips on | head unit, else USB | or one of them only |
| Keep clips with a trigger | on | they are never loop-deleted |
| Triggers | button, crash on; g-force off | g-force: 0.5 to 1.3 g |
| Record when | ready to drive | or with the ignition on too (untested) |
| Keep recording after the drive ends | 30 s | 0 to 2 min |
| Telemetry | on | the CSV, GPX and subtitles beside each clip |
| Speed in | mph | or km/h |
| Copy to a USB stick by itself | off | kept clips, or every clip |

## Status

Version 0.1.0 is built from how BMW's own recorder uses these services, and tested off the car (the engine against
a simulated head unit in `tools/dashcam/`). Not yet seen on the car: where the head unit may write clips, the
longest buffer and highest bitrate it accepts, the four extra views, recording with the ignition only, and holding
a USB stick writable for a whole drive. The Diagnostics page shows each of these on the first drive.

## Files

`main.js` wiring and the background recording · `recorder.js` the engine (buffer, clips, loop, triggers) ·
`camlink.js` the head unit's camera and buffer services · `storage.js` where clips go, the library, the storage
limit · `telemetry.js` samples and the CSV, GPX and subtitle files · `usb.js` sticks, write access, export ·
`view.js` the pages. Tests and the preview: `tools/dashcam/`.
