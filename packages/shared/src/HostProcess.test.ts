import { expect, it, vi } from "vite-plus/test";
import { LinuxLibc } from "./HostProcess.ts";

it.each(["win32", "darwin"])("does not inspect a Node report for Linux libc on %s", (platform) => {
  using report = vi.spyOn(process.report, "getReport").mockImplementation(() => {
    throw new Error("Unexpected Node diagnostic report");
  });
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: platform });
  try {
    LinuxLibc.defaultValue();
    expect(report).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(process, "platform", originalPlatform);
  }
});
