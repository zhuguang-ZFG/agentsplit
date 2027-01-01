# AgentSplit OSC 133 shell integration for bash and zsh.
if [ -n "${AGENTSPLIT_OSC133_INSTALLED:-}" ]; then return 0 2>/dev/null || exit 0; fi
AGENTSPLIT_OSC133_INSTALLED=1
__agentsplit_osc133() { printf '\033]133;%s\007' "$1"; }
__agentsplit_osc7() {
  local p="${PWD:-}"
  if [ -z "$p" ]; then return 0; fi
  if [ -n "${MSYSTEM:-}" ] && command -v cygpath >/dev/null 2>&1; then
    p="$(cygpath -m "$p" 2>/dev/null || printf '%s' "$p")"
  fi
  case "$p" in
    /*) printf '\033]7;file://localhost%s\007' "$p" ;;
    *) printf '\033]7;file:///%s\007' "$p" ;;
  esac
}
if [ -n "${ZSH_VERSION:-}" ]; then
  __agentsplit_osc133_precmd() { local code=$?; __agentsplit_osc133 "D;$code"; __agentsplit_osc133 A; __agentsplit_osc7; }
  __agentsplit_osc133_preexec() { __agentsplit_osc133 C; }
  autoload -Uz add-zsh-hook 2>/dev/null
  add-zsh-hook precmd __agentsplit_osc133_precmd 2>/dev/null
  add-zsh-hook preexec __agentsplit_osc133_preexec 2>/dev/null
  PROMPT="${PROMPT}"$'\033]133;B\007'
elif [ -n "${BASH_VERSION:-}" ]; then
  __agentsplit_osc133_precmd() { local code=$?; __agentsplit_osc133 "D;$code"; __agentsplit_osc133 A; __agentsplit_osc7; }
  case "${PROMPT_COMMAND:-}" in *__agentsplit_osc133_precmd*) ;; *) PROMPT_COMMAND="__agentsplit_osc133_precmd${PROMPT_COMMAND:+; $PROMPT_COMMAND}" ;; esac
  case "${PS0:-}" in *133\;C*) ;; *) PS0="${PS0:-}"$'\033]133;C\007' ;; esac
  PS1="${PS1}"$'\033]133;B\007'
fi
