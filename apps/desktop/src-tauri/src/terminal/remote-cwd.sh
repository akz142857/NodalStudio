# The file browser opens a command without a TTY on the terminal's private
# OpenSSH connection. Look for the unique sibling with a TTY under that
# connection's sshd worker. Never look for terminal processes outside it.
terminal_cwd() {
    [ -n "${SSH_CONNECTION:-}" ] && [ -z "${SSH_TTY:-}" ] || return 1
    uid=$(id -u) || return 1
    target=$(LC_ALL=C ps -u "$uid" -o pid=,ppid=,tty=,comm= | LC_ALL=C awk -v observer="$$" '
        $1 ~ /^[0-9]+$/ && $2 ~ /^[0-9]+$/ && NF >= 4 {
            parent[$1] = $2
            tty[$1] = $3
            name = $4
            sub(/^.*\//, "", name)
            sub(/:$/, "", name)
            if (name == "sshd" || name == "sshd-session") daemon[$1] = 1
        }
        END {
            branch = observer
            for (depth = 0; depth < 16 && branch in parent; depth++) {
                worker = parent[branch]
                if (worker in daemon) {
                    for (pid in parent) {
                        if (parent[pid] != worker || pid == branch || tty[pid] ~ /^[-?]+$/) continue
                        if (shell) exit 1
                        shell = pid
                    }
                    if (!shell) exit 1
                    print shell, worker, tty[shell]
                    exit
                }
                branch = worker
            }
            exit 1
        }
    ') || return 1
    pid=${target%% *}
    case "$pid" in ''|*[!0-9]*) return 1;; esac

    if [ -L "/proc/$pid/cwd" ]; then
        directory=$(readlink "/proc/$pid/cwd" && printf .) || return 1
        newline=$(printf '\n.')
        directory=${directory%"$newline"}
    else
        lsof_bin=lsof
        if [ -x /usr/sbin/lsof ]; then lsof_bin=/usr/sbin/lsof; fi
        encoded=$(LC_ALL=C "$lsof_bin" -nP -a -p "$pid" -d cwd -Fn | sed -n 's/^n//p')
        # lsof doubles literal backslashes and escapes non-ASCII bytes in the C locale.
        # Its caret notation cannot be distinguished from literal path characters.
        if printf '%s\n' "$encoded" | LC_ALL=C grep -q '\^[@-_]'; then return 1; fi
        [ "$(printf '%b' '\x41')" = A ] || return 1
        directory=$(printf '%b.' "$encoded") || return 1
        directory=${directory%.}
    fi
    case "$directory" in /*) ;; *) return 1;; esac
    [ -d "$directory" ] || return 1

    # Reject an exited or recycled process before using the result.
    identity=$(LC_ALL=C ps -p "$pid" -o ppid=,tty= | LC_ALL=C awk '{ print $1, $2 }')
    [ "$identity" = "${target#* }" ] || return 1
    printf '%s' "$directory"
}
