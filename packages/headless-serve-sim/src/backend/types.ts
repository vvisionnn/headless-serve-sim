import type { DeviceKind } from "../device";

export interface AppInfo {
  bundleId: string;
  name: string;
  version?: string;
}

export interface CrashReport {
  name: string;
  date?: string;
  size?: number;
}

export interface LaunchOptions {
  args?: readonly string[];
  env?: Readonly<Record<string, string>>;
}

export type Appearance = "light" | "dark";

export type Orientation =
  | "portrait"
  | "portrait_upside_down"
  | "landscape_left"
  | "landscape_right";

export interface AccessibilityOptions {
  /** Dynamic Type size: xs…xxxl, or am…axxxl for the accessibility sizes. */
  textSize?: string;
  voiceOver?: boolean;
}

/**
 * Device management that differs between a simulator (`simctl`) and a
 * physical device (`devicectl`). Streaming, touch, buttons and the
 * accessibility tree go through the device's helper instead, the same way
 * for both.
 */
export interface DeviceBackend {
  readonly udid: string;
  readonly kind: DeviceKind;
  screenshot(destination: string): Promise<void>;
  listApps(): Promise<AppInfo[]>;
  /** Launches the app, replacing a running instance. */
  launchApp(bundleId: string, options?: LaunchOptions): Promise<void>;
  terminateApp(bundleId: string): Promise<void>;
  installApp(path: string): Promise<void>;
  uninstallApp(bundleId: string): Promise<void>;
  openUrl(url: string): Promise<void>;
  setAppearance(appearance: Appearance): Promise<void>;
  setAccessibility(options: AccessibilityOptions): Promise<void>;
  setLocation(latitude: number, longitude: number): Promise<void>;
  clearLocation(): Promise<void>;
  getClipboard(): Promise<string>;
  setClipboard(text: string): Promise<void>;
  listCrashes(): Promise<CrashReport[]>;
  /** Copies a crash report to `destination`. */
  getCrash(name: string, destination: string): Promise<void>;
  /** Copies the app's data container into the `destination` directory. */
  downloadAppContainer(bundleId: string, destination: string): Promise<void>;
  /** The installed app a process belongs to, when the backend can tell. */
  appForProcess?(pid: number): Promise<AppInfo | null>;
}
