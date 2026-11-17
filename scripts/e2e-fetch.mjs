// A reset while reading loopback state must not replay a mutation or restart a
// workflow. One retry uses the caller's original deadline and the same GET.
export async function fetchE2E(input, init, onRetry = () => {}, fetchImpl = fetch) {
  try {
    return await fetchImpl(input, init);
  } catch (error) {
    let cause = error;
    let code;
    for (let depth = 0; cause && depth < 6; depth += 1, cause = cause.cause) {
      if (["ECONNRESET", "UND_ERR_SOCKET"].includes(cause.code)) { code = cause.code; break; }
    }
    if (init.method !== "GET" || init.signal?.aborted || !code) throw error;
    onRetry(code);
    return fetchImpl(input, init);
  }
}
