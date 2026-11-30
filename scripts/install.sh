#!/bin/sh
set -eu

fail() {
    printf 'install: %s\n' "$*" >&2
    exit 1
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

mkdir -p "$bin"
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

chmod 755 "$staged"
mv -f "$staged" "$dest"
printf 'Installed %s\n' "$dest"
case ":${PATH-}:" in
    *":$bin:"*) ;;
    *)
        quoted=$(printf '%s' "$bin" | sed "s/'/'\\\\''/g")
        printf 'Add the install folder to PATH with this command:\n  export PATH='\''%s'\'':"$PATH"\n' "$quoted"
        ;;
esac
printf '  cortex-host serve\n'
