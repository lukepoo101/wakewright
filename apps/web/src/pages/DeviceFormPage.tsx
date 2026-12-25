import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import type { InferResponseType } from "hono/client";
import { type FormEvent, useState } from "react";
import { ApiError, call, errorMessage, v1 } from "../api.ts";
import { DiagnosticsOff } from "../components/DiagnosticsHelp.tsx";
import {
  Alert,
  Button,
  buttonClass,
  Card,
  Loading,
  PageHeader,
  TextField,
} from "../components/ui.tsx";
import {
  adviceFor,
  detailFor,
  type Device,
  devicesKey,
  formatFingerprint,
  rtspAdviceFor,
  useDevices,
} from "../devices.ts";
import { plural } from "../format.ts";
import styles from "./DeviceFormPage.module.css";

// Add or edit a Kiosk Satellite device. "Test connection" logs in and
// reads the device without saving; saving tests again on the server. The
// optional pre-wake buffer (ADR 0022) has its own test, which also shows
// the certificate's fingerprint so it can be pinned.

type TestResult = InferResponseType<typeof v1.devices.test.$post, 200>;
type RtspTestResult = InferResponseType<typeof v1.devices.rtsp.test.$post, 200>;

const wholeIn = (text: string, min: number, max: number) => {
  const n = Number(text);
  return Number.isInteger(n) && n >= min && n <= max;
};

export function NewDevicePage() {
  return <DeviceForm />;
}

export function EditDevicePage({ deviceId }: { deviceId: string }) {
  const devices = useDevices();
  if (devices.isPending) return <Loading />;
  const device = devices.data?.devices.find((d) => d.id === deviceId);
  if (!device) {
    return (
      <>
        <PageHeader title="Edit device" />
        <Alert tone="error" title="No such device">
          It may have been removed. <Link to="/devices">Back to devices</Link>
        </Alert>
      </>
    );
  }
  return <DeviceForm device={device} />;
}

function DeviceForm({ device }: { device?: Device }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [name, setName] = useState(device?.name ?? "");
  const [address, setAddress] = useState(device?.baseUrl ?? "");
  const [password, setPassword] = useState("");
  const [result, setResult] = useState<TestResult | null>(null);
  const [touched, setTouched] = useState(false);

  const stored = device?.rtsp ?? null;
  const [rtspOn, setRtspOn] = useState(stored?.enabled ?? false);
  const [rtspPort, setRtspPort] = useState(String(stored?.port ?? 8554));
  const [rtspUser, setRtspUser] = useState(stored?.username ?? "");
  const [rtspPassword, setRtspPassword] = useState("");
  const [preRoll, setPreRoll] = useState(String(stored?.preRollSeconds ?? 30));
  const [context, setContext] = useState(stored?.contextRecordings ?? false);
  const [autoReset, setAutoReset] = useState(stored?.autoReset ?? false);
  const [pin, setPin] = useState(stored?.tlsFingerprintSha256 ?? "");
  const [rtspResult, setRtspResult] = useState<RtspTestResult | null>(null);
  // A stored password goes only to the address it was saved for.
  // A stored password goes only to the address and port it was saved for.
  const canUseStored =
    Boolean(stored?.passwordSet) &&
    address === device?.baseUrl &&
    Number(rtspPort) === stored?.port;
  const rtspChanged = () => setRtspResult(null);

  const rtspTest = useMutation({
    mutationFn: (pinned: string) =>
      call(
        v1.devices.rtsp.test.$post({
          json: {
            baseUrl: address,
            port: Number(rtspPort),
            username: rtspUser,
            ...(rtspPassword ? { password: rtspPassword } : { deviceId: device?.id }),
            tlsFingerprintSha256: pinned || null,
          },
        }),
      ),
    onSuccess: setRtspResult,
  });

  const test = useMutation({
    mutationFn: () =>
      call(
        v1.devices.test.$post({
          json: {
            baseUrl: address,
            ...(password ? { password } : { deviceId: device?.id }),
          },
        }),
      ),
    onSuccess: (data) => {
      setResult(data);
      if (data.ok && !name.trim() && data.reported.name) setName(data.reported.name);
    },
  });

  // Sent when turned on, or to turn off settings already saved.
  const rtsp =
    rtspOn || stored
      ? {
          enabled: rtspOn,
          port: Number(rtspPort),
          username: rtspUser,
          ...(rtspPassword ? { password: rtspPassword } : {}),
          preRollSeconds: Number(preRoll),
          tlsFingerprintSha256: pin.trim() || null,
          contextRecordings: rtspOn && context,
          autoReset: rtspOn && autoReset,
        }
      : null;

  const save = useMutation({
    mutationFn: (skipTest: boolean) => {
      if (device) {
        return call(
          v1.devices[":id"].$patch({
            param: { id: device.id },
            json: {
              name,
              ...(address !== device.baseUrl ? { baseUrl: address } : {}),
              ...(password ? { password } : {}),
              skipTest,
              ...(rtsp ? { rtsp } : {}),
            },
          }),
        );
      }
      return call(
        v1.devices.$post({
          json: { name, baseUrl: address, password, skipTest, ...(rtsp ? { rtsp } : {}) },
        }),
      );
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: devicesKey });
      await navigate({ to: "/devices" });
    },
  });

  const missing = {
    name: !name.trim() ? "Give the device a name." : undefined,
    address: !address.trim() ? "Enter the device's address." : undefined,
    password:
      !device && !password ? "Enter the device's remote administration password." : undefined,
  };
  const rtspMissing = {
    port: rtspOn && !wholeIn(rtspPort, 1, 65535) ? "Enter a port from 1 to 65535." : undefined,
    username: rtspOn && !rtspUser.trim() ? "Enter the streaming username." : undefined,
    password:
      rtspOn && !rtspPassword && !canUseStored ? "Enter the streaming password." : undefined,
    preRoll:
      rtspOn && !wholeIn(preRoll, 10, 60)
        ? "Enter a whole number of seconds from 10 to 60."
        : undefined,
    pin:
      rtspOn && pin.trim() && !/^([0-9a-f]{2}:?){31}[0-9a-f]{2}$/i.test(pin.trim())
        ? "A SHA-256 fingerprint is 64 hexadecimal digits."
        : undefined,
  };
  const rtspReady = !Object.values(rtspMissing).some(Boolean);
  const canSubmit = !missing.name && !missing.address && !missing.password && rtspReady;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (canSubmit) save.mutate(false);
  };

  // From the last test of what is entered now, or else what the device last reported.
  const leads =
    (result?.ok ? result.reported.leader : null) ??
    (address === device?.baseUrl ? device.reported?.leader : null) ??
    false;

  const saveError = save.error instanceof ApiError ? save.error : null;
  const offline = saveError?.code === "unreachable" || saveError?.code === "timeout";
  const title = device ? `Edit ${device.name}` : "Add a device";

  return (
    <>
      <PageHeader
        title={title}
        lead="A Kiosk Satellite device on your network. Wakewright logs in with its remote administration password and reads from it. It changes only the wake word sensitivity, during a collection session you start, and the camera stream switch, if you turn on stream resets."
      />
      <Card className={styles.card}>
        <form className={styles.form} onSubmit={submit} noValidate>
          <TextField
            label="Name"
            name="name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            hint="How Wakewright labels this device's clips, for example Kitchen."
            error={touched ? missing.name : undefined}
            autoComplete="off"
            required
          />
          <TextField
            label="Address"
            name="address"
            value={address}
            onChange={(e) => {
              setAddress(e.target.value);
              setContext(false); // chosen for the stream at the old address
              setAutoReset(false);
              setResult(null); // the last test no longer applies
            }}
            hint={
              <>
                The device's IP address or host name, such as <code>192.168.1.40</code>. Port 2324
                is added if you leave it out; use <code>https://</code> if you turned HTTPS on.
              </>
            }
            error={touched ? missing.address : undefined}
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            required
          />
          <TextField
            label="Remote administration password"
            name="device-password"
            type="password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              setResult(null);
            }}
            hint={
              device
                ? "Leave empty to keep the stored password."
                : "The password set in Kiosk Satellite under Device, Remote Administration. Stored encrypted."
            }
            error={touched ? missing.password : undefined}
            autoComplete="new-password"
            required={!device}
          />

          <fieldset className={styles.section}>
            <legend>Pre-wake audio buffer (RTSPS)</legend>
            <label className={styles.choice}>
              <input
                type="checkbox"
                checked={rtspOn}
                onChange={(e) => {
                  setRtspOn(e.target.checked);
                  // Turning the buffer off turns these off; they are asked for again.
                  if (!e.target.checked) {
                    setContext(false);
                    setAutoReset(false);
                  }
                  rtspChanged();
                }}
              />
              Keep the last {wholeIn(preRoll, 10, 60) ? preRoll : 30} seconds of the tablet's audio
              in memory, for finding wake words it missed
            </label>
            <Alert tone="info" title="What this does">
              <p>
                Wakewright connects to the tablet's camera stream over an encrypted RTSPS connection
                and asks for its audio only. The audio is held in memory and dropped when you pause
                collection, turn this off or Wakewright stops. Only short slices around wake words
                the tablet missed are saved, unless you also turn on context recordings below.
              </p>
              <p>
                While connected, Kiosk Satellite keeps the tablet's camera running, because its
                stream always starts the camera. Tell the people in the room.
              </p>
            </Alert>
            {rtspOn && (
              <>
                <TextField
                  label="RTSP port"
                  name="rtsp-port"
                  value={rtspPort}
                  onChange={(e) => {
                    setRtspPort(e.target.value);
                    setContext(false); // chosen for the stream at the old port
                    setAutoReset(false);
                    rtspChanged();
                  }}
                  hint="The camera stream's port in Kiosk Satellite (8554 unless you changed it). The host is always the device's address above."
                  error={touched ? rtspMissing.port : undefined}
                  inputMode="numeric"
                  autoComplete="off"
                />
                <TextField
                  label="Streaming username"
                  name="rtsp-username"
                  value={rtspUser}
                  onChange={(e) => {
                    setRtspUser(e.target.value);
                    rtspChanged();
                  }}
                  error={touched ? rtspMissing.username : undefined}
                  autoComplete="off"
                  spellCheck={false}
                />
                <TextField
                  label="Streaming password"
                  name="rtsp-password"
                  type="password"
                  value={rtspPassword}
                  onChange={(e) => {
                    setRtspPassword(e.target.value);
                    rtspChanged();
                  }}
                  hint={
                    canUseStored
                      ? "Leave empty to keep the stored password."
                      : stored?.passwordSet
                        ? "Enter it again: the stored password is used only at the address and port it was saved for."
                        : "Set with the username for the camera stream in Kiosk Satellite. Stored encrypted."
                  }
                  error={touched ? rtspMissing.password : undefined}
                  autoComplete="new-password"
                />
                <TextField
                  label="Seconds before a wake word to keep"
                  name="rtsp-pre-roll"
                  value={preRoll}
                  onChange={(e) => setPreRoll(e.target.value)}
                  hint="10 to 60. Wakewright holds this plus 20 seconds."
                  error={touched ? rtspMissing.preRoll : undefined}
                  inputMode="numeric"
                  autoComplete="off"
                />
                <TextField
                  label="Pinned certificate (SHA-256)"
                  name="rtsp-pin"
                  value={pin}
                  onChange={(e) => {
                    setPin(e.target.value);
                    rtspChanged();
                  }}
                  hint="Kiosk Satellite's certificate is self-signed: test, compare the fingerprint with the one Kiosk Satellite shows, then pin it. Leave empty only for a certificate from a CA this server trusts."
                  error={touched ? rtspMissing.pin : undefined}
                  autoComplete="off"
                  spellCheck={false}
                />
                <label className={styles.choice}>
                  <input
                    type="checkbox"
                    checked={context}
                    onChange={(e) => setContext(e.target.checked)}
                  />
                  Save a context recording with each new clip: 2 seconds before it and up to 1
                  second after it
                </label>
                <Alert tone="warning" title="This saves what people say">
                  <p>
                    The second after a wake word is the start of a command, and near misses happen
                    when nobody is talking to the tablet, so this stores the start of commands and
                    other people's speech. Recordings are kept with the clip until it is deleted.
                    Tell the people in the room.
                  </p>
                </Alert>
                <label className={styles.choice}>
                  <input
                    type="checkbox"
                    checked={autoReset}
                    onChange={(e) => setAutoReset(e.target.checked)}
                  />
                  Reset the camera stream when it gets stuck
                </label>
                <Alert tone="info" title="A workaround that changes a setting on the tablet">
                  <p>
                    After its camera drops out, Kiosk Satellite can refuse every viewer until its
                    camera streaming is switched off and on. When the stream has been unavailable
                    for 5 minutes and the tablet itself answers, Wakewright does that, at most once
                    an hour. Other viewers of the stream are cut off for a few seconds. If you
                    turned streaming off on the tablet, it stays off.
                  </p>
                </Alert>
                {leads && (
                  <Alert tone="warning" title="This tablet leads a fleet">
                    <p>
                      If its fleet profile includes the Camera category, Kiosk Satellite copies the
                      switch to its followers, so a reset here also switches their streams off and
                      on. Leave this off, or exclude “Enable camera streaming” from the profile.
                    </p>
                  </Alert>
                )}
                <div className={styles.results} aria-live="polite">
                  {rtspTest.isError && <Alert tone="error">{errorMessage(rtspTest.error)}</Alert>}
                  {rtspResult && (
                    <RtspOutcome
                      result={rtspResult}
                      pinned={pin.trim()}
                      onPin={(fingerprint) => {
                        setPin(fingerprint);
                        setRtspResult(null);
                        rtspTest.mutate(fingerprint);
                      }}
                    />
                  )}
                </div>
                <div>
                  <Button
                    onClick={() => {
                      setTouched(true);
                      const needed = [rtspMissing.port, rtspMissing.username, rtspMissing.pin];
                      if (!rtspPassword && !canUseStored) {
                        setRtspResult({
                          ok: false,
                          error: {
                            code: "rtsp_password_required",
                            message: "Enter the streaming password to test.",
                          },
                          fingerprintSha256: null,
                        });
                        return;
                      }
                      if (!missing.address && !needed.some(Boolean)) rtspTest.mutate(pin.trim());
                    }}
                    disabled={rtspTest.isPending}
                  >
                    {rtspTest.isPending ? "Testing…" : "Test and inspect certificate"}
                  </Button>
                </div>
              </>
            )}
          </fieldset>

          <div className={styles.results} aria-live="polite">
            {test.isError && <Alert tone="error">{errorMessage(test.error)}</Alert>}
            {result && <TestOutcome result={result} />}
            {saveError && (
              <Alert tone="error" title={adviceFor(saveError.code).title}>
                {detailFor(saveError.code, saveError.message) && <p>{saveError.message}</p>}
                <p>{adviceFor(saveError.code).fix}</p>
                {offline && (
                  <div>
                    <Button
                      size="small"
                      onClick={() => save.mutate(true)}
                      disabled={save.isPending}
                    >
                      Save anyway and keep trying
                    </Button>
                  </div>
                )}
              </Alert>
            )}
            {save.error && !saveError && <Alert tone="error">{errorMessage(save.error)}</Alert>}
          </div>

          <div className={styles.buttons}>
            <Button
              onClick={() => {
                setTouched(true);
                if (!missing.address && !missing.password) test.mutate();
              }}
              disabled={test.isPending}
            >
              {test.isPending ? "Testing…" : "Test connection"}
            </Button>
            <span className={styles.spacer} />
            <Link to="/devices" className={buttonClass("ghost")}>
              Cancel
            </Link>
            <Button type="submit" variant="primary" disabled={save.isPending}>
              {save.isPending ? "Saving…" : device ? "Save changes" : "Add device"}
            </Button>
          </div>
        </form>
      </Card>
    </>
  );
}

function TestOutcome({ result }: { result: TestResult }) {
  if (!result.ok) {
    const advice = adviceFor(result.error.code);
    return (
      <Alert tone="error" title={advice.title}>
        {detailFor(result.error.code, result.error.message) && <p>{result.error.message}</p>}
        <p>{advice.fix}</p>
      </Alert>
    );
  }
  const r = result.reported;
  const facts = [
    r.engine,
    r.wakeWords?.join(", "),
    r.sensitivity,
    `${plural(result.clips, "clip")} saved on the device`,
  ].filter(Boolean);
  return (
    <>
      <Alert tone="success" title={`Connected${r.name ? ` to “${r.name}”` : ""}`}>
        {facts.join(" · ")}
      </Alert>
      {r.diagnosticsEnabled === false && <DiagnosticsOff />}
    </>
  );
}

function RtspOutcome({
  result,
  pinned,
  onPin,
}: {
  result: RtspTestResult;
  pinned: string;
  onPin: (fingerprint: string) => void;
}) {
  if (result.ok) {
    return (
      <Alert tone="success" title="Connected over RTSPS">
        <p>
          Audio: AAC, {result.audio.sampleRate / 1000} kHz,{" "}
          {result.audio.channels === 1 ? "mono" : `${result.audio.channels} channels`}.{" "}
          {result.trust === "pinned"
            ? "The certificate matches the pinned fingerprint."
            : "The certificate is from a certificate authority this server trusts."}
        </p>
        <p className={styles.fingerprint}>{formatFingerprint(result.fingerprintSha256)}</p>
      </Alert>
    );
  }
  const advice = rtspAdviceFor(result.error.code);
  const seen = result.fingerprintSha256;
  const canPin =
    seen !== null &&
    (result.error.code === "tls_untrusted" || result.error.code === "tls_pin_mismatch");
  return (
    <Alert tone={canPin ? "warning" : "error"} title={advice.title}>
      {detailFor(result.error.code, result.error.message) && <p>{result.error.message}</p>}
      <p>{advice.fix}</p>
      {canPin && seen && (
        <>
          <p>The tablet presented this certificate (SHA-256):</p>
          <p className={styles.fingerprint}>{formatFingerprint(seen)}</p>
          {seen !== pinned.toLowerCase().replace(/:/g, "") && (
            <div>
              <Button size="small" onClick={() => onPin(seen)}>
                Pin this certificate and test again
              </Button>
            </div>
          )}
        </>
      )}
    </Alert>
  );
}
