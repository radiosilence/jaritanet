# shellcheck shell=bash
# What the tasks that make an R2 bucket share. Source it from the repository's
# root, signed in to 1Password and Cloudflare as yourself.

say() { echo "→ $*" >&2; }
die() { echo "$*" >&2; exit 1; }
[ -z "${OP_SERVICE_ACCOUNT_TOKEN:-}" ] || die "OP_SERVICE_ACCOUNT_TOKEN is set: run this signed in to 1Password as yourself"
endpoint=$(sed -n 's#.*endpoint=\(https://[0-9a-f]\{32\}\.r2\.cloudflarestorage\.com\).*#\1#p' packages/infra/Pulumi.yaml)
CLOUDFLARE_ACCOUNT_ID=${endpoint:8:32}
export CLOUDFLARE_ACCOUNT_ID
pulumi=$(op item get pulumi --vault JARITANET --format json)
field() { jq -r --arg l "$1" 'first(.fields[] | select(.label == $l)).value // ""' <<<"$pulumi"; }

# make_bucket BUCKET makes it unless it is there.
#
# Each listing is assigned before it is tested, so that `set -e` sees it fail.
# Read as "nothing there", a failure would make a second key or token.
make_bucket() {
  local bucket=$1 buckets
  buckets=$(cf r2 buckets list)
  if ! jq -e --arg b "$bucket" '(.buckets? // .) | any(.[]; .name == $b)' <<<"$buckets" >/dev/null; then
    say "creating the $bucket bucket"
    cf r2 buckets create --name "$bucket" --location-hint weur >/dev/null
  fi
}

# token NAME PERMISSION BUCKET makes or rolls a token for the bucket's objects and
# prints its S3 credentials, which R2 derives from it: its id, and the SHA-256
# of its value.
tokens=$(cf accounts tokens list --per-page 50)
[ "$(jq length <<<"$tokens")" -lt 50 ] || die "the account has 50 tokens or more, which this does not page through"
id_of() { jq -r --arg n "$1" 'first(.[] | select(.name == $n)).id // ""' <<<"$tokens"; }
token() {
  local bucket=$3 id value created group policies
  id=$(id_of "$1")
  if [ -n "$id" ]; then
    say "rolling the $1 token"
    value=$(cf accounts tokens roll "$id" --force)
    value=$(jq -r 'if type == "object" then .value else . end | strings' <<<"$value" 2>/dev/null || printf '%s' "$value")
  else
    say "creating the $1 token"
    group=$(cf accounts tokens permission-groups list --name "$2" | jq -er --arg p "$2" 'first(.[] | select(.name == $p)).id')
    policies=$(jq -cn --arg g "$group" --arg r "com.cloudflare.edge.r2.bucket.${CLOUDFLARE_ACCOUNT_ID}_default_$bucket" \
      '[{effect: "allow", permission_groups: [{id: $g}], resources: {($r): "*"}}]')
    created=$(cf accounts tokens create --name "$1" --policies "$policies")
    id=$(jq -er .id <<<"$created")
    value=$(jq -er .value <<<"$created")
  fi
  [ -n "$value" ] && [[ "$value" != *[[:space:]]* ]] || die "the $1 token's value could not be read: run this again, which rolls it"
  echo "$id $(printf '%s' "$value" | openssl dgst -sha256 -r | cut -d' ' -f1)"
}
