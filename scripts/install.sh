#!/bin/sh
set -eu

fail() {
    printf 'install: %s\n' "$*" >&2
    exit 1
}

directory_id() {
    set -- $(LC_ALL=C ls -din "$1") || fail "Could not inspect the install directory ($1)."
    printf '%s\n' "$1"
}

secure_directory() {
    directory=$1
    [ ! -L "$directory" ] || fail "The install path must not be a symbolic link ($directory)."
    [ -d "$directory" ] || fail "The install path is not a directory ($directory)."
    set -- $(LC_ALL=C ls -ldn "$directory") || fail "Could not inspect the install directory ($directory)."
    permissions=$1
    owner=$3
    [ "$owner" = "$installer_uid" ] || fail "The install path must be owned by the current user ($directory)."
    writes=$(printf '%s' "$permissions" | cut -c 6,9)
    [ "$writes" = "--" ] || fail "The install path must be a private directory, not writable by its group or other users ($directory)."
}

[ "$#" -eq 1 ] && [ -n "$1" ] || fail 'Usage: sh install.sh FILE_OR_URL'
source=$1
prefix=${CORTEX_PREFIX:-${HOME:?Set HOME or CORTEX_PREFIX}/.local}
case "$prefix" in
    /*) ;;
    *) prefix=$PWD/$prefix ;;
esac
bin=$prefix/bin
dest=$bin/cortex-host

expected=
if [ "${CORTEX_SHA256+x}" = x ]; then
    case "$CORTEX_SHA256" in
        ''|*[!0-9a-fA-F]*) fail 'CORTEX_SHA256 must be a 64-character hexadecimal SHA-256 digest.' ;;
    esac
    [ "${#CORTEX_SHA256}" -eq 64 ] || fail 'CORTEX_SHA256 must be a 64-character hexadecimal SHA-256 digest.'
    expected=$(printf '%s' "$CORTEX_SHA256" | tr 'ABCDEF' 'abcdef')
fi

case "$source" in
    http://*) [ -n "$expected" ] || fail 'Plain HTTP requires CORTEX_SHA256 from an independent source.' ;;
esac

installer_uid=$(id -u)
umask 077
[ -e "$prefix" ] || [ -L "$prefix" ] || mkdir -p "$prefix"
secure_directory "$prefix"
prefix_id=$(directory_id "$prefix")
[ -e "$bin" ] || [ -L "$bin" ] || mkdir "$bin"
secure_directory "$bin"
bin_id=$(directory_id "$bin")
[ ! -d "$dest" ] || fail "The install destination is a directory ($dest)."
stage=$(mktemp -d "$bin/.cortex-host.XXXXXXXX")
trap 'rm -rf "$stage"' 0
trap 'exit 1' HUP INT TERM
staged=$stage/cortex-host

case "$source" in
    http://*|https://*)
        command -v curl >/dev/null 2>&1 || fail 'Install from a local file or use curl to download from a URL.'
        redirects='=http,https'
        case "$source" in https://*) redirects='=https' ;; esac
        curl -q --fail --silent --show-error --location --proto '=http,https' --proto-redir "$redirects" \
            --output "$staged" -- "$source"
        ;;
    *://*) fail 'Use a local file or an HTTP or HTTPS URL.' ;;
    *)
        case "$source" in
            /*) ;;
            *) source=./$source ;;
        esac
        [ -f "$source" ] || fail "File not found or not a regular file ($source)."
        cp "$source" "$staged"
        ;;
esac

if [ -n "$expected" ]; then
    if command -v sha256sum >/dev/null 2>&1; then
        digest=$(sha256sum < "$staged")
    elif command -v shasum >/dev/null 2>&1; then
        digest=$(shasum -a 256 < "$staged")
    else
        fail 'SHA-256 verification requires sha256sum or shasum.'
    fi
    [ "${digest%% *}" = "$expected" ] || fail 'SHA-256 mismatch. Check CORTEX_SHA256 and the file you supplied.'
fi

secure_directory "$prefix"
[ "$(directory_id "$prefix")" = "$prefix_id" ] || fail "The install prefix changed while the file was prepared ($prefix)."
secure_directory "$bin"
[ "$(directory_id "$bin")" = "$bin_id" ] || fail "The install folder changed while the file was prepared ($bin)."
[ ! -d "$dest" ] || fail "The install destination is a directory ($dest)."
chmod 755 "$staged"
mv -f "$staged" "$dest"
[ -f "$dest" ] && [ ! -L "$dest" ] || fail "The install destination changed before it could be replaced ($dest)."
printf 'Installed %s\n' "$dest"
case ":${PATH-}:" in
    *":$bin:"*) ;;
    *)
        quoted=$(printf '%s' "$bin" | sed "s/'/'\\\\''/g")
        printf 'Add the install folder to PATH with this command:\n  export PATH='\''%s'\'':"$PATH"\n' "$quoted"
        ;;
esac
printf '  cortex-host serve\n'
