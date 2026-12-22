# Public demo snapshot

The owner approved publishing this previously public chat capture on 23 November 2026. This exception covers this snapshot only. It does not permit publishing future chats, private messages, keys or configuration.

The seed contains 20 web-feed and 50 rendered group records, with overlap intentionally retained. Sender labels are unverified display text. Group timestamps retain their displayed ISO form. Feed times have no date and may reflect the old UTC display rather than WIB.

The raw public feed/catalog JSON, the manifest and both captured group HTML pages are included, each hash and source recorded in the manifest. This is not a native backup.

The readable copy is in `chats/`: `index.json` lists both conversations with their record counts and time ranges, `web-feed.json` holds the 20 web-feed records and `native-group.json` the 50 group-page records, each in the order its source rendered them, with the captured display labels and times kept verbatim. Nothing was deduplicated, because the two views overlap: 70 records are not 70 distinct messages. Web-feed times carry no date, so none is claimed for them. Saved from the hosted page https://files.instinct.com/mtn5sabjyhrk-naung-saved-public-chats on 23 November 2026, 06:17 WIB, before that page was deleted.

Set NAUNG_BUNDLED_HISTORY=1 for the explicitly approved disposable deployment. If no NAUNG_DATA_DIR is set, the launcher uses /tmp/naung-ephemeral. Remove old disk-specific native paths before enabling this mode. Without the flag, the snapshot is not imported. A separate private seed path and bundled mode cannot be combined.

Import is atomic and one-time per runtime state directory, refuses existing app state, and never calls messaging/AI/shop-command/payment APIs. /history renders escaped historical quotes, separate from the live feed and AI context. Catalog stock is only a new opening balance: orders, reservations, payment and dedup journals are not restored.

An ephemeral replacement loses all subsequent state on pod replacement. A new empty runtime re-imports only this fixed snapshot, resets the shop to these opening balances and creates new native identities/group. This is not ongoing backup or durable stock accounting.

The rolling export of the current public data lives in `archive/live/`. It has a different basis: it is refreshed daily from the running service rather than captured once, and it is not covered by the exception above.
