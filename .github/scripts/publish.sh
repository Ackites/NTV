#!/usr/bin/env bash
# Publishes the npm package in the directory given, unless its version is on the registry already.
#
# A version can never be published twice (not even after an unpublish), so a release that failed
# half way, with some packages out and then an error, could not otherwise be run again: the first
# package already out would fail the re-run. With this, "Re-run failed jobs" finishes the release.
#
# Usage: publish.sh <package directory>, after sourcing npm-auth.sh
set -euo pipefail

dir="$1"
name="$(node -p "require(require('node:path').resolve('$dir', 'package.json')).name")"
version="$(node -p "require(require('node:path').resolve('$dir', 'package.json')).version")"

if npm view "$name@$version" version >/dev/null 2>&1; then
  echo "$name@$version is already published"
else
  (cd "$dir" && npm publish)
fi
