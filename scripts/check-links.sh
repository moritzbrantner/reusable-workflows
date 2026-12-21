#!/usr/bin/env bash
# Crawl the built site in dist/ for broken local links, assets and fragments.
# linkinator serves the directory itself; external hosts are skipped because the check is about
# this site's own pages.
set -euo pipefail

bunx linkinator@7.6.1 dist --recurse --check-fragments \
  --retry-errors --retry-errors-count 2 --timeout 15000 \
  --skip "^mailto:" --skip "^tel:" --skip "^javascript:" --skip "^data:" \
  --skip "^https?://(?!(127\\.0\\.0\\.1|localhost)(:[0-9]+)?(/|$))"
