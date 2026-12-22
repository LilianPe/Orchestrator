#!/bin/sh
# Container entrypoint: checks the engine is rootless, puts the install where the engine sees it, then runs the command (factory up by default).
set -e
# Whoever holds this engine's socket holds what the engine holds: on a rootful engine, root on the host.
if [ -n "$FACTORY_CONTAINER_CLI" ] && [ "$FACTORY_ALLOW_ROOTFUL_ENGINE" != "1" ]; then
  errors="$(mktemp)"
  status=0
  options="$("$FACTORY_CONTAINER_CLI" info --format '{{.SecurityOptions}}' 2>"$errors")" || status=$?
  error="$(cat "$errors")"
  rm -f "$errors"
  [ -z "$error" ] || printf '%s\n' "$error" >&2
  if [ "$status" -ne 0 ]; then
    # A socket it may not open, said by the CLI itself; any other failure says nothing of rights (ORC-521).
    case "$error" in
    *"permission denied while trying to connect"*)
      echo "Permission denied on the engine socket (FACTORY_ENGINE_SOCKET on the server): factoryd reaches it through group 0, and it belongs to another group, usually the server's docker group. Set {\"group\": \"root\"} in ~/.config/docker/daemon.json of the rootless engine's user, restart the engine (systemctl --user restart docker), then run docker compose up -d. FACTORY_ENGINE_SOCKET must be the rootless socket, not /var/run/docker.sock on the server. See docs/deployment.md, \"The engine socket\"." >&2
      ;;
    *)
      echo "Engine unreachable through $FACTORY_CONTAINER_CLI: check that the rootless engine is running and that FACTORY_ENGINE_SOCKET is its socket." >&2
      ;;
    esac
    exit 1
  fi
  case " $(printf '%s' "$options" | tr -d '[]') " in
    *" name=rootless "*) ;;
    *)
      echo "Moteur non rootless ($options) : son socket donnerait root sur l'hôte. Sur un poste de développement seulement : FACTORY_ALLOW_ROOTFUL_ENGINE=1." >&2
      exit 1
      ;;
  esac
fi
# The engine resolves a runner's mounts on the host, where the image's files are not: the install goes where it sees them.
if [ -n "$FACTORY_INSTALL_DIR" ]; then
  target="$FACTORY_INSTALL_DIR/$(cat .install-id)"
  if [ ! -d "$target" ]; then
    rm -rf "$target.tmp"
    mkdir -p "$target.tmp"
    cp -a . "$target.tmp/"
    mv "$target.tmp" "$target"
  fi
  cd "$target"
fi
if [ -z "$ANTHROPIC_API_KEY$CLAUDE_CODE_OAUTH_TOKEN$CLAUDE_TOKEN_1$CLAUDE_TOKEN_2" ]; then
  echo "Attention : aucune authentification de Claude Code (ANTHROPIC_API_KEY, CLAUDE_TOKEN_1...) : les runs échoueront." >&2
fi
exec "$@"
