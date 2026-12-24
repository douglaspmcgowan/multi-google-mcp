# Large Drive transfers

Use the single `drive_transfer` tool for remote sessions that need large files or ZIP extraction.

- `operation: "unzip"` downloads a binary ZIP on the connector host and extracts its directory tree into a newly created Drive folder. Set `file_id` and optional `parent_id`. The archive is fully checked before Drive writes: entries must stay beneath the new folder, archives are capped at 10,000 entries and 20 GiB unpacked, and encrypted or multi-disk ZIPs are refused.
- `operation: "download_link"` returns a capability URL for one binary Drive file. It is single-use, expires after `ttl_minutes` (1–30, default 30), and streams the file through the connector host. The route does not change Drive permissions. Google-native files still use `drive_export`.
- `operation: "begin_upload"` starts a Google resumable upload for one new file. Provide `name`, `mime_type`, exact `size`, and optional `parent_id`; send the bytes to the returned session URI with Google's resumable upload protocol. The URI is a bearer capability limited to that one new file and the declared type and size.

Do not store or log download URLs or upload session URIs. Existing `drive_download` and `drive_upload` remain useful for local-server paths and inline files up to 10 MB.
