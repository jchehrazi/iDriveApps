# Exterior lights: a light sequencer for the BMW MGU (iDrive 7), every light in a beat at once

> **Offroad and private property only.** Flashing a car's outside lights on a public road is illegal and
> dangerous to other drivers. Every part of this app is off until you switch Offroad mode on.

An app for the MGU Store. It takes the exterior-light side of
[ambient_config](https://github.com/cauliflowermossgrape/idrive7-apps) and drops the interior and ambient
lighting. Every light in a beat is triggered **at the same time**.

It has two tabs.

**Sequencer**: ambient_config 2.8's Sequencer tab, your own light animations (from Exterior Lights by Paget96,
PR #254):

- **Six sequences of 16 beats.** Each is saved in the app's data folder; a slot you never changed keeps its
  starting sequence (Welcome, Left right, Pulse, Rear only, Wave, Hazard style).
- **The grid.** A row for each light (high beam, cornering L / R, front fog, indicators L / R, parking L / R, brake,
  reverse, rear fog) and a column for each beat. Tap a cell to switch that light in that beat. Changes save
  themselves.
- **Effects.** The Effect button fills the slot with one of nine: Wig-Wag, Dual Flash, Chase, Knight Rider,
  Front-Rear Wave, All Flash, Alternating, Heartbeat, Sparkle. Tap again for the next one.
- **Beat length:** 200, 250, 300, 400 or 500 ms.
- **The car from above** shows the sequence beat by beat, and follows the car while it plays.
- **Play / Stop.** Unlike ambient_config, which sends a beat's lights one request after another, each beat's
  lights go out in one volley: lit together for one flash (at most 150 ms, as in ambient_config) and dark
  together. It plays round and round until you stop it. With a headlight light in it (high beam, cornering), it
  stops after 30 s and rests, as every run does. A light the car doesn't have is found, left out, and the
  sequence plays on.

**Lights**: every selected light at once:

- **Lights.** A toggle for each of the car's own outside light functions: high beam, cornering L / R, front fog,
  indicators L / R, parking L / R, brake, reverse, rear fog and brake flash. Also All and None.
- **All together.** Each beat, every selected light is lit together and goes dark on the same tick.
- **Hold on.** Every selected light is lit together and kept lit. Without a headlight light in the selection, it's lit for as long as you like.
- **In turn.** The original sequence, one light after another. It also finds any light the car doesn't have and
  leaves it out.
- **While driving.** As with ambient_config's strobe, it may run while driving, for offroad use. It needs "Allow
  while driving" switched on, and stays under the speed limit set beside it: 15, 30 (default) or 50 mph, or no limit.
- **Turn signals: one short blink at a time, at their own pace.** While its light function is on, the body
  controller blinks a turn signal by itself, fast, for as long as it stays on. Held on, or given a long flash, it
  rapid-fires (seen on this car). So a turn signal is only ever sent as a single pulse of at most 150 ms, the
  length the original light show used. Each side is sent at most once every 0.7 s (settings: 0.5, 0.7 or 1 s,
  or None to play a drawn sequence exactly as drawn). Each side has its own pace, so a left-right sequence keeps
  its shape. This applies in every pattern and in the Sequencer. In All together, a beat the turn signals aren't
  due for goes without them; when they're in, they go last, so their pulse ends with the beat. In Hold on, every
  other light stays on while the turn signals blink at their pace. While a run is on, the app keeps a trace
  of the car's own turn-signal reports (including its normal or "defect" blink rate) beside each command, in
  `data/indicator_trace.json`, to check this on the car.
- **Flasher lever.** Optionally (the Lever setting), three quick pulls start a run: the Lights tab as set, or the
  Sequencer's chosen sequence (the "flasher lever starts" setting). Three more stop it, however it was started
  (screen or lever) and however long it has run. That includes a sequence
  without headlight lights, which has no time limit. A single flash, or pulls too slow, don't count.

## Why ambient_config's light show was one-at-a-time, and what changed

The lamps are the body controller's light functions: `2E D542 00 <function> <time>` (`LEUCHTEN_FUNKTION`) switches
one function on for `<time> x 10 ms`, and the body controller then switches it off by itself. It keeps a separate
timer for each function, so the car can light brake, reverse and both indicators at once.

ambient_config's show `await`ed each lamp's reply, and then a gap, before sending the next request. So two lamps
were never asked for at the same moment, and both indicators flashed one after the other.

Here each beat is a **volley**. Every selected light's request goes out at once. Each request carries its own
on-time, measured to one shared end time, so all the lamps go dark on the same tick. What happens on the "on" side
depends on the head unit's diagnostic transport. That transport hasn't been measured on this car yet, so the app
handles all three possibilities:

| The transport... | The lamps |
|---|---|
| passes requests in parallel | light together, go dark together |
| turns a request away while another is in flight | each turned-away request is sent again the moment the transport frees up, with less on-time. They light as fast as the transport allows and go dark together |
| takes them all but delivers them one by one | the later lamps' lag is learned from the replies' order. From the second beat on they get less on-time, so they go dark together |

The page shows each beat's measurement: how many lights, how many answered, how close together they lit, and
whether the transport passed them in parallel. **The first run on the car will show which case it is.**

### The beats don't wait for the body controller's reply (0.6.0)

Up to 0.5.0, each beat waited for the body controller to confirm every request (`6E D5 42`) before the next beat.
The delay to the next beat was measured from the beat itself, so a quick reply cost nothing. A reply that came
later than the delay held the next beat back by that much, though, so the flashing was only as even as the replies.

Now a beat waits only until the head unit's transport has **taken** its requests, and the next beat is timed from
this one: its end plus the dark gap, or the drawn beat length. The replies are still read as they come in, and
still stop a run on a refusal or silence, or leave out a light the car doesn't have. They just no longer hold the
next beat back. Two waits are left:

- **The first beat of several lights after the app starts** waits for its replies once, to learn how the transport
  passes requests. Every later beat uses what it learned.
- **A transport that falls behind.** If more than two earlier beats are still unanswered, the next one waits.
  Otherwise the requests would only queue up behind each other and the lights would drift further behind the beat.

A lost reply no longer costs anything either. Before, it held up the next beat for 1.5 s.

## Safety

- Every lamp is timed by the body controller itself, for at most 4 s per request. If the app dies, every lamp goes
  dark by itself within that time. This doesn't limit how long a run lasts: Hold keeps re-sending.
- **Time limit and rest apply only to the headlight units.** If the selection includes the high beam or a cornering
  light (both live in the headlight assemblies, which take the thermal and mechanical stress), a run lasts at most
  30 s per press. It then rests at least as long (10 s minimum), with a cap of 2 min of such running in any 10.
  These are ambient_config's strobe limits. A selection without them, such as reverse, brake, indicators, parking,
  fogs or brake flash, has **no time limit and no rest**, and doesn't count toward the 2-minute cap. While the
  headlights rest, those lights can still start.
  The list is one constant, `HEADLIGHT` in `sequencer.js`.
- It checks before every beat: Offroad mode on, someone in the car (the car not locked and left), standing still
  or "Allow while driving" on, and under the speed limit. If any check fails, it stops.
- However it ends (Stop, the lever, a failed check, a refusal, or the time limit), it switches every light it used
  back off and returns the body controller to its default session.
- It only reads to find the lamps (`22 D542`). It writes nothing persistent: no coding, and no change to the car's
  configuration.

## Installing

Exterior lights is one of the apps in [iDriveApps](../../README.md). Add that repository to the Store as its README
says, then install **Exterior lights**. It needs a renderer for its touch buttons. The Store's `mgu-render` already
counts.

## Files

```
apps/exterior_lights/
  app.json               manifest: screen, settings, the signals it reads and the diagnostic transport
  main.js                the page, the offroad checks wired to the car's speed and state, the flasher lever
  sequencer.js           the lamps: volleys, timing learned per transport, the safety limits
  gate.js                when it may run (pure, tested)
  presets.js             the six sequences, the effects, saving them (from ambient_config 2.8.7, unchanged)
  seqview.js             the Sequencer tab's grid and car view (from ambient_config 2.8.7)
  lever.js               three quick pulls of the flasher lever (from ambient_config)
  levercontrol.js        the lever wired to the sequencer: start, stop (pure, tested)
  icon.png               the tile (tools/exterior_lights/make_icon.js)
  NOTICE                 licences of the derived code and the kit, shipped inside the package
  README.md              this file (not packaged)
tools/exterior_lights/
  test_sequencer.js      the sequencer against a simulated body controller, through the kit's real Diag
  make_icon.js           draws apps/exterior_lights/icon.png
```

## Testing without the car

From the repository root:

```bash
node tools/exterior_lights/test_sequencer.js
```

The test runs the sequencer through the kit's real `Diag` class against a simulated body controller, in virtual
time, for each of the three transport behaviours above. It checks that lamps go dark within 20 ms of each other and
stay lit together for the flash length, that both indicators flash together, and that Hold keeps every lamp lit
without a gap. It also covers In turn leaving out a light the car refuses, the stops (checks, Stop), and the
offroad checks. It checks that the 30 s limit and rest apply only with a headlight light. Without one, a run goes
past 3 minutes until stopped, restarts at once, and uses none of the headlights' budget. The flasher lever, read
every 100 ms as on the car, starts a run and stops it, after 45 s and in every pattern, including a run started on
the screen. A single pull or slow pulls don't stop it. The turn signals are never commanded closer together than
their pace (0.5, 0.7 or 1 s) in All together or In turn, while the other lights keep their beat. When the volley
size changes, the timing learned for one size lines up the other from its first beat. With replies 300 to 550 ms
late (longer than a beat), every beat is still exactly the same length: 250 ms in a sequence, 210 ms in All
together. A reply lost now and then changes nothing. A body controller that goes quiet stops the run, and a refusal
that comes late still leaves out only the light the car doesn't have. If the body controller says busy to a Hold
refresh, the refresh is sent again and the light never goes dark. On a transport that can't keep up, beats wait
rather than pile up. It passes on Node 24 and on Node 8.16.2, the head unit's version.

To build the package locally, put the SDK in `oap-sdk/` (from the dev pack; never commit it) and run:

```bash
python kit/tools/build.py exterior_lights      # -> dist/exterior_lights@<version>.tgz
```

## Not yet verified on the car

- **Whether the transport takes requests in parallel.** The app copes with all three cases. The page's last-beat
  readout will say which one this car is.
- **How late the body controller's replies come, and whether they come back in order.** The beats no longer depend
  on it (0.6.0). When a beat goes out before the last one's replies are in, each reply is put down to the oldest
  beat still owed one. If they come back out of order, only the page's last-beat readout is off, and nothing is
  learned from such beats anyway.
- **Whether every function exists on a US G20.** Front and rear fog may not be fitted. In turn finds them and leaves
  them out. In All together, a refusal stops the run and says to run In turn once.
- **Whether a light asked for again while lit carries on without a flicker.** Hold relies on this, as does a volley
  re-sent after the body controller says busy.
- **Whether the flasher-lever signal shows the app's own high-beam flashes.** If it does, those flashes must not
  count as pulls, so the app ignores the lever while it is flashing the high beam itself. Lever stop is therefore
  reliable for any sequence **without the high beam**. With the high beam in the sequence, a pull can be missed,
  and in Hold the beam never goes dark, so a pull can't be seen at all. The page says to use Stop there, or the
  30 s limit ends it.
- **ambient_config side by side.** Both apps talk to the same body controller, so run only one at a time.
