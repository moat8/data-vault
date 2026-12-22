#!/bin/sh
#
# The Installer of one Flavor of the Moat8 CLI. A person runs it as
#
#   curl -fsSL <this Flavor's Installer URL, below> | sh
#
# and ends up with a verified, working command on PATH, told what to do next.
#
# GENERATED. The source is apps/cli/scripts/installer.sh; scripts/installer.mjs fills the block below
# from the Flavor's row in apps/cli/flavors.cjs, and the build writes the result as install.sh, which
# every Release carries. Edit the source, never a copy.
#
set -eu

# ---- The Flavor ---------------------------------------------------------------------------------
# The command this installs, and the file name it is installed as.
COMMAND=@COMMAND@
# The Flavor's releases repo. A build of this Flavor carries its row, this string included, which is
# how this script tells its own binary from another client's (is_ours, below).
RELEASES_REPO=@RELEASES_REPO@
# The client's config dir under $HOME — config.json and the Device tokens.
CONFIG_DIR_NAME=@CONFIG_DIR_NAME@
# Where this script is served from, for messages that say "run it again".
INSTALLER_URL=@INSTALLER_URL@
# The Update Feed: the latest Release's copy, or a pinned one's (head + version + tail).
FEED_ORIGIN=@FEED_ORIGIN@
FEED_LATEST_PATH=@FEED_LATEST_PATH@
FEED_PINNED_PATH_HEAD=@FEED_PINNED_PATH_HEAD@
FEED_PINNED_PATH_TAIL=@FEED_PINNED_PATH_TAIL@
# The one Feed shape this script can read. Anything else is a refusal, never a best-effort parse:
# a client that guesses at a shape it does not know is how a release goes wrong unwatched.
SUPPORTED_SCHEMA_VERSION=@SUPPORTED_SCHEMA_VERSION@
# -------------------------------------------------------------------------------------------------

# The Update Feed is the only thing this script knows about Releases: the current version, and for
# every target a URL and a sha256. Digests are not inlined here (as uv's per-release installer does)
# because /cli/install always serves the latest Release's copy of this file, and a pinned install
# needs the digests of the Release it pins. It never reads the Update Policy: it installs a Release
# that cannot be below its own floor, and the kill-switch is the background service's business, read
# on its next check.

say() {
    printf '%s\n' "$*"
}

# The first argument is the reason; every further one is a line printed after it, as is.
refuse() {
    printf '%s installer: %s\n' "$COMMAND" "$1" >&2
    shift
    for _line in "$@"; do
        printf '%s\n' "$_line" >&2
    done
    exit 1
}

need_cmd() {
    command -v "$1" >/dev/null 2>&1
}

# ---- Cleanup ------------------------------------------------------------------------------------

# Two things may need removing, either of which may not exist yet: the scratch directory holding the
# compressed download, and the staged binary beside its final name. The staged file lives in the
# install directory rather than the scratch one so the final `mv` is a rename within one filesystem
# — /tmp is routinely another volume on macOS, and a cross-device `mv` degrades into copy-then-unlink,
# which can leave a half-written binary where a working one was.
tmp_dir=""
staged=""

cleanup() {
    if [ -n "$tmp_dir" ] && [ -d "$tmp_dir" ]; then rm -rf "$tmp_dir"; fi
    if [ -n "$staged" ] && [ -f "$staged" ]; then rm -f "$staged"; fi
    return 0
}

# EXIT alone is not enough: several POSIX shells run the EXIT trap only on a normal exit and die
# outright on a signal, so a Ctrl-C mid-download would leave both files behind.
trap 'cleanup' EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM
trap 'cleanup; exit 129' HUP

# ---- Target detection ---------------------------------------------------------------------------

# The tokens are Node's own `process.platform`-`process.arch` pairs — darwin-arm64, darwin-x64,
# linux-x64, linux-arm64 — because they are literally the Update Feed's keys and the artifacts'
# names. No mapping table on two sides.
detect_target() {
    _os="$(uname -s)"
    case "$_os" in
        Darwin) _os="darwin" ;;
        Linux) _os="linux" ;;
        *) refuse "unsupported operating system: $_os (this client ships for macOS and Linux)" ;;
    esac

    _arch="$(uname -m)"
    case "$_arch" in
        arm64 | aarch64) _arch="arm64" ;;
        x86_64 | amd64) _arch="x64" ;;
        *) refuse "unsupported architecture: $_arch (this client ships for arm64 and x86_64)" ;;
    esac

    # `uname -m` reports the architecture of the running *process*, not of the machine. Under
    # Rosetta 2 an x86_64 shell on an Apple Silicon Mac answers "x86_64" — an old Terminal profile
    # with "Open using Rosetta" ticked is enough. Such a machine would install the x64 build and keep
    # it for ever: the client's own update check reads `process.arch`, which the x64 build reports
    # as x64, so it never migrates. `hw.optional.arm64` describes the hardware and is not translated.
    if [ "$_os" = "darwin" ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = "1" ]; then
        _arch="arm64"
    fi

    TARGET="${_os}-${_arch}"
}

# ---- Refusals -----------------------------------------------------------------------------------

# A directory's physical path, or the path as given when it does not exist (yet).
canonical_dir() {
    (unset CDPATH; cd "$1" >/dev/null 2>&1 && pwd -P) || printf '%s\n' "$1"
}

# Whether $1 and $2 are one file — a link to the install is the install. `-ef` is not in POSIX's
# `test`, but dash, bash, zsh, ksh and BusyBox all have it; a shell without it errors, which reads
# as "not the same" and so as the safe answer, a refusal.
same_file() {
    # shellcheck disable=SC3013
    [ "$1" -ef "$2" ] 2>/dev/null
}

# Whether the file at $1 is this Flavor's binary. A build carries its Flavor's row verbatim — the
# bundle bakes it in (apps/cli/scripts/bundle.mjs) and a single executable holds the bundle's source
# as is — so its releases repo is in its bytes. An older CLI that shares the prod command
# and config dir, names a different repo, and so does the other Flavor. Reading the file is enough;
# nothing unknown is ever run to ask it who it is. (So a releases repo can never be renamed without
# the next Installer keeping the old name recognised: it would refuse every install made before.)
is_ours() {
    [ -f "$1" ] && LC_ALL=C grep -qF -- "$RELEASES_REPO" "$1" 2>/dev/null
}

# Walk PATH in order, comparing directories by physical path (so a trailing slash or a link to one
# counts), up to the install directory. Sets BIN_ON_PATH to "yes" when the walk reaches it, and
# SHADOW to the first other copy of the command found before it — or anywhere, when the install
# directory is not on PATH at all.
survey_path() {
    BIN_ON_PATH="no"
    SHADOW=""
    _target_dir="$(canonical_dir "$BIN_DIR")"
    _ifs="$IFS"
    set -f
    IFS=:
    for _dir in $PATH; do
        IFS="$_ifs"
        [ -n "$_dir" ] || _dir="."
        if [ "$(canonical_dir "$_dir")" = "$_target_dir" ]; then
            BIN_ON_PATH="yes"
            break
        fi
        if [ -f "$_dir/$COMMAND" ] && [ -x "$_dir/$COMMAND" ] && ! same_file "$_dir/$COMMAND" "$TARGET_PATH"; then
            SHADOW="$_dir/$COMMAND"
            break
        fi
    done
    IFS="$_ifs"
    set +f
}

# Two copies of the command on PATH produce the worst failure available: the one installed here is
# the one self-update replaces, the one earlier on PATH is the one that runs. Every update then
# succeeds — it rewrites a file — and changes nothing, for ever, with no error anywhere. So a copy
# before the install directory is a refusal, and so is a copy anywhere when the directory is not on
# PATH at all: that one is what runs, in this shell and in anything that never reads a profile.
refuse_when_shadowed() {
    [ -n "$SHADOW" ] || return 0
    refuse "a different $COMMAND comes first on PATH:" \
        "" \
        "    $SHADOW" \
        "" \
        "This installer puts $COMMAND at $TARGET_PATH, and the one above would keep winning the" \
        "PATH lookup — so every background update would replace a file that never runs. Remove it" \
        "first, the way it was installed (if it runs a background service, stop that before:" \
        "\"$SHADOW\" uninstall), then run this installer again."
}

# Another installation may share this command, binary path and configuration directory.
# Taking over either can overwrite its binary or reuse its Device credentials.
#
# The target is someone else's when it exists and is not ours (is_ours). The config dir is someone
# else's when it holds a config or Device tokens and no binary of ours is installed at the target to
# vouch for it: the two clients write the same files in the same shape, so the binary beside a
# config is the only evidence of whose it is.
refuse_foreign_install() {
    if [ -e "$TARGET_PATH" ] || [ -L "$TARGET_PATH" ]; then
        is_ours "$TARGET_PATH" || refuse "$TARGET_PATH is not this client's $COMMAND." \
            "" \
            "It is most likely the earlier Moat8 CLI, which uses the same name. This installer will not" \
            "replace another client's install. Remove it first — if it runs a background service, stop" \
            "that before:" \
            "" \
            "    \"$TARGET_PATH\" uninstall" \
            "    rm \"$TARGET_PATH\"" \
            "" \
            "then run this installer again."
    fi

    if [ -f "$CONFIG_DIR/config.json" ] || [ -f "$CONFIG_DIR/tokens.json" ]; then
        is_ours "$TARGET_PATH" || refuse "$CONFIG_DIR already holds a configuration, and no $COMMAND of this client is installed" \
            "at $TARGET_PATH to show it is this client's." \
            "" \
            "The earlier Moat8 CLI keeps its configuration and Device tokens there too, and two clients" \
            "cannot share them. Move it aside first:" \
            "" \
            "    mv \"$CONFIG_DIR\" \"$CONFIG_DIR.old\"" \
            "" \
            "then run this installer again and enroll this machine anew. (If it is this client's own —" \
            "you removed $COMMAND by hand — move it back after installing.)"
    fi
}

# ---- Fetching -----------------------------------------------------------------------------------

detect_downloader() {
    if need_cmd curl; then
        DOWNLOADER="curl"
    elif need_cmd wget; then
        DOWNLOADER="wget"
    else
        refuse "neither curl nor wget is installed; one of them is needed to download the client"
    fi
}

# Fetch the URL $1 into the file $2 (`-` for stdout).
#
# `--proto '=https'` refuses plain HTTP, redirects included: the whole trust model is TLS to GitHub
# plus the sha256 in the Feed, so a downgrade is not a slower download, it is the end of it. wget has
# no such switch (GNU's `--https-only` covers recursive downloads only, BusyBox has none), so under
# wget a redirect to plain HTTP would be followed. What this script can check it does: every URL it
# starts from is https, and so must be every artifact URL the Feed names (read_feed). GitHub itself
# never redirects to HTTP; the gap is a network that forges one, and curl closes it.
fetch_file() {
    case "$DOWNLOADER" in
        curl) curl -fsSL --proto "$CURL_PROTO" --tlsv1.2 -o "$2" "$1" ;;
        wget) wget -q -O "$2" "$1" ;;
    esac
}

# The Feed's origin is GitHub. `MOAT8_INSTALLER_TEST_FEED_ORIGIN` moves it — and only it: every path
# stays — to a server on this machine, and exists for this script's own tests alone
# (apps/cli/test/installer.test.ts), which is why it takes nothing but a loopback HTTP origin.
select_origin() {
    ORIGIN="$FEED_ORIGIN"
    CURL_PROTO="=https"
    ARTIFACT_PREFIX="https://"
    _override="${MOAT8_INSTALLER_TEST_FEED_ORIGIN:-}"
    [ -n "$_override" ] || return 0
    case "$_override" in
        http://127.0.0.1:*) ;;
        *) refuse "MOAT8_INSTALLER_TEST_FEED_ORIGIN is for this installer's own tests and takes a loopback origin only (http://127.0.0.1:<port>)" ;;
    esac
    ORIGIN="${_override%/}"
    CURL_PROTO="=http,https"
    ARTIFACT_PREFIX="$ORIGIN/"
}

# ---- Reading the Update Feed --------------------------------------------------------------------

# `jq` is on neither a stock macOS nor a minimal Linux image, and requiring it would make a one-line
# install a two-step one. So the Feed is read with sed, and its limits are worth saying plainly:
#
#   * All whitespace is stripped first, which is safe only because no value read here can hold a
#     space: a URL, 64 hex characters, a version.
#   * The extraction is positional, not structural. A nested object under a target key, or a string
#     holding a `}`, would fool it. Neither occurs in a Feed our release script writes, and
#     `schemaVersion` guards the day that changes.
#   * Every field is checked where it is read, so a shape this parser does not follow ends the
#     install rather than downloading from an empty URL.
json_object() {
    # The contents of the object at "$2": …"key":{ THIS }…
    printf '%s' "$1" | sed -n 's/.*"'"$2"'":{\([^}]*\)}.*/\1/p'
}

json_string() {
    printf '%s' "$1" | sed -n 's/.*"'"$2"'":"\([^"]*\)".*/\1/p'
}

json_number() {
    printf '%s' "$1" | sed -n 's/.*"'"$2"'":\([0-9][0-9]*\).*/\1/p'
}

# Sets VERSION, ARTIFACT_URL and ARTIFACT_SHA from the Feed at FEED_URL.
read_feed() {
    _feed="$(fetch_file "$FEED_URL" - || true)"
    if [ -z "$_feed" ]; then
        if [ -n "$WANTED" ]; then
            refuse "there is no Update Feed at $FEED_URL — is $WANTED a released version of $COMMAND?"
        fi
        refuse "could not fetch the Update Feed from $FEED_URL"
    fi
    _flat="$(printf '%s' "$_feed" | tr -d ' \t\n\r')"

    _schema="$(json_number "$_flat" schemaVersion)"
    [ -n "$_schema" ] || refuse "the Update Feed at $FEED_URL carries no schemaVersion; refusing to guess at its shape"
    if [ "$_schema" != "$SUPPORTED_SCHEMA_VERSION" ]; then
        refuse "the Update Feed is schema version $_schema, and this installer reads $SUPPORTED_SCHEMA_VERSION. Fetch the installer again:" \
            "" \
            "    curl -fsSL $INSTALLER_URL | sh"
    fi

    VERSION="$(json_string "$_flat" version)"
    [ -n "$VERSION" ] || refuse "the Update Feed at $FEED_URL carries no version"
    if [ -n "$WANTED" ] && [ "$VERSION" != "$WANTED" ]; then
        refuse "asked for $WANTED, but the Update Feed of that Release says $VERSION"
    fi

    _artifact="$(json_object "$_flat" "$TARGET")"
    [ -n "$_artifact" ] || refuse "$COMMAND $VERSION is not published for $TARGET"

    ARTIFACT_URL="$(json_string "$_artifact" url)"
    ARTIFACT_SHA="$(json_string "$_artifact" sha256)"
    case "$ARTIFACT_URL" in
        "$ARTIFACT_PREFIX"*) ;;
        *) refuse "the Update Feed's entry for $TARGET has no usable URL (${ARTIFACT_URL:-none}); refusing to download it" ;;
    esac
    case "$ARTIFACT_SHA" in
        *[!0-9a-f]* | "") ARTIFACT_SHA="" ;;
    esac
    if [ "${#ARTIFACT_SHA}" -ne 64 ]; then
        refuse "the Update Feed's entry for $TARGET has no usable sha256; refusing to install unverified bytes"
    fi
}

# ---- Checksum -----------------------------------------------------------------------------------

# macOS ships `shasum`, coreutils ships `sha256sum`, and a machine with neither is a refusal.
# Skipping the check "just this once" is not on the table: the digest is the whole of the integrity
# the download has.
detect_sha_tool() {
    if need_cmd shasum; then
        SHA_TOOL="shasum"
    elif need_cmd sha256sum; then
        SHA_TOOL="sha256sum"
    else
        refuse "no sha256 tool found (looked for shasum and sha256sum); refusing to install unverified bytes"
    fi
}

detect_unpacker() {
    if need_cmd gunzip; then
        UNPACKER="gunzip"
    elif need_cmd gzip; then
        UNPACKER="gzip"
    else
        refuse "neither gunzip nor gzip is installed; one of them is needed to unpack the client"
    fi
}

# Decompress the file $1 to stdout.
unpack() {
    case "$UNPACKER" in
        gunzip) gunzip -c "$1" ;;
        gzip) gzip -d -c "$1" ;;
    esac
}

sha256_of() {
    case "$SHA_TOOL" in
        shasum) shasum -a 256 "$1" | cut -d' ' -f1 ;;
        sha256sum) sha256sum "$1" | cut -d' ' -f1 ;;
    esac
}

# ---- PATH ---------------------------------------------------------------------------------------

# Append the line $2 to the file $1 unless a line exactly like it is there already, which is what
# makes running the installer again a no-op. Says whether it wrote; a file it cannot write is
# reported and skipped — the binary is installed by now, and this is only the convenience after it.
append_once() {
    if [ -f "$1" ] && grep -qxF -- "$2" "$1" 2>/dev/null; then
        return 1
    fi
    if ! printf '\n%s\n' "$2" >>"$1" 2>/dev/null; then
        UNWRITABLE="${UNWRITABLE}
  $1"
        return 1
    fi
    TOUCHED="${TOUCHED}
  $1"
    return 0
}

# All this installer ever adds to a shell's startup is *one* stable line that sources a file it
# owns — the pattern rustup and uv converged on. A raw `export PATH=…` in somebody's .zshrc can never
# be removed safely by an uninstaller, which cannot know whether it was edited since; with this shape
# everything that changes later changes in our file, never in theirs. uv writes the same file and the
# same line for ~/.local/bin, so the two share them rather than stacking.
setup_path() {
    TOUCHED=""
    UNWRITABLE=""
    PATH_ACTION="none"

    if [ "$BIN_ON_PATH" = "yes" ]; then
        return 0
    fi
    if [ -n "${MOAT8_NO_MODIFY_PATH:-}" ]; then
        PATH_ACTION="left"
        return 0
    fi
    PATH_ACTION="added"

    # As $HOME/… rather than an absolute path where it can be, so the line keeps working when the
    # home directory is mounted elsewhere — over ssh, in a container, for a recreated account.
    _dir_expr="$BIN_DIR"
    case "$BIN_DIR" in
        "$HOME"/*) _dir_expr="\$HOME/${BIN_DIR#"$HOME"/}" ;;
    esac

    cat >"$BIN_DIR/env" <<EOF
#!/bin/sh
# Puts $_dir_expr on PATH. Written by the Moat8 CLI installer, and rewritten by every install.
case ":\${PATH}:" in
    *":$_dir_expr:"*) ;;
    *) export PATH="$_dir_expr:\${PATH}" ;;
esac
EOF

    # fish is not POSIX and cannot source the file above: `export` is not a fish builtin, and PATH is
    # a list there, not a colon-joined string. It gets its own file, in its own syntax.
    cat >"$BIN_DIR/env.fish" <<EOF
# Puts $_dir_expr on PATH. Written by the Moat8 CLI installer, and rewritten by every install.
if not contains -- "$_dir_expr" \$PATH
    set -gx PATH "$_dir_expr" \$PATH
end
EOF

    _line=". \"$_dir_expr/env\""

    # Every existing file of a known set, rather than one guessed from $SHELL: a guess breaks the
    # moment somebody changes shell, or arrives over ssh as a login shell where they were
    # interactive. ~/.profile alone would be wrong — zsh, the macOS default, never reads it — and a
    # bash login shell reads ~/.bash_profile *instead of* ~/.profile when it exists.
    for _profile in "$HOME/.profile" "$HOME/.bash_profile" "$HOME/.bashrc"; do
        if [ -f "$_profile" ]; then append_once "$_profile" "$_line" || true; fi
    done

    # For zsh, .zshrc and NOT .zshenv, which looks more correct because every zsh reads it. On macOS
    # /etc/zprofile runs path_helper, which rebuilds PATH with the system directories first; .zshenv
    # runs before that, so whatever it prepends ends up behind /usr/local/bin. .zshrc runs after, and
    # keeps its place. A new Mac account has no .zshrc at all, and zsh is its login shell: so when zsh
    # is the login shell, a missing .zshrc is created rather than skipped — otherwise the one shell
    # most people use would be the one this missed.
    _zshrc="${ZDOTDIR:-$HOME}/.zshrc"
    if [ -f "$_zshrc" ]; then
        append_once "$_zshrc" "$_line" || true
    else
        case "${SHELL:-}" in
            */zsh) append_once "$_zshrc" "$_line" || true ;;
        esac
    fi

    # fish reads every file in conf.d by itself, so this is a file we own outright rather than a line
    # in one of theirs — written only where fish has been set up.
    _fish_config="${XDG_CONFIG_HOME:-$HOME/.config}/fish"
    if [ -d "$_fish_config" ]; then
        if mkdir -p "$_fish_config/conf.d" 2>/dev/null; then
            append_once "$_fish_config/conf.d/$COMMAND.fish" "source \"$_dir_expr/env.fish\"" || true
        else
            UNWRITABLE="${UNWRITABLE}
  $_fish_config/conf.d"
        fi
    fi
}

# The one command that puts the install directory on PATH in the shell that ran this script.
fix_this_shell() {
    case "${SHELL:-}" in
        */fish) say "  source \"$BIN_DIR/env.fish\"" ;;
        *) say "  . \"$BIN_DIR/env\"" ;;
    esac
}

report_path() {
    case "$PATH_ACTION" in
        added)
            if [ -n "$TOUCHED" ]; then
                say "$BIN_DIR was not on PATH. For every new shell, it now is — through:$TOUCHED"
            else
                say "$BIN_DIR is not on PATH, and there was no shell profile here to add it to."
                say "Add it yourself, e.g. by sourcing $BIN_DIR/env from your shell's startup file."
            fi
            if [ -n "$UNWRITABLE" ]; then
                say "These could not be written, so shells reading them will not find $COMMAND:$UNWRITABLE"
            fi
            say ""
            # Said plainly, rather than "restart your shell": a child process cannot change the
            # environment of the shell that started it, so this one will never pick it up by itself.
            say "This shell will not see it: a script cannot change the PATH of the shell that ran it."
            say "To use $COMMAND here right now, run:"
            say ""
            fix_this_shell
            say ""
            ;;
        left)
            say "$BIN_DIR is not on PATH, and MOAT8_NO_MODIFY_PATH said not to change that."
            say "Add it yourself, or run $COMMAND by its full path:"
            say ""
            say "  \"$TARGET_PATH\" --version"
            say ""
            ;;
    esac
}

# ---- Main ---------------------------------------------------------------------------------------

main() {
    [ -n "${HOME:-}" ] || refuse "HOME is not set, so there is no home directory to install into"

    BIN_DIR="${MOAT8_BIN:-$HOME/.local/bin}"
    case "$BIN_DIR" in
        /*) ;;
        *) BIN_DIR="$(pwd)/$BIN_DIR" ;;
    esac
    while [ "$BIN_DIR" != "/" ] && [ "${BIN_DIR%/}" != "$BIN_DIR" ]; do
        BIN_DIR="${BIN_DIR%/}"
    done
    # The directory ends up inside double quotes in the env file and the profile line; a quote, a
    # dollar sign, a backtick or a backslash in it would be code there.
    case "$BIN_DIR" in
        *[\"\$\`\\]*) refuse "the install directory $BIN_DIR contains a quote, \$, \` or \\; choose another with MOAT8_BIN" ;;
    esac
    TARGET_PATH="$BIN_DIR/$COMMAND"
    CONFIG_DIR="$HOME/$CONFIG_DIR_NAME"

    WANTED=""
    if [ -n "${MOAT8_VERSION:-}" ]; then
        WANTED="${MOAT8_VERSION#v}"
        case "$WANTED" in
            "" | *[!0-9A-Za-z.-]*) refuse "MOAT8_VERSION=$MOAT8_VERSION is not a version (like 0.4.2)" ;;
        esac
    fi

    detect_downloader
    detect_sha_tool
    detect_unpacker
    select_origin
    detect_target
    survey_path
    refuse_when_shadowed
    refuse_foreign_install

    # A pin reads that Release's own Feed rather than rewriting the latest one's URLs, so a pinned
    # install is verified against the digest its own Release published. A Release asset is immutable,
    # so a pin resolves to exactly those bytes, for ever.
    if [ -n "$WANTED" ]; then
        FEED_URL="$ORIGIN$FEED_PINNED_PATH_HEAD$WANTED$FEED_PINNED_PATH_TAIL"
    else
        FEED_URL="$ORIGIN$FEED_LATEST_PATH"
    fi

    say "$COMMAND installer"
    say "  target:  $TARGET"
    read_feed
    say "  version: $VERSION"

    # Created only now that there is something to put in it, so a refusal above leaves no empty
    # directory behind.
    mkdir -p "$BIN_DIR" 2>/dev/null || refuse "cannot create the install directory $BIN_DIR"
    # A directory this user cannot write is a refusal, never a reason to reach for sudo: the
    # background service replaces this file as the same user, and could not otherwise. MOAT8_BIN is
    # for people who want /usr/local/bin and will own its rights themselves.
    [ -w "$BIN_DIR" ] || refuse "the install directory $BIN_DIR is not writable by $(id -un)." \
        "Self-update needs it to stay writable by you, so make it so (or leave MOAT8_BIN unset to install" \
        "to \$HOME/.local/bin) rather than running this under sudo."

    tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/$COMMAND-install.XXXXXX")" ||
        refuse "cannot create a temporary directory in ${TMPDIR:-/tmp}"
    _archive="$tmp_dir/$COMMAND.gz"

    say "  fetching $ARTIFACT_URL"
    fetch_file "$ARTIFACT_URL" "$_archive" || refuse "the download failed: $ARTIFACT_URL. Nothing has been installed."

    # Verified before a byte is decompressed, let alone run. The digest covers the .gz as
    # published, and gunzip is deterministic, so a verified archive yields exactly the bytes built.
    _actual="$(sha256_of "$_archive")"
    if [ "$_actual" != "$ARTIFACT_SHA" ]; then
        refuse "checksum mismatch for $TARGET: expected $ARTIFACT_SHA, got $_actual. Nothing has been installed."
    fi
    say "  sha256 ok"

    # Beside its final name, inside the install directory (see Cleanup); $$ keeps two installs at
    # once from writing one file. A single gzipped file rather than a tar or zip: on macOS the
    # quarantine attribute travels through archive *extraction*, and gunzip writing a plain stream to
    # a plain file carries none.
    staged="$BIN_DIR/.$COMMAND.install.$$"
    unpack "$_archive" >"$staged" || refuse "could not decompress the download. Nothing has been installed."
    chmod 0755 "$staged"

    # `--version` and not `--help`: the command with no arguments exits 1 by design, and a smoke test
    # that fails a healthy binary would abort at the last step. `--version` must exit 0 and name this
    # command and this version — the only check that the file suits this machine's architecture and
    # libc, and that the Feed pointed at this Flavor's build of this Release.
    if ! _smoke="$("$staged" --version 2>"$tmp_dir/smoke.err")"; then
        refuse "the downloaded $COMMAND $VERSION did not run on this machine ($TARGET). Nothing has been installed." \
            "$(cat "$tmp_dir/smoke.err")"
    fi
    if [ "$_smoke" != "$COMMAND $VERSION" ]; then
        refuse "the downloaded file says it is \"$_smoke\", not $COMMAND $VERSION. Nothing has been installed."
    fi

    # The first and only destructive act: a rename within one filesystem, so a running copy keeps its
    # open file, the next start gets the new one, and there is no moment without a whole binary here.
    mv -f "$staged" "$TARGET_PATH"
    staged=""

    setup_path

    say ""
    say "$COMMAND $VERSION installed to $TARGET_PATH"
    say ""
    report_path
    # `install` is not run for you: it refuses while no Vault is connected, so it cannot follow a
    # fresh install — and it is where a person decides whether they want a background service here.
    say "Next:"
    printf '  1. %-34s %s\n' "$COMMAND enroll <setup code>" "connect this machine to your Vault"
    printf '  2. %-34s %s\n' "$COMMAND install" "keep it in sync in the background"
    if [ -n "$WANTED" ]; then
        say ""
        say "You asked for $VERSION. The background service updates itself to the newest Release;"
        say "to stay on $VERSION, once this machine is enrolled set \"pinnedVersion\": \"$VERSION\""
        say "in $CONFIG_DIR/config.json."
    fi
}

main "$@"
