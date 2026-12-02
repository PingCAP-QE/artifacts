#!/usr/bin/env bash
set -euo pipefail

RELEASE_SCRIPTS_DIR=$(cd "$(dirname "$0")" && pwd -P)
PROJECT_ROOT_DIR=$(cd "${RELEASE_SCRIPTS_DIR}/../.." && pwd -P)

# shellcheck source=lib/validate.sh
source "${RELEASE_SCRIPTS_DIR}/lib/validate.sh"

function main() {
    local os=$1
    local arch=$2
    local version=$3
    local edition="${4:-community}"
    local template_file="${5:-${PROJECT_ROOT_DIR}/packages/offline-packages.yaml.tmpl}"
    local out_file="${6:-${RELEASE_SCRIPTS_DIR}/compose-offline-packages-artifacts.sh}"
    local tiup_mirror="${7:---reset}"
    local registry="${8:-us-docker.pkg.dev/pingcap-testing-account/hub}"

    local target_info="os: $os, arch: $arch, version: $version, edition: $edition"

    # Reject anything that could become yq/gomplate/shell syntax before it is used.
    assert_os "$os"
    assert_arch "$arch"
    assert_version "$version"
    assert_edition "$edition"
    assert_tiup_mirror "$tiup_mirror"
    assert_registry "$registry"
    assert_template_file "$template_file"
    assert_output_file "$out_file"

    # prepare template file's context.
    : >release-context.yaml
    OS="$os" yq -i '.Release.os = strenv(OS)' release-context.yaml
    ARCH="$arch" yq -i '.Release.arch = strenv(ARCH)' release-context.yaml
    VERSION="$version" yq -i '.Release.version = strenv(VERSION)' release-context.yaml
    EDITION="$edition" yq -i '.Release.edition = strenv(EDITION)' release-context.yaml
    REGISTRY="$registry" yq -i '.Release.registry = strenv(REGISTRY)' release-context.yaml
    gomplate --context .=release-context.yaml -f "$template_file" --out release-packages.yaml
    EDITION="$edition" yq '.editions[strenv(EDITION)]' release-packages.yaml >release-package.yaml

    # filter routers by os and arch and release version.
    OS="$os" ARCH="$arch" yq -i '
        .routers |= map(select(
            (.if != false)
            and ([strenv(OS)] - .os | length == 0)
            and ([strenv(ARCH)] - .arch | length == 0)
        ))' release-package.yaml
    yq -i '.routers[].artifactory = .artifactory' release-package.yaml

    # fail when array length greater than 1.
    if yq -e '.routers | length > 1' release-package.yaml >/dev/null 2>&1; then
        echo "Error: wrong package config that make me matched more than 1 routes!"
        exit 1
    fi
    if yq -e '.routers | length == 0' release-package.yaml >/dev/null 2>&1; then
        echo "No package routes matched for the target($target_info)." >&2
        exit 1
    fi
    yq ".routers[0]" release-package.yaml >release-router.yaml

    # Every remote download must come over TLS from a known host: the composer
    # runs wget with the build credentials in scope, and the result becomes part
    # of a customer-facing offline bundle. `type: oci` sources are registry
    # references, not URLs, so they are out of scope here.
    local src_url
    while IFS= read -r src_url; do
        assert_src_url "$src_url"
    done < <(yq -r '.. | select(has("src")) | select(.src.type == "http") | .src | (.url // ""), (.checksum_url // "")' release-router.yaml)

    # generate package build script
    OS="$os" ARCH="$arch" VERSION="$version" EDITION="$edition" \
        TIUP_MIRROR="$tiup_mirror" yq -i '
        .os = strenv(OS) |
        .arch = strenv(ARCH) |
        .version = strenv(VERSION) |
        .edition = strenv(EDITION) |
        .tiup_mirror = strenv(TIUP_MIRROR)
    ' release-router.yaml

    yq -i '.artifacts |= map(select(.if == null or .if))' release-router.yaml
    if yq -e '.artifacts | length == 0' release-router.yaml >/dev/null 2>&1; then
        echo "No artifacts found for target($target_info)."
        exit 1
    fi

    template_script="$RELEASE_SCRIPTS_DIR/compose-offline-packages-artifacts.sh.tmpl"
    gomplate --context .=release-router.yaml -f "$template_script" --chmod "755" --out "$out_file"

    echo "✅ Generated shell script: $out_file"
}

function install_tiup_tool() {
    run_os="$(uname -s)"
    run_arch="$(uname -m)"
    tiup_ver="v1.15.2"
    local tiup_tarball

    case "${run_os}/${run_arch}" in
    Linux/aarch64)
        tiup_tarball="https://tiup-mirrors.pingcap.com/tiup-${tiup_ver}-linux-arm64.tar.gz"
        ;;
    Linux/x86_64)
        tiup_tarball="https://tiup-mirrors.pingcap.com/tiup-${tiup_ver}-linux-amd64.tar.gz"
        ;;
    Darwin/arm64)
        tiup_tarball="https://tiup-mirrors.pingcap.com/tiup-${tiup_ver}-darwin-arm64.tar.gz"
        ;;
    Darwin/x86_64)
        tiup_tarball="https://tiup-mirrors.pingcap.com/tiup-${tiup_ver}-darwin-amd64.tar.gz"
        ;;
    *)
        echo "Unsupported platform: ${run_os}/${run_arch}"
        exit 1
        ;;
    esac

    # install tiup
    wget -O - "$tiup_tarball" | tar -C /usr/local/bin -zxv tiup
    mkdir -p ~/.tiup/bin/
}

main "$@"
