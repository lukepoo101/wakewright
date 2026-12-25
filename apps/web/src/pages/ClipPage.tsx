import { CLIPPED_RUN } from "@wakewright/parent/clipping-rule";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { errorMessage } from "../api.ts";
import { AudioPlayer, type AudioPlayerHandle } from "../components/AudioPlayer.tsx";
import { ClippedChip, clippingText, KindChip, ScoreBar } from "../components/ClipBits.tsx";
import { Icon } from "../components/Icon.tsx";
import { JudgesCard } from "../components/JudgesCard.tsx";
import { Alert, buttonClass, Card, Loading, PageHeader, useTitle } from "../components/ui.tsx";
import {
  audioUrl,
  type Clip,
  type ClipSearch,
  contextAudioUrl,
  contextReason,
  kindLabel,
  originLabel,
  useClip,
} from "../clips.ts";
import { NOTE_LABELS } from "../collect.ts";
import { longDateTime, shortDateTime } from "../format.ts";
import { usePlayer } from "../player.tsx";
import { scoreSummary } from "../score.ts";
import styles from "./ClipPage.module.css";

// One clip: its waveform and playback, and everything the device reported
// about it. Keyboard: Space plays or pauses, ← and → go to the newer and
// older clip in the list it was opened from.

export function ClipPage({ clipId, search }: { clipId: string; search: ClipSearch }) {
  const clip = useClip(clipId, search);
  const navigate = useNavigate();
  const player = useRef<AudioPlayerHandle>(null);
  const shared = usePlayer();
  useTitle(clip.data ? `Clip ${shortDateTime(clip.data.clip.capturedAt)}` : "Clip");

  // A clip playing from a list stops when its page opens.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per clip page
  useEffect(() => shared.stop(), []);

  const newerId = clip.data?.newerId ?? null;
  const olderId = clip.data?.olderId ?? null;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target as HTMLElement;
      // Leave keys alone in controls that use them: text fields use both,
      // and a focused button or link already acts on Space.
      if (target.closest("input, select, textarea, [contenteditable]")) return;
      const go = (id: string | null) => {
        if (!id) return;
        event.preventDefault();
        void navigate({ to: "/clips/$clipId", params: { clipId: id }, search });
      };
      if (event.key === " ") {
        if (target.closest("button, a")) return;
        event.preventDefault();
        player.current?.toggle();
      } else if (event.key === "ArrowLeft") go(newerId);
      else if (event.key === "ArrowRight") go(olderId);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate, newerId, olderId, search]);

  const back = (
    <Link to="/clips" search={{ ...search }} className={styles.back}>
      <Icon name="chevronLeft" size={18} />
      All clips
    </Link>
  );

  if (clip.isPending) return <Loading label="Loading the clip…" />;
  if (clip.isError) {
    return (
      <>
        {back}
        <Alert tone="error" title="Cannot show this clip">
          {errorMessage(clip.error)}
        </Alert>
      </>
    );
  }

  const c = clip.data.clip;
  return (
    <>
      {back}
      <PageHeader
        title={`${kindLabel(c.kind)} · ${c.deviceName}`}
        lead={<time dateTime={c.capturedAt}>{longDateTime(c.capturedAt)}</time>}
        actions={
          <nav className={styles.stepper} aria-label="Other clips">
            <StepLink id={newerId} search={search} label="Newer" icon="chevronLeft" />
            <StepLink id={olderId} search={search} label="Older" icon="chevronRight" />
          </nav>
        }
      />

      <Card className={styles.playerCard}>
        <AudioPlayer
          ref={player}
          url={audioUrl(c.id)}
          label={`${kindLabel(c.kind).toLowerCase()} from ${c.deviceName}`}
        />
        <div className={styles.under}>
          <p className={styles.keys}>
            <kbd>Space</kbd> play or pause · <kbd>←</kbd> newer · <kbd>→</kbd> older
          </p>
          <a className={buttonClass("ghost", "small")} href={audioUrl(c.id, true)} download>
            Download WAV
          </a>
        </div>
      </Card>

      {c.context && (
        <Card className={styles.playerCard}>
          <h2 className={styles.sectionTitle}>Context recording</h2>
          <ContextRecording clip={c} context={c.context} />
        </Card>
      )}

      {c.kind === "pre_wake_miss" && (
        <Card>
          <h2 className={styles.sectionTitle}>How it was found</h2>
          <Derivation clip={c} />
        </Card>
      )}

      <JudgesCard clip={c} judges={clip.data.judges} />

      <Card>
        <h2 className={styles.sectionTitle}>
          {c.kind === "pre_wake_miss"
            ? "The fired clip it came before"
            : "What the device reported"}
        </h2>
        <Details clip={c} />
      </Card>
    </>
  );
}

function StepLink({
  id,
  search,
  label,
  icon,
}: {
  id: string | null;
  search: ClipSearch;
  label: string;
  icon: "chevronLeft" | "chevronRight";
}) {
  const content =
    icon === "chevronLeft" ? (
      <>
        <Icon name={icon} size={18} />
        {label}
      </>
    ) : (
      <>
        {label}
        <Icon name={icon} size={18} />
      </>
    );
  if (!id) {
    return (
      <span
        className={`${buttonClass("secondary", "small")} ${styles.disabled}`}
        aria-disabled="true"
      >
        {content}
      </span>
    );
  }
  return (
    <Link
      to="/clips/$clipId"
      params={{ clipId: id }}
      search={search}
      className={buttonClass("secondary", "small")}
      aria-label={`${label} clip`}
    >
      {content}
    </Link>
  );
}

// The device's exact count of full-scale samples, always. Only a run of
// them is flagged as clipping (the parent's rule, in clipping.ts).
function ClippingDetail({ clip }: { clip: Clip }) {
  if (clip.clippedSamples === 0) return <>None</>;
  if (clip.clipped) {
    return (
      <>
        <ClippedChip clip={clip} />
        <span className={styles.hint}>
          {clippingText(clip)}. A run of full-scale samples flattens the waveform, which is audible
          distortion and misleads listeners and models; lowering the microphone gain helps.
        </span>
      </>
    );
  }
  return (
    <>
      {clippingText(clip)}
      <span className={styles.hint}>
        {clip.clippedLongestRun === null
          ? "Not measured yet."
          : `Isolated peaks that touch full scale are not audible clipping. Wakewright flags a clip when ${CLIPPED_RUN} or more samples in a row are at full scale.`}
      </span>
    </>
  );
}

// A pre-wake miss: carved by the slicer from the pre-wake ring (ADR 0022),
// with what it heard. The slicer listens with Parakeet, so its own finding
// is not a vote; another kind of judge should confirm it.
function Derivation({ clip: c }: { clip: Clip }) {
  const d = c.derivation;
  return (
    <dl className={styles.details}>
      <dt>Found before</dt>
      <dd>
        {c.parentClipId ? (
          <Link to="/clips/$clipId" params={{ clipId: c.parentClipId }}>
            The wake word that fired
          </Link>
        ) : (
          "A fired clip that has since been deleted"
        )}
        {d && (
          <span className={styles.hint}>
            The word ends {(-d.wordEndMs / 1000).toFixed(2)} s before the device woke.
          </span>
        )}
      </dd>
      <dt>Audio</dt>
      <dd>
        {originLabel(c.audioOrigin)}
        <span className={styles.hint}>
          Cut from the camera stream's audio, which Wakewright held in memory. It is the same
          microphone the wake word engine hears, but compressed at 32 kbit/s, so wake word models
          score it a little lower than the device's own clips.
        </span>
      </dd>
      {d && (
        <>
          <dt>Heard</dt>
          <dd>
            “{d.heard}” · {d.match === "exact" ? "exact match" : "near spelling (fuzzy)"}
            <span className={styles.hint}>
              Found by Parakeet — verify with an independent judge. The slicer used Parakeet to find
              the word, so a speech to text judge agreeing with it is not independent evidence; a
              wake word model or a listening judge is.
            </span>
          </dd>
          <dt>Alignment</dt>
          <dd>
            Correlation {d.alignmentCorr.toFixed(3)} · peak ratio{" "}
            {d.alignmentPeakRatio >= 1000 ? "≥ 1000" : d.alignmentPeakRatio.toFixed(1)}
            <span className={styles.hint}>
              How closely the device's own clip matched the stream, which places this slice in time.
              Wakewright keeps slices only when the match is at least 0.80.
            </span>
          </dd>
          <dt>Slicer</dt>
          <dd>
            <code className={styles.phonemes}>{d.slicerVersion}</code>
          </dd>
        </>
      )}
    </dl>
  );
}

// The seconds around the clip, from the pre-wake ring (ADR 0023), or why
// there are none. Evidence for people and training only: judges hear the clip.
function ContextRecording({
  clip,
  context: x,
}: {
  clip: Clip;
  context: NonNullable<Clip["context"]>;
}) {
  if (x.status === "not_saved" || x.beforeMs === null || x.afterMs === null) {
    return <p className={styles.hint}>Not saved. {contextReason(x.reason)}</p>;
  }
  const s = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
  return (
    <>
      <AudioPlayer
        url={contextAudioUrl(clip.id)}
        label="context recording"
        height={56}
        name="Context waveform"
      />
      <div className={styles.under}>
        <p className={styles.hint}>
          {s(x.beforeMs)} before the clip, the clip, and {s(x.afterMs)} after it ·{" "}
          {originLabel(x.audioOrigin)}
          {x.matchCorrelation !== null && ` · match ${x.matchCorrelation.toFixed(3)}`}
        </p>
        <a className={buttonClass("ghost", "small")} href={contextAudioUrl(clip.id, true)} download>
          Download context WAV
        </a>
      </div>
      <p className={styles.hint}>
        It can hold the start of a command and other people's speech. It comes from the camera
        stream, compressed, so do not mix it with the device's own clips without its label. Judges
        hear only the clip above.
      </p>
    </>
  );
}

function signed(n: number): string {
  return n > 0 ? `+${n}` : String(n);
}

function Details({ clip: c }: { clip: Clip }) {
  const db = (x: number | null) => (x === null ? "silent" : `${x.toFixed(1)} dBFS`);
  const s = c.sensitivity;
  return (
    <dl className={styles.details}>
      <dt>Kind</dt>
      <dd>
        <KindChip kind={c.kind} />
        {c.stopWord && " (stop word)"}
      </dd>
      <dt>Score</dt>
      <dd>
        <ScoreBar score={c.score} threshold={c.threshold} />
        <span className={styles.hint}>
          {c.score !== null && scoreSummary(c.score, c.threshold)}
        </span>
      </dd>
      <dt>Wake word</dt>
      <dd>
        {c.wakeWord} on {c.engine}
        {c.trigger && ` (${c.trigger})`}
      </dd>
      {c.decoded !== null && (
        <>
          <dt>Decoded phonemes</dt>
          <dd>
            <code className={styles.phonemes}>{c.decoded}</code>
            {c.editDistance !== null && (
              <span className={styles.hint}>
                Edit distance from the wake word: {c.editDistance}
              </span>
            )}
          </dd>
        </>
      )}
      <dt>Levels</dt>
      <dd>
        Peak {db(c.peakDb)} · average {db(c.rmsDb)}
      </dd>
      <dt>Clipping</dt>
      <dd>
        <ClippingDetail clip={c} />
      </dd>
      <dt>Length</dt>
      <dd>{(c.durationMs / 1000).toFixed(2)} s, 16 kHz mono</dd>
      <dt>Device</dt>
      <dd>
        {c.deviceName}
        {c.deviceRemoved && " (removed)"}
      </dd>
      <dt>Device settings then</dt>
      <dd>
        {s ? (
          [
            s.engine,
            s.wakeWords?.join(", "),
            s.sensitivity,
            s.fineTune !== null ? `fine-tune ${signed(s.fineTune)}` : null,
          ]
            .filter(Boolean)
            .join(" · ") || "not reported"
        ) : (
          <>
            Not known
            <span className={styles.hint}>
              {c.collectionSession
                ? "This clip was recorded in a collection session while its settings were being changed or put back, so they were in between. The wake word, engine, score and threshold above are the device's own record of this clip."
                : "Wakewright did not read the device's settings close enough to when this clip was recorded (for example, it is an older clip the device handed over when it was added), so they may have been different. The wake word, engine, score and threshold above are the device's own record of this clip."}
            </span>
          </>
        )}
      </dd>
      {c.collectionSession && (
        <>
          <dt>Collection session</dt>
          <dd>
            <Link to="/collect/$sessionId" params={{ sessionId: c.collectionSession.id }}>
              {c.collectionSession.startedAt
                ? `Started ${shortDateTime(c.collectionSession.startedAt)}`
                : "Open the session"}
            </Link>
            {" · "}
            {c.collectionSession.note ? NOTE_LABELS[c.collectionSession.note] : "no note"}
            {" · "}
            <Link to="/clips" search={{ session: c.collectionSession.id }}>
              its clips
            </Link>
            <span className={styles.hint}>
              Recorded while the device's sensitivity was turned up for a collection session. The
              note says what the person collecting meant to do; it is kept for training and does not
              change the outcome.
            </span>
          </dd>
        </>
      )}
      <dt>Collected</dt>
      <dd>{longDateTime(c.ingestedAt)}</dd>
    </dl>
  );
}
