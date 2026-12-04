if [[ -o interactive ]]; then
  function __nodal_report_directory() {
    builtin emulate -L zsh
    builtin setopt no_multibyte
    builtin local LC_ALL=C directory=$PWD encoded= byte hex
    if [[ $directory != *[^a-zA-Z0-9._~/-]* ]]; then
      builtin printf '\e]7;file://localhost%s\a' "$directory"
      return
    fi
    for byte in "${(s::)directory}"; do
      if [[ $byte == [a-zA-Z0-9._~/-] ]]; then
        encoded+=$byte
      else
        builtin printf -v hex '%%%02X' "'$byte"
        encoded+=$hex
      fi
    done
    builtin printf '\e]7;file://localhost%s\a' "$encoded"
  }

  function __nodal_track_directory() {
    __nodal_reported_cwd=$PWD
    __nodal_report_directory
  }

  function __nodal_precmd() {
    builtin local -i exit_code=$?
    if (( __nodal_running )); then
      # Some directory changes bypass chpwd (such as cd -q). Report the mismatch before committing 133;D.
      if [[ $PWD != $__nodal_reported_cwd ]]; then
        __nodal_track_directory
      fi
      builtin printf '\e]133;D;%d\a' "$exit_code"
      __nodal_running=0
    fi
    __nodal_track_directory
    builtin printf '\e]133;A\a'
  }

  function __nodal_preexec() {
    __nodal_track_directory
    builtin printf '\e]133;C\a'
    __nodal_running=1
  }

  builtin typeset -gi __nodal_running=0
  builtin typeset -g __nodal_reported_cwd=
  builtin autoload -Uz add-zsh-hook
  add-zsh-hook precmd __nodal_precmd
  add-zsh-hook preexec __nodal_preexec
  add-zsh-hook chpwd __nodal_track_directory
fi
