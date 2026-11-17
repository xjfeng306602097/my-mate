/** Keep the first character responsive, then batch persistence without losing event order. */
export function createConversationDeltaBuffer(publish: (text: string) => void) {
  let pending = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let first = true;
  let failure: unknown;
  const metrics = { chunks: 0, writes: 0, characters: 0, persistence_ms: 0 };
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (failure) throw failure;
    if (!pending) return;
    const text = pending;
    pending = "";
    const started = performance.now();
    try { publish(text); metrics.writes++; }
    catch (error) { failure = error; throw error; }
    finally { metrics.persistence_ms += performance.now() - started; }
  };
  return {
    metrics,
    push(text: string) {
      if (failure) throw failure;
      if (!text) return;
      metrics.chunks++;
      metrics.characters += text.length;
      pending += text;
      if (first || pending.length >= 256) { first = false; flush(); }
      else if (!timer) {
        timer = setTimeout(() => { try { flush(); } catch (error) { failure = error; } }, 50);
        timer.unref?.();
      }
    },
    flush,
    dispose() { clearTimeout(timer); timer = undefined; pending = ""; },
  };
}
