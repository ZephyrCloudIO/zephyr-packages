# Zephyr Manifest ETag Polling

`zephyr-native-cache` uses the ETag of each remote's `zephyr-manifest.json` to tell whether the remote changed since the last update check.

## Flow

1. The Module Federation runtime plugin registers each remote's MF manifest URL, bundle URLs and bundle hashes during remote resolution. Registration makes no request.
2. An update check (`checkForUpdates()`, or the polling timer) requests the `zephyr-manifest.json` published next to the remote's MF manifest. Once it knows an ETag for the remote it sends it in `If-None-Match`.
3. The first check of a remote reads its MF manifest, keeps the bundle hashes with the ETag, pre-downloads the bundles missing from the cache and gives bundles loaded through the network fallback a baseline hash.
4. `304 Not Modified`, or `200 OK` with the same ETag, means the remote did not change. The check reuses the hashes it kept and does not request or parse the MF manifest.
5. `200 OK` with a different ETag means the remote changed. The check reads the MF manifest again and keeps the new hashes with the new ETag.
6. Every check runs the pre-download pass over the hashes it has, kept or new. A bundle already in the cache with that hash costs a local lookup. A download that failed, or a bundle removed by `clearCache()`, is downloaded on the next check.
7. A remote whose `zephyr-manifest.json` answers without an ETag (`404`, or no `ETag` header) has no validator: its MF manifest is read on every check and `zephyr-manifest.json` is not requested again in that JS session. A request that fails (offline, timeout) or answers with another error (`5xx`, `429`) also reads the MF manifest, and is tried again on the next check.

## Scope

This is remote-focused. Host app assets are not downloaded through native-cache; relative bundle paths continue through the existing fallback path.

The ETag is not used as a JS bundle checksum. Bundle hashes from the MF manifest remain the verification input when native-cache downloads and saves a bundle. The ETag only decides whether a check reads the remote's MF manifest again.

## Worker Requirements

Zephyr-hosted assets must expose `ETag`, allow `If-None-Match`, and return `304 Not Modified` when the client's validator matches the current asset hash. This lets a check avoid downloading the `zephyr-manifest.json` body when nothing changed.
