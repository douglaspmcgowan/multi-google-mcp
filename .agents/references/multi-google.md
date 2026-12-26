# Tools

The connector offers `google_find`, `google_read`, `google_write` and `google_send_share_delete`; search with `google_find` to get an operation's name and schema, then run it with the tool it names. `drive_transfer` runs through `google_send_share_delete`.

# Large Drive transfers

Use the single `drive_transfer` tool for remote sessions that need large files or ZIP extraction.

- `operation: "unzip"` downloads a binary ZIP on the connector host and extracts its directory tree into a newly created Drive folder. Set `file_id` and optional `parent_id`. The archive is checked before Drive writes: compressed size is capped at 5 GiB, entries must stay beneath the new folder, entry count is capped at 10,000, implied folders at 10,000, path depth at 100, and unpacked size at 20 GiB. Encrypted and multi-disk ZIPs are refused; each extracted file passes its ZIP CRC check before Drive writes, and duplicate file or file/folder path conflicts are refused. Common image, video, audio, text, JSON, and PDF extensions receive matching MIME types; other extensions use `application/octet-stream`.
- `operation: "download_link"` returns a capability URL for one binary Drive file. It is single-use, expires after `ttl_minutes` (1–30, default 30), and streams the file through the connector host. The server keeps at most 10,000 active links per process. The route does not change Drive permissions. Google-native files still use `drive_export`.
- `operation: "begin_upload"` starts a Google resumable upload for one new file. Provide `name`, `mime_type`, exact `size`, and optional `parent_id`; send the bytes to the returned session URI with Google's resumable upload protocol. The URI is a bearer capability limited to that one new file and the declared type and size.

Do not store or log download URLs or upload session URIs. Existing `drive_download` and `drive_upload` remain useful for local-server paths and inline files up to 10 MB.
