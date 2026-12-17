// The shell snippet handed to API and MCP clients to send a file to a chunked upload
// (src/lib/local-uploads.ts). Pure so it can be unit-tested and shown in the docs.
//
// It asks the server how much it already has first, so re-running it after a dropped
// connection resumes instead of starting over, and it reads each chunk with tail/head
// (both seek on a regular file, so a 20 GB video isn't re-read per chunk).

/** POSIX-shell single-quoting. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function uploadCurlScript(opts: { uploadUrl: string; uploadToken: string; filePath?: string; chunkBytes: number }): string {
  const file = opts.filePath ? shellQuote(opts.filePath) : "'/path/to/file'";
  return [
    `FILE=${file}`,
    `URL=${shellQuote(opts.uploadUrl)}`,
    `TOKEN=${shellQuote(opts.uploadToken)}`,
    `CHUNK=${opts.chunkBytes}  # lower it (e.g. 1048576) if a proxy answers 413`,
    `SIZE=$(wc -c < "$FILE" | tr -d ' ')`,
    `OFF=$(curl -sf -H "Authorization: Bearer $TOKEN" "$URL" | sed -n 's/.*"received":\\([0-9]*\\).*/\\1/p')`,
    `OFF=\${OFF:-0}`,
    `while [ "$OFF" -lt "$SIZE" ]; do`,
    `  tail -c +$((OFF + 1)) "$FILE" | head -c "$CHUNK" | curl -sf -X PUT -H "Authorization: Bearer $TOKEN" \\`,
    `    -H "Content-Type: application/octet-stream" --data-binary @- "$URL?offset=$OFF" > /dev/null \\`,
    `    || { echo "Upload failed at byte $OFF; re-run to resume." >&2; exit 1; }`,
    `  OFF=$((OFF + CHUNK)); [ "$OFF" -gt "$SIZE" ] && OFF=$SIZE`,
    `done`,
    `echo "Uploaded $SIZE bytes."`,
  ].join("\n");
}

/**
 * One script that sends several files, each to its own upload (MCP upload_files). Same
 * resumable loop as uploadCurlScript, as a function; a file that fails doesn't stop the rest,
 * and re-running the whole script skips what already arrived and resumes the rest.
 */
export function bulkUploadCurlScript(opts: {
  items: { uploadUrl: string; uploadToken: string; filePath: string; size: number }[];
  chunkBytes: number;
}): string {
  return [
    `CHUNK=${opts.chunkBytes}  # lower it (e.g. 1048576) if a proxy answers 413`,
    `FAILED=0`,
    `up() {  # up FILE URL TOKEN DECLARED_SIZE`,
    `  FILE=$1; URL=$2; TOKEN=$3`,
    `  [ -f "$FILE" ] || { echo "Missing: $FILE" >&2; FAILED=$((FAILED + 1)); return; }`,
    `  SIZE=$(wc -c < "$FILE" | tr -d ' ')`,
    `  [ "$SIZE" = "$4" ] || { echo "Size changed ($SIZE, expected $4): $FILE" >&2; FAILED=$((FAILED + 1)); return; }`,
    // 404: the upload is gone because it already finished and was filed into Files.
    `  RESP=$(curl -s -w ' HTTP%{http_code}' -H "Authorization: Bearer $TOKEN" "$URL")`,
    `  case "$RESP" in *HTTP404) echo "Already in Files: $FILE"; return;; esac`,
    `  OFF=$(printf '%s' "$RESP" | sed -n 's/.*"received":\\([0-9]*\\).*/\\1/p')`,
    `  OFF=\${OFF:-0}`,
    `  while [ "$OFF" -lt "$SIZE" ]; do`,
    `    tail -c +$((OFF + 1)) "$FILE" | head -c "$CHUNK" | curl -sf -X PUT -H "Authorization: Bearer $TOKEN" \\`,
    `      -H "Content-Type: application/octet-stream" --data-binary @- "$URL?offset=$OFF" > /dev/null \\`,
    `      || { echo "Failed at byte $OFF: $FILE" >&2; FAILED=$((FAILED + 1)); return; }`,
    `    OFF=$((OFF + CHUNK)); [ "$OFF" -gt "$SIZE" ] && OFF=$SIZE`,
    `  done`,
    `  echo "Uploaded $FILE ($SIZE bytes)"`,
    `}`,
    ...opts.items.map((i) => `up ${shellQuote(i.filePath)} ${shellQuote(i.uploadUrl)} ${shellQuote(i.uploadToken)} ${i.size}`),
    `[ "$FAILED" -eq 0 ] && echo "All ${opts.items.length} file(s) uploaded." || { echo "$FAILED file(s) failed; re-run this script to resume them." >&2; exit 1; }`,
  ].join("\n");
}
