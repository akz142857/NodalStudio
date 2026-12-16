# Nodal Studio Bash shell integration (OSC 7 directory + OSC 133 command marks).
# Match standard Bash login vs non-login startup semantics without double-sourcing ~/.bashrc.
if [[ -n "${NODAL_BASH_LOGIN:-}" ]]; then
  unset NODAL_BASH_LOGIN
  if [[ -r "$HOME/.bash_profile" ]]; then
    source "$HOME/.bash_profile"
  elif [[ -r "$HOME/.bash_login" ]]; then
    source "$HOME/.bash_login"
  elif [[ -r "$HOME/.profile" ]]; then
    source "$HOME/.profile"
  fi
elif [[ -r "$HOME/.bashrc" ]]; then
  source "$HOME/.bashrc"
fi

case "$-" in
  *i*)
    if [[ -z "${__NODAL_BASH_INTEGRATION_LOADED:-}" ]]; then
      __NODAL_BASH_INTEGRATION_LOADED=1
      __nodal_running=0
      __nodal_in_prompt=1
      __nodal_reported_cwd=""

      __nodal_urlencode() {
        local str="$1"
        # O(1) fast path for plain ASCII paths/commands (avoids per-char loop on every prompt).
        if [[ "$str" != *[^a-zA-Z0-9._~/@:+-]* ]]; then
          REPLY="$str"
          return
        fi
        local LC_ALL=C out="" i ch hex
        for (( i = 0; i < ${#str}; i++ )); do
          ch="${str:i:1}"
          case "$ch" in
            [a-zA-Z0-9._~/@:+-]) out+="$ch" ;;
            *) printf -v hex '%%%02X' "'$ch"; out+="$hex" ;;
          esac
        done
        REPLY="$out"
      }

      __nodal_report_directory() {
        __nodal_reported_cwd="$PWD"
        __nodal_urlencode "$PWD"
        printf '\e]7;file://localhost%s\a' "$REPLY"
      }

      __nodal_preexec() {
        [[ "$__nodal_in_prompt" -eq 1 ]] && return
        [[ "$BASH_COMMAND" == __nodal_* ]] && return
        if [[ "$__nodal_running" -eq 0 ]]; then
          __nodal_running=1
          __nodal_report_directory
          local raw="${BASH_COMMAND%%$'\n'*}"
          raw="${raw:0:140}"
          __nodal_urlencode "$raw"
          printf '\e]133;C;cmd=%s\a' "$REPLY"
        fi
      }

      # Runs FIRST in PROMPT_COMMAND: captures $? and suppresses DEBUG trap while user PROMPT_COMMAND runs.
      __nodal_precmd_start() {
        __nodal_last_exit=$?
        __nodal_in_prompt=1
        if [[ "$__nodal_running" -eq 1 ]]; then
          if [[ "$PWD" != "$__nodal_reported_cwd" ]]; then
            __nodal_report_directory
          fi
          printf '\e]133;D;%d\a' "$__nodal_last_exit"
          __nodal_running=0
        fi
        return "$__nodal_last_exit"
      }

      # Runs LAST in PROMPT_COMMAND: emits prompt mark and re-enables DEBUG trap for the next user command.
      __nodal_precmd_end() {
        local exit_code=${__nodal_last_exit:-$?}
        __nodal_report_directory
        printf '\e]133;A\a'
        __nodal_in_prompt=0
        return "$exit_code"
      }

      trap '__nodal_preexec' DEBUG
      if [[ -z "${PROMPT_COMMAND:-}" ]]; then
        PROMPT_COMMAND="__nodal_precmd_start;__nodal_precmd_end"
      elif [[ "$(declare -p PROMPT_COMMAND 2>/dev/null)" == "declare -a"* ]]; then
        PROMPT_COMMAND=("__nodal_precmd_start" "${PROMPT_COMMAND[@]}" "__nodal_precmd_end")
      else
        PROMPT_COMMAND="__nodal_precmd_start;${PROMPT_COMMAND};__nodal_precmd_end"
      fi
    fi
    ;;
esac
