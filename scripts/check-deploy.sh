#!/bin/bash
#
# Nightly gate for .github/workflows/auto-deploy.yml (cron "0 0 * * *"): publish
# to gh-pages only when ethereum-lists/chains received a commit on master within
# the last 24 hours. The `deploy` job runs under
# `if: needs.check.outputs.deploy == 'true'`, so everything this script does is
# expressed through the single `deploy` line it appends to $GITHUB_OUTPUT.
#
# Every failure path below deliberately ends in `deploy=false` rather than a
# non-zero exit: a transient GitHub API problem must not turn the scheduled run
# red, and skipping one night's deploy is harmless because the next run picks the
# change up again. The difference from the previous version is that each of those
# paths now says on stderr why it gave up, so a gate that has been stuck for days
# is visible in the step log instead of looking like "upstream was simply quiet".
set -euo pipefail

readonly COMMIT_API_URL="https://api.github.com/repos/ethereum-lists/chains/commits/master"

# Written to only through this helper so that the "no deploy" answer cannot be
# forgotten on a path that bails out early.
set_output() {
  echo "deploy=$1" >>"$GITHUB_OUTPUT"
}

# With `set -u` an unset GITHUB_OUTPUT would abort at the first redirection with
# only "unbound variable" to go on. The previous version got as far as
# `>> ""` and failed with bash's "ambiguous redirect", which is no clearer; the
# exit status for a local run is unchanged (1), the message is not.
if [ -z "${GITHUB_OUTPUT:-}" ]; then
  echo "check-deploy: GITHUB_OUTPUT is not set." >&2
  echo "check-deploy: this script only runs inside a GitHub Actions step." >&2
  exit 1
fi

# -f turns an HTTP error into a curl failure. Without it, curl exits 0 and hands
# the API's error document (for example the rate-limit
# `{"message":"API rate limit exceeded for ...","documentation_url":"..."}`) to
# jq, which cannot index it and exits without writing to stdout. The old
# `[ $shouldDeploy -eq 0 ]` then expanded to `[ -eq 0 ]`, bash reported
# "-eq: unary operator expected", and -- with no `set -e` and no quoting -- the
# else branch quietly emitted deploy=false while the step stayed green.
#
# -S keeps the error text visible even though -s silences the progress meter.
# --retry covers a timeout or a 5xx; a 403 rate limit is not retried here on
# purpose, because the limit resets on a scale of an hour, far longer than any
# delay that belongs in a build step.
if ! response=$(curl -fsS --retry 3 --retry-delay 5 --max-time 30 "$COMMIT_API_URL"); then
  echo "check-deploy: could not fetch $COMMIT_API_URL (curl failed)." >&2
  echo "check-deploy: skipping the deploy for this run." >&2
  set_output false
  exit 0
fi

# Days since the last commit on master, truncated -- unchanged from the previous
# version, still the value the comparison below expects.
if ! days_since_last_commit=$(
  jq -r '((now - (.commit.author.date | fromdateiso8601)) / (60 * 60 * 24) | trunc)' <<<"$response"
); then
  echo "check-deploy: could not read .commit.author.date from the API response." >&2
  echo "check-deploy: skipping the deploy for this run." >&2
  set_output false
  exit 0
fi

# jq exits 0 and prints "null" for a document that parses but lacks the field, so
# a successful jq run is not on its own enough to hand the value to `-eq`. The
# pattern allows a leading "-" so that a commit timestamped in the future (clock
# skew on the committer's machine) still reaches the comparison and is answered
# exactly as before -- "-0" compares equal to 0 and deploys, "-1" does not --
# instead of being diverted into the "unexpected value" path above.
if [[ ! $days_since_last_commit =~ ^-?[0-9]+$ ]]; then
  echo "check-deploy: expected an integer number of days, got '$days_since_last_commit'." >&2
  echo "check-deploy: skipping the deploy for this run." >&2
  set_output false
  exit 0
fi

# Quoted, unlike before: with an empty or multi-word value the unquoted form was
# a syntax error inside `[` rather than a false comparison.
if [ "$days_since_last_commit" -eq 0 ]; then
  deploy=true
else
  deploy=false
fi

echo "check-deploy: last upstream commit was ${days_since_last_commit} day(s) ago -> deploy=${deploy}" >&2
set_output "$deploy"
