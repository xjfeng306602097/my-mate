const MAX_DEBUG_TEXT = 800;

function boundedText(value, limit = MAX_DEBUG_TEXT) {
  return String(value || "")
    .replace(/(authorization|cookie|set-cookie|api[-_ ]?key|token|password|secret)(\s*[:=]\s*)[^\r\n]*/giu, "$1$2[redacted]")
    .slice(0, limit);
}

function sanitizedUrl(value) {
  try {
    const parsed = new URL(String(value || ""));
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.href;
  } catch {
    return "";
  }
}

module.exports = { MAX_DEBUG_TEXT, boundedText, sanitizedUrl };
