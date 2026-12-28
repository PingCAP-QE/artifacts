#!/usr/bin/env bash

# Only the existing master release Linux/amd64 TiCDC lane needs this probe.
# Inspect the committed Makefile; never execute it in the release/publisher
# container (even make -n/-q may evaluate Makefile shell expressions).
ticdc_consumer_supported() {
    local component=$1 os=$2 arch=$3 profile=$4 git_ref=$5 git_sha=$6
    if [[ "$component" != ticdc || "$os" != linux || "$arch" != amd64 ||
          "$profile" != release || "$git_ref" != master ]]; then
        echo false
        return
    fi

    local source_dir="${ARTIFACTS_SOURCE_DIR:-}"
    if [[ -z "$source_dir" || ! -d "$source_dir" ]]; then
        echo "TiCDC consumer routing requires ARTIFACTS_SOURCE_DIR pointing to the source checkout" >&2
        return 1
    fi

    local source_root repo_root head expected makefile
    source_root="$(cd "$source_dir" && pwd -P)" || return 1
    repo_root="$(git -C "$source_root" rev-parse --show-toplevel)" || return 1
    if [[ "$source_root" != "$repo_root" ]]; then
        echo "TiCDC source path must be the checkout root" >&2
        return 1
    fi
    head="$(git -C "$source_root" rev-parse --verify 'HEAD^{commit}')" || return 1
    if [[ -n "$git_sha" ]]; then
        expected="$(git -C "$source_root" rev-parse --verify "${git_sha}^{commit}")" || return 1
        if [[ "$head" != "$expected" ]]; then
            echo "TiCDC source checkout does not match requested revision" >&2
            return 1
        fi
    fi

    # A failed Git read is not evidence that the target is absent.
    makefile="$(git -C "$source_root" show "${head}:Makefile")" || return 1
    if grep -Eq '^consumer[[:blank:]]*:' <<< "$makefile"; then
        echo true
    else
        local status=$?
        if [[ "$status" -ne 1 ]]; then
            return "$status"
        fi
        echo false
    fi
}
