// Casting: a layer over the native Cast module (ext/ntv-player, DLNA). Searching for devices, casting and control all happen on native background threads and this only polls snapshots:
// the device list every 0.5 seconds while searching and the state every second while casting (while a page is watching).
// The native functions are synchronous while the stand-ins of the headless tests return Promises, and both are accepted.
import { signal, untracked } from "nsh";
import { Cast, type CastDevices, type CastRequest, type CastStatus } from "ntv-player";
import { errorMessage } from "../lib/error";

const IDLE: CastStatus = {
  state: "idle",
  device: "",
  deviceName: "",
  position: 0,
  duration: 0,
  volume: -1,
  speed: 1,
  supportedSpeeds: [1],
  subtitle: -1,
  error: null,
};

const devices = signal<CastDevices>({ searching: false, devices: [], error: null });
const status = signal<CastStatus>(IDLE);
let watchers = 0;
let deviceTimer: ReturnType<typeof setTimeout> | undefined;
let statusTimer: ReturnType<typeof setTimeout> | undefined;

export const castDevices = () => devices();
export const castStatus = () => status();

/** Starts searching for devices (about 4 seconds) and refreshes the list while it runs. */
export const searchDevices = () => {
  void Promise.resolve(Cast.discover()).then(pollDevices);
};

const sameDevices = (a: CastDevices, b: CastDevices) =>
  a.searching === b.searching &&
  a.error === b.error &&
  a.devices.length === b.devices.length &&
  a.devices.every((d, i) => d.id === b.devices[i].id && d.name === b.devices[i].name);

const sameSpeeds = (a: readonly number[], b: readonly number[]) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

const sameStatus = (a: CastStatus, b: CastStatus) =>
  a.state === b.state &&
  a.device === b.device &&
  a.deviceName === b.deviceName &&
  a.position === b.position &&
  a.duration === b.duration &&
  a.volume === b.volume &&
  a.speed === b.speed &&
  a.subtitle === b.subtitle &&
  sameSpeeds(a.supportedSpeeds, b.supportedSpeeds) &&
  a.error === b.error;

function normalizeStatus(raw: CastStatus): CastStatus {
  const speeds = Array.isArray(raw.supportedSpeeds) && raw.supportedSpeeds.length > 0 ? raw.supportedSpeeds : [1];
  const speed = typeof raw.speed === "number" && Number.isFinite(raw.speed) && raw.speed > 0 ? raw.speed : 1;
  const subtitle = typeof raw.subtitle === "number" && Number.isInteger(raw.subtitle) ? raw.subtitle : -1;
  return { ...raw, speed, supportedSpeeds: speeds, subtitle };
}

function pollDevices() {
  clearTimeout(deviceTimer);
  void Promise.resolve(Cast.devices())
    .then((d) => {
      if (!sameDevices(untracked(devices), d)) devices.set(d);
      if (d.searching) deviceTimer = setTimeout(pollDevices, 500);
    })
    .catch(() => {});
}

/**
 * Casts one episode, with the result read from castStatus(). An impossible cast (an ISO, a DASH needing a relay, a device gone, no LAN address found and so on) does not throw but
 * records the error state with the reason in error for the casting layer to show (every caller is a `void startCast(...)`, so a thrown reason would go unseen).
 */
export async function startCast(request: CastRequest) {
  try {
    await Promise.resolve(Cast.start(request));
  } catch (e) {
    clearTimeout(statusTimer);
    const deviceName = untracked(devices).devices.find((d) => d.id === request.device)?.name ?? "";
    status.set({ ...IDLE, state: "error", device: request.device, deviceName, error: errorMessage(e) });
    return;
  }
  status.set({
    ...IDLE,
    state: "connecting",
    device: request.device,
    speed: request.speed ?? 1,
    subtitle: request.subtitle ?? -1,
  });
  pollStatus();
}

export const castPlay = () => void Cast.play();
export const castPause = () => void Cast.pause();

export function castSeek(seconds: number) {
  void Cast.seek(seconds);
  status.set({ ...untracked(status), position: seconds });
}

export function castVolume(volume: number) {
  void Cast.volume(volume);
  status.set({ ...untracked(status), volume });
}

export function castSpeed(rate: number) {
  void Cast.setSpeed(rate);
  status.set({ ...untracked(status), speed: rate });
}

export function castSubtitle(index: number) {
  void Cast.setSubtitle(index);
  status.set({ ...untracked(status), subtitle: index });
}

export function stopCast() {
  void Cast.stop();
  clearTimeout(statusTimer);
  status.set(IDLE);
}

/** Starts polling the casting state when a page mounts, returning the stop function. */
export function watchCast(): () => void {
  watchers += 1;
  if (watchers === 1) pollStatus();
  return () => {
    watchers -= 1;
    if (watchers === 0) clearTimeout(statusTimer);
  };
}

function pollStatus() {
  clearTimeout(statusTimer);
  void Promise.resolve(Cast.status())
    .then((raw) => {
      if (watchers === 0) return;
      const s = normalizeStatus(raw);
      if (!sameStatus(untracked(status), s)) status.set(s);
      if (watchers > 0 && s.state !== "idle") statusTimer = setTimeout(pollStatus, 1000);
    })
    .catch(() => {});
}
