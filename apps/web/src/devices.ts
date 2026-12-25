import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { InferResponseType } from "hono/client";
import { call, v1 } from "./api.ts";

// Device and collection queries shared by several screens.

export type Device = InferResponseType<typeof v1.devices.$get, 200>["devices"][number];
export type Collection = InferResponseType<typeof v1.collection.$get, 200>;

export const devicesKey = ["devices"] as const;
export const collectionKey = ["collection"] as const;

export function useDevices() {
  return useQuery({
    queryKey: devicesKey,
    queryFn: () => call(v1.devices.$get()),
    // Faster while a new device waits for its first check.
    refetchInterval: (query) =>
      query.state.data?.devices.some((d) => d.status.health === "waiting") ? 1000 : 10_000,
  });
}

export function useCollection() {
  return useQuery({
    queryKey: collectionKey,
    queryFn: () => call(v1.collection.$get()),
    refetchInterval: 30_000,
  });
}

export function useSetPaused() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (paused: boolean) => call(v1.collection.$put({ json: { paused } })),
    onSuccess: (data) => {
      queryClient.setQueryData(collectionKey, data);
      void queryClient.invalidateQueries({ queryKey: devicesKey });
    },
  });
}

/**
 * One device's state, for its status mark: collecting, paused, waiting for
 * its first check, failing, or reachable but saving no clips because wake
 * word diagnostics are off.
 */
export type DeviceState = "ok" | "paused" | "waiting" | "failing" | "diagnosticsOff";

export function deviceState(device: Device, paused: boolean): DeviceState {
  if (paused) return "paused";
  if (device.status.health !== "ok") return device.status.health;
  return device.reported?.diagnosticsEnabled === false ? "diagnosticsOff" : "ok";
}

/** The server's message, unless it only repeats the advice's title. */
export function detailFor(code: string, message: string): string | null {
  const plain = (s: string) => s.toLowerCase().replace(/[.\s]+$/, "");
  return plain(message) === plain(adviceFor(code).title) ? null : message;
}

/** What went wrong, in words, and what to do about it. */
export function adviceFor(code: string): { title: string; fix: string } {
  switch (code) {
    case "unreachable":
      return {
        title: "Cannot connect to the device",
        fix: "Check the address and that the device is on and on the same network. Kiosk Satellite's remote administration must be running.",
      };
    case "timeout":
      return {
        title: "The device did not answer in time",
        fix: "It may be asleep, busy or on a weak Wi-Fi signal. Wakewright keeps trying.",
      };
    case "auth_failed":
      return {
        title: "The device rejected the password",
        fix: "Enter the remote administration password set in Kiosk Satellite.",
      };
    case "rate_limited":
      return {
        title: "The device is refusing logins for now",
        fix: "Too many wrong passwords were tried. Wait a few minutes, then check the password.",
      };
    case "bad_response":
      return {
        title: "The device's answer was not understood",
        fix: "Check that the address points at Kiosk Satellite (port 2324 by default) and that the app is up to date.",
      };
    case "secret_unreadable":
      return {
        title: "The stored password cannot be read",
        fix: "Wakewright's secret key changed. Edit the device and enter its password again.",
      };
    case "name_taken":
      return { title: "That name is in use", fix: "Choose another name for this device." };
    case "rtsp_password_required":
      return { title: "Enter the RTSP password", fix: "It is stored encrypted." };
    default:
      return { title: "Something went wrong", fix: "Try again; the server log has details." };
  }
}

/** A SHA-256 fingerprint as Kiosk Satellite and browsers show it: AB:CD:… */
export function formatFingerprint(hex: string): string {
  return (hex.toUpperCase().match(/../g) ?? []).join(":");
}

/** The pre-wake buffer's state in words, for a device with it turned on. */
export function rtspStatusText(status: Device["rtspStatus"]): string {
  switch (status.state) {
    case "connected":
      return `Connected · ${Math.floor(status.bufferedSeconds)} s of audio held in memory`;
    case "connecting":
      return status.lastError
        ? `Reconnecting · last try: ${status.lastError.message}`
        : "Connecting…";
    case "paused":
      return "Paused with collection · nothing held";
    case "error":
      return `Not connected · ${status.lastError?.message ?? "unknown error"} Retrying.`;
    default:
      return "Off";
  }
}

/** The automatic stream reset in words, for a device with it turned on. */
export function streamResetText(
  reset: Device["streamReset"],
  time: (iso: string) => string,
): string {
  if (!reset) return "On · not needed yet";
  const at = time(reset.startedAt);
  if (reset.state === "restoring") return `Resetting the camera stream since ${at}`;
  if (reset.state === "watching") return `Reset ${at} · waiting for the stream`;
  switch (reset.outcome) {
    case "worked":
      return `On · last reset ${at}, the stream came back`;
    case "not_helped":
      return `On · last reset ${at} did not help · next one after ${time(reset.nextAllowedAt)} at the earliest`;
    case "not_switched":
      return `On · last try ${at}: the tablet did not switch streaming off · next one after ${time(reset.nextAllowedAt)} at the earliest`;
    default:
      return `On · last reset ${at}, result not known`;
  }
}

/** What went wrong with the RTSPS connection, and what to do about it. */
export function rtspAdviceFor(code: string): { title: string; fix: string } {
  switch (code) {
    case "tls_untrusted":
      return {
        title: "The tablet's certificate is not trusted",
        fix: "Kiosk Satellite uses a self-signed certificate. Check that the fingerprint below matches the one Kiosk Satellite shows for its certificate, then pin it.",
      };
    case "tls_pin_mismatch":
      return {
        title: "The certificate does not match the pinned fingerprint",
        fix: "The tablet's certificate changed, or something else answered at this address. Pin the new fingerprint only if Kiosk Satellite shows the same one.",
      };
    case "tls_failed":
      return {
        title: "No TLS connection",
        fix: "Turn on TLS for the camera stream in Kiosk Satellite: Wakewright connects only over rtsps://.",
      };
    case "auth_failed":
      return {
        title: "The tablet rejected the RTSP username or password",
        fix: "Enter the streaming username and password set for the camera stream in Kiosk Satellite.",
      };
    case "auth_unsupported":
      return {
        title: "The stream does not offer Digest authentication",
        fix: "Set a streaming username and password in Kiosk Satellite.",
      };
    case "no_audio":
      return {
        title: "The camera stream has no audio",
        fix: "Turn on audio for the camera stream in Kiosk Satellite.",
      };
    case "unsupported_audio":
      return {
        title: "The stream's audio is not what Wakewright reads",
        fix: "Wakewright reads 16 kHz mono AAC, as Kiosk Satellite sends it. Update Kiosk Satellite.",
      };
    case "unavailable":
      return {
        title: "The tablet's camera stream could not start",
        fix: "Check the camera in Kiosk Satellite. Wakewright keeps trying.",
      };
    case "not_found":
      return {
        title: "No camera stream at this address",
        fix: "Turn on the camera stream (RTSP) in Kiosk Satellite and check the port.",
      };
    case "rtsp_password_required":
      return { title: "Enter the RTSP password", fix: "It is stored encrypted." };
    default:
      return adviceFor(code);
  }
}
