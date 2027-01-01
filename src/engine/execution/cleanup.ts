/**
 * What runs have started and not yet removed. A run cleans up after itself; this is
 * for the run that Ctrl-C or a cancelled CI job stops before it gets that far.
 */

/** Process groups, which must be gone before the directories they write to. */
export const liveServices = new Set<{ stop(): Promise<void>; kill(): void }>();
/** Removes a worktree or a temporary directory. */
export const liveDirs = new Set<() => Promise<void>>();

const EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
/** npm and tsx pass on the same Ctrl-C that the terminal already sent to this process. */
const SAME_SIGNAL_MS = 500;

let interruptedAt = 0;
let installed = false;

/** Never resolves once the process is being stopped, so that a run starts nothing new and reports nothing. */
export async function haltIfInterrupted(): Promise<void> {
  if (interruptedAt) await new Promise(() => {});
}

/** For entry points only. The first signal cleans up and then exits; a second one kills the services and exits at once. */
export function cleanUpOnSignal(): void {
  if (installed) return;
  installed = true;
  for (const [signal, code] of Object.entries(EXIT_CODES)) process.on(signal, () => void onSignal(signal, code));
}

async function onSignal(signal: string, code: number): Promise<void> {
  if (interruptedAt) {
    if (Date.now() - interruptedAt < SAME_SIGNAL_MS) return;
    liveServices.forEach((s) => s.kill());
    process.exit(code);
  }
  interruptedAt = Date.now();
  console.error(`${signal} received: stopping the services and removing temporary files.`);
  await Promise.allSettled([...liveServices].map((s) => s.stop()));
  await Promise.allSettled([...liveDirs].map((remove) => remove()));
  process.exit(code);
}
