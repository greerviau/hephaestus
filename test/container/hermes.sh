#!/bin/sh
# Runs the Hermes integration test against a real Hermes CLI in a fresh
# container, so no Hermes command can reach a real Hermes home.
set -eu

root=$(cd "$(dirname "$0")/../.." && pwd)
tag="hephaestus-hermes-test:$$"
trap 'docker rmi "$tag" >/dev/null 2>&1 || true' EXIT

docker build --quiet --tag "$tag" --file "$root/test/container/hermes.Dockerfile" "$root" >/dev/null
docker run --rm "$tag"
