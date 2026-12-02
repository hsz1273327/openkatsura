import { describe, expect, it } from "vitest";
import {
  effectiveComputerUseSettings,
  isComputerUsePlatformSupported,
  selectedComputerProviderId,
} from "../core/computer-use/platform-support.ts";

const baseSettings = {
  enabled: true,
  provider_by_platform: {
    darwin: "macos:cua",
    win32: "windows:uia",
    linux: "linux:atspi",
  },
  allow_windows_input_injection: false,
  allow_linux_input_injection: false,
  linux_input_prompted: false,
  linux_portal_restore_token: null,
  app_approvals: [],
};

describe("Computer Use platform support", () => {
  it("supports macOS, Windows, and Linux and excludes unsupported platforms", () => {
    expect(isComputerUsePlatformSupported("darwin")).toBe(true);
    expect(isComputerUsePlatformSupported("win32")).toBe(true);
    expect(isComputerUsePlatformSupported("linux")).toBe(true);
    expect(isComputerUsePlatformSupported("freebsd")).toBe(false);
  });

  it("preserves Linux Computer Use settings and selects linux:atspi", () => {
    const effective = effectiveComputerUseSettings(baseSettings, { platform: "linux" });

    expect(effective.enabled).toBe(true);
    expect(effective.provider_by_platform.linux).toBe("linux:atspi");
    expect(selectedComputerProviderId(effective, { platform: "linux" })).toBe("linux:atspi");
  });

  it("forces unsupported platforms to disabled without mutating stored provider choices", () => {
    const effective = effectiveComputerUseSettings(baseSettings, { platform: "freebsd" as NodeJS.Platform });

    expect(effective.enabled).toBe(false);
    expect(effective.provider_by_platform.linux).toBe("linux:atspi");
    expect(baseSettings.enabled).toBe(true);
    expect(selectedComputerProviderId(effective, { platform: "freebsd" as NodeJS.Platform })).toBeNull();
  });
});
