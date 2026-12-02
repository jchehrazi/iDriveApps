# Dashcam: research notes and design

Goal (owner, 2026-12-01): own drive-recorder app on the MGU, with longer recordings and far more settings than BMW's
Drive Recorder. Research was done offline from the dev pack on 2026-12-01. **0.1.0 was built on 2026-12-02**
(`apps/dashcam`) and tested off the car only (`node tools/dashcam/test_dashcam.js`, 83 checks; BMW's own
interface generator accepts the manifest; the package builds). The open questions below are still open: the first
drive answers them on the Diagnostics page (and **Write report** saves it to the app's data folder).

## How BMW's Drive Recorder works (from the head unit, firmware J18_21w42)

- It is an ordinary OAP app (`oap_drive_recorder` 7.87.0, uid 12219), not native code. It uses no special
  services: an app of ours can declare the same interfaces in app.json `signals`.
- Camera side: `de.bmw.infotainment.video.cameraproxy.ICAM2Proxy`, instance `1` (declare it as `"*"`, because its
  inherited CameraProxy methods must be included). Calls: `clientAttach {type: CLIENT_INDIRECT}` returns `cookie`,
  then `changeState {cookie, desiredState: {application, mode: MODE_MOSAIK, perspective}}`, then `clientDetach`.
  application: `DR_STANDBY` (50) on arming, `DR_ACTIVE` (51) before storing. Field `targetBitrate` has a setter.
- Buffer side: `de.bmw.infotainment.video.videobuffer.VideoBuffer`, instance `VideoBuffer` (`"*"`), served by
  `icam2proxy` (uid 4006). Calls: `setConfiguration {newConfig: {maxDuration ms, maxBitrate kbps}}`,
  `startRecording`, `storeVideo {baseFilename, secondsIntoPast UInt16, secondsIntoFuture UInt16}`, `reset`.
  Fields: `currentStatus` IDLE / ERROR / RECORDING / STORING, and `currentConfiguration`.
- BMW's values: buffer 20000 ms at 17500 kbps; before 0/5/10/15/20 s, after 0/5/10/15/20 s (40 s max); at most
  10 recordings. Cameras: ALL 7, FRONT_REAR 5, FRONT 1, REAR 2. The same enum elsewhere also has LEFT 3, RIGHT 4,
  LEFT_RIGHT 6 and BOWL 8 (untested as perspectives).
- A store is done when the status goes STORING -> RECORDING. icam2proxy makes the folder `baseFilename` with `.ts`
  files (a `.ts` name gets `(<N>s)` once finished), `.jpg` thumbnails, `Thumbnail.jpg` and a metadata `.json`.
- Triggers: hardkey = `de.bmw.dass.XView3D` broadcast `PerspectiveChangeTriggered` with DR_ACTIVE / MODE_MOSAIK /
  perspective 255. Crash = `de.bmw.infotainment.vehicle.Vehicle.statusVehicleDamage.vehicleDamageStage`
  BESCHAEDIGUNGSSTUFE_1..4. Camera faults = XView3D `DegradationDriveRecorder` (bits: 8 left, 4 rear, 2 right,
  1 front). Arms only in vehicle state FAHREN (10).
- USB: `de.bmw.infotainment.usbrwcontrol.USBRWControl` instance `MGU`, `accquireRWSession {deviceID}` (sic) and
  `releaseRWSession`, because the stick is mounted read-only. `deviceID` = `uniqueID` from DeviceManagement
  `deviceConnected` (`uriList[0]` ends in the mount point). BMW calls `registerHandler {scheme: file,
  capability: FILE_PLAYER}` first.
- GPS (GPSData.GPSPositionCAN): degrees = (raw - 2147483648) / 3600000. Heading = raw x 1.40625. Height = raw - 32768.

## DANGER: never store in BMW's folders

Every time BMW's app starts (its trigger service starts it every drive, even with recording off), it indexes
`/mnt/share/ent/driverecorder/` and `/var/opt/public/ent/driverecorder/`. It **deletes every folder there with no
finished .ts directly inside, and every recording beyond the newest 10**. With its disclaimer not yet accepted it
deletes everything there. Our clips must live somewhere else.

## Open questions, to check on the car (read-only `ls -la` / `id` first)

1. Where can icam2proxy (uid 4006; groups 929 mgu_driverec, 4150 ent_media, 920 mgu_hdd, 44 video) write that our
   app can also read and **delete**? Candidates for a 0777 folder our app makes: `/var/opt/hdshare/oap/hu/`,
   `/var/opt/hdshare/oap/` (0771 root:tm_oap_app), `/var/opt/hdshare/ent/` (0775 ent_mono:ent_media). Also: the
   mode icam2proxy gives the clip folders it creates (deleting them needs write access), whether it creates parents
   (`mkdir -p`), and how BMW's app (uid 12219) is allowed to delete in its folder (`id` of its process).
2. The USB stick as storage: is a RW session held for a whole drive accepted? (texfat, umask 0000)
3. The largest `maxDuration` icam2proxy accepts (watch `currentConfiguration` and icam2proxy's RSS). Does
   `secondsIntoFuture` stream to the file (long post-trigger)? Do chained stores run back to back without a gap?
4. Whether BMW's recorder must have "Allow recordings" off. It re-applies 20 s / 17.5 Mbit on every activation, so
   yes, most likely.

## The app as built (apps/dashcam, id `dashcam`, loggingId `DCAM`, `autostart`, renderer)

- recorder.js: an engine on an injected camera link (testable). Arm: attach, configure, DR_STANDBY, startRecording.
  Event mode: before (up to the buffer) + after (up to 10 min); a trigger during a clip chains the next clip.
  Continuous mode: back-to-back segments (1-10 min), `past` = gap since the last covered second + 1 s overlap.
  On ERROR: back off and arm again. Never `factoryReset`; `reset` only on our own store.
- storage.js: our own root only (probed at start); quota, loop delete (oldest unprotected first), protect, delete.
- telemetry.js: a 5 Hz ring (speed, rpm, gear, g, steering, GPS) -> per clip `.csv`, `.gpx`, `.srt` (subtitles
  play in any video player). Written beside the clip folder, not inside it (icam2proxy owns that).
- triggers: hardkey, on-screen button, crash, g-force threshold; usb.js: copy to `<stick>/DashCam/`.
- Pages: Recorder / Clips / Diagnostics (every state, the buffer config echoed, storage probe results).
- Tests in tools/dashcam/ (mock link + clock). Preview: Recorder + `record.js play()` onto a Canvas -> PNG.
