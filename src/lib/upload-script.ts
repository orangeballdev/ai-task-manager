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
