# AgentSplit OSC 133 integration for fish.
if functions -q fish_prompt
    functions --copy fish_prompt __agentsplit_original_fish_prompt
else
    function __agentsplit_original_fish_prompt
        printf '%s> ' (prompt_pwd)
    end
end
function __agentsplit_osc7
    set -l p "$PWD"
    if type -q cygpath
        set p (cygpath -m "$PWD" 2>/dev/null)
        if test (count $p) -eq 0
            set p "$PWD"
        end
    end
    if string match -q '/*' -- "$p"
        printf '\033]7;file://localhost%s\007' "$p"
    else
        printf '\033]7;file:///%s\007' "$p"
    end
end
function fish_prompt
    __agentsplit_osc7
    printf '\033]133;A\007'
    __agentsplit_original_fish_prompt
    printf '\033]133;B\007'
end
function __agentsplit_preexec --on-event fish_preexec
    printf '\033]133;C\007'
end
function __agentsplit_postexec --on-event fish_postexec
    printf '\033]133;D;%s\007' $status
end
