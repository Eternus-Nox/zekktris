#!/bin/sh
# Makes an archive of a folder and says in Zekktris how it went.
#   ZEKKTRIS_WEBHOOK=… sh backup-finished.sh /folder/to/save /place/for/archives
set -u

say() {
  curl --silent --show-error --fail --retry 3 --output /dev/null \
    --header 'Content-Type: application/json' \
    --data "{\"username\": \"Backup\", \"content\": \"$1\"}" \
    "$ZEKKTRIS_WEBHOOK"
}

archive="$2/backup-$(date +%Y-%m-%d).tar.gz"
if tar -czf "$archive" -C "$1" .; then
  say "The backup is done: $(du -h "$archive" | cut -f1)."
else
  say "**The backup failed.** Please look at the server."
  exit 1
fi
