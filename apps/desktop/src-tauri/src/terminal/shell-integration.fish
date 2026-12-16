# Nodal Studio Fish shell integration (OSC 7 directory + OSC 133 command marks).
if status is-interactive; and not set -q __nodal_fish_integration_loaded
    set -g __nodal_fish_integration_loaded 1
    set -g __nodal_running 0

    function __nodal_report_directory
        set -l encoded (string escape --style=url -- "$PWD" | string replace -a '%2F' '/')
        printf '\e]7;file://localhost%s\a' "$encoded"
    end

    function __nodal_preexec --on-event fish_preexec
        set -g __nodal_running 1
        __nodal_report_directory
        set -l first_line (string split -m 1 \n -- "$argv[1]")[1]
        set -l clipped (string sub -l 140 -- "$first_line")
        set -l encoded (string escape --style=url -- "$clipped")
        printf '\e]133;C;cmd=%s\a' "$encoded"
    end

    function __nodal_postexec --on-event fish_postexec
        set -l exit_code $status
        if test "$__nodal_running" = "1"
            __nodal_report_directory
            printf '\e]133;D;%d\a' "$exit_code"
            set -g __nodal_running 0
        end
    end

    function __nodal_prompt --on-event fish_prompt
        __nodal_report_directory
        printf '\e]133;A\a'
    end
end
