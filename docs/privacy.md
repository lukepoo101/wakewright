# Privacy

Wakewright keeps short 3-second recordings from around the moments your
voice assistant heard, or nearly heard, its wake word. They may include
anyone in the room, including guests and children.

- **Audio stays on your machine.** Clips are stored only in Wakewright's
  data volume. Wakewright runs no servers of its own and sends no
  telemetry, crash reports or usage data ([ADR 0007](adr/0007-no-telemetry.md)).
  Its only outbound connections are to the devices you add, to download
  models, and to cloud services **you** set up as judges (below).
- **Cloud judges send clips to a third party.** A judge of a type marked
  "Sends clips to a third party" (OpenAI-compatible transcription,
  ElevenLabs Scribe, Audio question) uploads every clip it judges to that
  service, from the
  worker. None is set up by default; such a judge starts off and turning
  it on asks you to confirm. Before you do, read the service's terms and
  data settings: some plans let the provider keep audio or use it to train
  models (ElevenLabs' free plan is reported to, by default: check your
  account's data settings), and some offer zero retention. A daily limit
  caps how many clips it sends, and the Workers page can keep the type to
  one worker. Deleting the judge stops it at once; what was already sent is
  under the service's own retention rules. A self-hosted Whisper server
  through the OpenAI-compatible type keeps clips on your own machines. An
  Audio question judge behind a proxy such as LiteLLM sends the clip on to
  whichever provider the proxy routes its model to.
- **Nothing is deleted automatically.** Clips are kept until you delete
  them. (Deleting clips from the UI comes in a later version; until then,
  removing the data volume removes everything.)
- **Pause** in the top bar stops collection at once. Clips a device saves
  while paused are never stored. Pausing changes nothing on the device,
  except that a running collection session ends and puts its settings
  back, and a camera stream reset under way finishes, so streaming is not
  left off.
- **Collection sessions record more.** While one runs, its tablet wakes
  on almost anything said nearby, and every wake and near miss is kept, so
  tell the people in the room. The tablet also acts on what it hears, as
  it always does when it wakes.
- **The pre-wake buffer is off unless you turn it on** for a device
  ([ADR 0022](adr/0022-rtsp-prewake-ring.md)).
  - When on, Wakewright keeps a connection to the tablet's camera stream.
    The connection is encrypted (RTSPS, with a checked certificate) and
    needs the stream's username and password.
  - Wakewright takes only the audio. It holds the last 30 to 80 seconds in
    memory, so it can later look for wake words the tablet missed.
  - That audio is never written to disk, except for the slices and context
    recordings below. It is dropped at once when you pause collection, turn
    the buffer off, remove the device or stop Wakewright, and when nothing
    new has come from the stream for 6 minutes.
  - After a wake word, the audio before it is decoded and handed, from
    memory, to one worker that runs the `stt` judge. The worker keeps it
    in memory, never logs it or what it heard, and sends back only times.
    The parent drops the job when the worker answers, after 15 minutes, or
    in any of the cases above, and zeroes the audio.
  - Only the short slices around wake words the tablet missed are kept.
    Each is stored as a 3-second-or-shorter "pre-wake miss" clip, linked
    to the wake it came before, and is judged and deleted like any other.
  - While connected, Kiosk Satellite keeps the tablet's camera running.
    Wakewright receives no video, but tell the people in the room.
- **Context recordings save what people say after a wake word.** They are
  off unless you turn them on for a device, and need the pre-wake buffer
  ([ADR 0023](adr/0023-context-recordings.md)).
  - When on, each new wake word and near miss is stored a second time with
    2 seconds before it and up to 1 second after it.
  - **That second is the start of the command**, such as the first words
    after the wake word. It can also hold other people's speech, the
    television or a visitor. Near misses happen when nobody meant to talk
    to the tablet, and they are recorded the same way.
  - They are written to the data volume, and so to its backups. They can be
    played and downloaded by anyone who can open the clip.
  - No judge, local or cloud, receives them.
  - Nothing is stored for audio from a time when collection was paused.
  - Changing the tablet's address or RTSP port turns them off, so the choice
    never moves to another device by itself.
  - A recording is deleted with its clip, within the hour. Turning the
    setting off stops new ones and keeps those already stored. Backups made
    before keep their copy.
- **Behind a login.** The web UI and every clip need the admin account,
  or, with `WAKEWRIGHT__AUTH__MODE=none`, the sign-in of the reverse proxy
  in front of it.
  Audio is served with `Cache-Control: private`, so shared caches do not
  keep it.
- **Device passwords, camera stream passwords and judges' API keys** are
  stored encrypted with a key that is not in the database
  ([configuration.md](configuration.md#the-secret-key)). An API key is
  never shown again after it is saved and goes only to a worker allowed to
  run that judge.
- **Logs** contain device names, addresses and errors, never audio,
  transcripts, passwords or API keys.

Text you can show the household:

> This system keeps short 3-second recordings from around the moments your
> voice assistant heard, or nearly heard, its wake word. They may include
> anyone in the room. Recordings stay on this computer and are used only to
> make the wake word work better. (If you set up a cloud judge, say which
> service also receives them. If the pre-wake buffer is on, say that the
> tablet's camera stays on and that up to the last minute of audio is held
> in memory. If context recordings are on, say that each recording also has
> the 2 seconds before and the second after, so it can hold the start of
> what you ask for and what other people were saying.) They are kept until someone deletes them.
> Recording can be paused at any time.
