import { msg, mSource, type M } from "gt-i18n";
import type { ServerLowDiskSpace } from "@t3tools/contracts/server";

const GIGABYTE = 1024 ** 3;

function formatGigabytes(bytes: number): string {
  const gigabytes = bytes / GIGABYTE;
  return `${gigabytes < 10 ? gigabytes.toFixed(1) : Math.round(gigabytes)} GB`;
}

/** Shared wording for the low-disk warning so web and mobile say the same thing. */
export function describeLowDiskSpace(report: ServerLowDiskSpace, resolve: M = mSource): string {
  const percent = Math.max(0, Math.floor((report.availableBytes / report.totalBytes) * 100));
  return resolve(
    msg`${{ free: formatGigabytes(report.availableBytes) }} free (${{ percent }}%) on ${{ path: report.path }}. T3 Code stops working when the disk fills.`,
  );
}
