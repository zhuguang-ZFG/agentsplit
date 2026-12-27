let sink = null;

/** Register the automation service as the consumer of proactive host events. */
export function setProactiveEventSink(fn) {
  sink = typeof fn === 'function' ? fn : null;
}

/** Best-effort emission from host hooks (verify failures, remote jobs, probes). */
export async function emitProactiveEvent(event) {
  if (!sink || !event || typeof event !== 'object') return { emitted: false };
  try {
    return await sink(event);
  } catch {
    return { emitted: false };
  }
}
