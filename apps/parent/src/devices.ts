import type { Database } from "bun:sqlite";
import { KEY_VERSION, type SecretBox } from "./crypto.ts";
import {
  type DeviceRow,
  deleteUnusedSecrets,
  getSecret,
  insertDevice,
  insertSecret,
  forgetRtspCredentials,
  removeDevice,
  setDeviceRtsp,
  updateDevice,
} from "./db/devices.ts";
import { kioskSource } from "./kiosk/source.ts";
import {
  type ConnectOptions,
  type ReportedState,
  type Source,
  type SourceConnection,
  SourceError,
} from "./source.ts";

// Device management shared by the API and the collector: the registered
// sources, encrypted passwords, and connecting to a device.

// biome-ignore lint/suspicious/noExplicitAny: each source has its own config type
export const sources: Record<string, Source<any>> = { [kioskSource.id]: kioskSource };

/** The pre-wake ring's settings as the API takes them (ADR 0022). */
export interface RtspSettingsInput {
  enabled: boolean;
  port: number;
  username: string;
  /** Leave out to keep the stored password. */
  password?: string;
  preRollSeconds: number;
  tlsFingerprintSha256: string | null;
  /** Leave out to keep the stored choice; a new address or port turns it off. */
  contextRecordings?: boolean;
  /** Leave out to keep the stored choice; a new address or port turns it off. */
  autoReset?: boolean;
}

type SecretKind = "device_password" | "rtsp_password";

export interface ConnectionReport {
  state: ReportedState;
  /** Clips the device holds right now. */
  clips: number;
}

export class Devices {
  constructor(
    private readonly db: Database,
    private readonly box: SecretBox,
    readonly connectOptions: ConnectOptions,
  ) {}

  async create(d: { name: string; source: string; config: unknown; password: string }) {
    const id = Bun.randomUUIDv7();
    const at = new Date().toISOString();
    const secretId = await this.storePassword("device_password", d.password, at);
    insertDevice(this.db, {
      id,
      name: d.name,
      source: d.source,
      configJson: JSON.stringify(d.config),
      secretId,
      at,
    });
    return id;
  }

  /**
   * Saves edited settings. `blocked` is asked last, with nothing awaited
   * between it and the save; if it says yes, nothing is saved.
   */
  async update(
    device: DeviceRow,
    d: { name: string; config: unknown; password: string | undefined },
    blocked: () => boolean = () => false,
  ): Promise<boolean> {
    const at = new Date().toISOString();
    const configJson = JSON.stringify(d.config);
    const secretId =
      d.password === undefined ? null : await this.storePassword("device_password", d.password, at);
    if (blocked()) {
      deleteUnusedSecrets(this.db);
      return false;
    }
    updateDevice(this.db, device.id, {
      name: d.name,
      configJson,
      secretId,
      at,
      reset: configJson !== device.config_json,
    });
    deleteUnusedSecrets(this.db);
    return true;
  }

  remove(device: DeviceRow): void {
    removeDevice(this.db, device.id, new Date().toISOString());
    deleteUnusedSecrets(this.db);
  }

  /** The device's password; throws SecretUnreadable if the key changed. */
  async password(device: DeviceRow): Promise<string> {
    const sealed = device.secret_id ? getSecret(this.db, device.secret_id) : null;
    if (!device.secret_id || !sealed) throw new Error(`Device ${device.id} has no password`);
    return this.box.open(sealed, secretContext(device.secret_id, "device_password"));
  }

  /**
   * After the device's host changed: turns the ring off and forgets its
   * password and pinned certificate, which belonged to the old host.
   */
  forgetRtspCredentials(device: DeviceRow): void {
    forgetRtspCredentials(this.db, device.id, new Date().toISOString());
    deleteUnusedSecrets(this.db);
  }

  /** The camera stream's password; throws SecretUnreadable if the key changed. */
  async rtspPassword(device: DeviceRow): Promise<string> {
    const id = device.rtsp_secret_id;
    const sealed = id ? getSecret(this.db, id) : null;
    if (!id || !sealed) throw new Error(`Device ${device.id} has no RTSP password`);
    return this.box.open(sealed, secretContext(id, "rtsp_password"));
  }

  /**
   * Saves the pre-wake ring settings, or with null forgets them and the
   * password. The caller has checked that an enabled ring has a password.
   */
  async setRtsp(device: DeviceRow, rtsp: RtspSettingsInput | null): Promise<void> {
    const at = new Date().toISOString();
    if (rtsp === null) {
      setDeviceRtsp(this.db, device.id, null, at);
    } else {
      const secretId =
        rtsp.password === undefined
          ? null
          : await this.storePassword("rtsp_password", rtsp.password, at);
      setDeviceRtsp(
        this.db,
        device.id,
        {
          enabled: rtsp.enabled,
          port: rtsp.port,
          username: rtsp.username,
          preRollSeconds: rtsp.preRollSeconds,
          tlsSha256: rtsp.tlsFingerprintSha256,
          context: rtsp.contextRecordings ?? null,
          autoReset: rtsp.autoReset ?? null,
          secretId,
        },
        at,
      );
    }
    deleteUnusedSecrets(this.db);
  }

  connect(source: string, config: unknown, password: string): SourceConnection {
    const impl = sources[source];
    if (!impl) throw new Error(`Unknown source ${source}`);
    return impl.connect({ config, password }, this.connectOptions);
  }

  /** Logs in, reads the device's state and lists its clips. Writes nothing. */
  async test(source: string, config: unknown, password: string): Promise<ConnectionReport> {
    const connection = this.connect(source, config, password);
    const state = await connection.readState();
    const poll = await connection.poll(null);
    return {
      state: { ...state, diagnosticsEnabled: poll.diagnosticsEnabled },
      clips: poll.entries.length,
    };
  }

  private async storePassword(kind: SecretKind, password: string, at: string): Promise<string> {
    const id = Bun.randomUUIDv7();
    insertSecret(this.db, {
      id,
      kind,
      ciphertext: await this.box.seal(password, secretContext(id, kind)),
      keyVersion: KEY_VERSION,
      at,
    });
    return id;
  }
}

function secretContext(secretId: string, kind: SecretKind): string {
  return `wakewright/secret/${secretId}/${kind}`;
}

export function describeError(error: unknown): { code: string; message: string } {
  if (error instanceof SourceError) return { code: error.code, message: error.message };
  if (error instanceof Error && error.name === "SecretUnreadable") {
    return { code: "secret_unreadable", message: error.message };
  }
  return { code: "internal", message: (error as Error)?.message ?? String(error) };
}
