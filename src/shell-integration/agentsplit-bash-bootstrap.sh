# Interactive non-login bash loads ~/.bashrc. Fall back to the login profile
# chain only when ~/.bashrc does not exist so profile-only setups still work.
if [ -r "$HOME/.bashrc" ]; then
  . "$HOME/.bashrc"
else
  if [ -r /etc/profile ]; then . /etc/profile; fi
  if [ -r "$HOME/.bash_profile" ]; then . "$HOME/.bash_profile"
  elif [ -r "$HOME/.bash_login" ]; then . "$HOME/.bash_login"
  elif [ -r "$HOME/.profile" ]; then . "$HOME/.profile"
  fi
fi
if [ -r "${AGENTSPLIT_OSC133_SCRIPT:-}" ]; then . "$AGENTSPLIT_OSC133_SCRIPT"; fi
