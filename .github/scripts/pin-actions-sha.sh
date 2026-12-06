#!/usr/bin/env bash
# Resolves every mutable `uses: owner/repo@vX` tag in .github/workflows/*.yml
# to its verified 40-character commit SHA using GitHub CLI (`gh`).
# Usage: bash .github/scripts/pin-actions-sha.sh
set -euo pipefail

if ! command -v gh >/dev/null 2>&1; then
  echo "Error: GitHub CLI (gh) is required. Install it and run 'gh auth login'." >&2
  exit 1
fi

mapfile -t REFS < <(grep -rohE 'uses:[[:space:]]*[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+@v[0-9]+(\.[0-9]+)*' .github/workflows/ | awk '{print $2}' | sort -u)

for ref in "${REFS[@]}"; do
  repo="${ref%@*}"
  tag="${ref#*@}"
  obj_type=$(gh api "repos/${repo}/git/ref/tags/${tag}" --jq '.object.type')
  obj_sha=$(gh api "repos/${repo}/git/ref/tags/${tag}" --jq '.object.sha')
  if [ "$obj_type" = "tag" ]; then
    commit_sha=$(gh api "repos/${repo}/git/tags/${obj_sha}" --jq '.object.sha')
  else
    commit_sha="$obj_sha"
  fi
  echo "Pinning ${ref} -> ${repo}@${commit_sha} # ${tag}"
  for wf in .github/workflows/*.yml; do
    python3 -c '
import sys, pathlib, re
p, old, new = pathlib.Path(sys.argv[1]), sys.argv[2], sys.argv[3]
text = p.read_text("utf-8")
updated = re.sub(r"(uses:\s*)" + re.escape(old) + r"(?=\s|$)", r"\g<1>" + new, text)
if updated != text:
    p.write_text(updated, "utf-8")
' "$wf" "$ref" "${repo}@${commit_sha} # ${tag}"
  done
done

echo "Done. Review 'git diff .github/workflows/' before committing."
