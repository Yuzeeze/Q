// Single-flight guard for save buttons: suppresses duplicate clicks while a
// write is in flight, always releases busy (even on rejection), and surfaces
// failures instead of leaving a stale success notice.
export async function runSingleFlight(options: {
  busy: boolean;
  setBusy: (busy: boolean) => void;
  operation: () => Promise<boolean>;
  pending?: () => void;
  success: () => void;
  failure: () => void;
  rejected?: (error: unknown) => void;
}): Promise<void> {
  if (options.busy) return;
  options.setBusy(true);
  options.pending?.();
  try {
    if (await options.operation()) options.success();
    else options.failure();
  } catch (error) {
    if (options.rejected) options.rejected(error);
    else options.failure();
  } finally {
    options.setBusy(false);
  }
}