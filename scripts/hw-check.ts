import { homeDir } from "@fragua/core";
import { CATALOG, LlamaSupervisor, buildReport, detectHardware } from "@fragua/runtime";

const GiB = 1024 ** 3;
const home = homeDir();
const supervisor = new LlamaSupervisor({ home });
const profile = await detectHardware({ binaryPath: supervisor.resolveBinary(), home });
const report = buildReport(profile, CATALOG);

console.log(`Equipo: ${profile.cpu.model} · ${profile.cpu.cores} hilos · ${(profile.ramTotalBytes / GiB).toFixed(0)} GB RAM`);
if (profile.diskFreeBytes) {
  console.log(`Disco libre: ${(profile.diskFreeBytes / GiB).toFixed(0)} GB`);
}
if (profile.gpus.length) {
  for (const gpu of profile.gpus) {
    console.log(
      `GPU ${gpu.backend}: ${gpu.name} · ${(gpu.totalBytes / GiB).toFixed(1)} GB VRAM ` +
        `(${(gpu.freeBytes / GiB).toFixed(1)} GB libres)`,
    );
  }
} else {
  console.log("GPU: ninguna detectada");
}
for (const note of profile.notes) console.log(`Nota: ${note}`);

console.log(`\n${report.headline}\n`);
for (const fit of report.fits) {
  const tag =
    fit.vram === "full"
      ? "cabe en VRAM"
      : fit.vram === "partial"
        ? `VRAM hasta ~${Math.round(fit.maxContext / 1024)}k ctx`
        : fit.cpuOk
          ? "solo CPU (lento)"
          : "no cabe";
  console.log(
    `${fit.label.padEnd(32)} ${(fit.sizeBytes / GiB).toFixed(1).padStart(5)} GB  ${tag}`,
  );
}
