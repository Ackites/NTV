# Chooses how the npm publishes of .github/workflows/sdk.yml authenticate. Sourced, not executed,
# so the exports reach the npm commands after it:
#
#   . ./.github/scripts/npm-auth.sh
#
# npm has two ways to authenticate, and it prefers the first:
#
#   - trusted publishing (OIDC): npm exchanges the workflow's short-lived id-token for a publish
#     token. Nothing to store, and provenance is attested automatically. It needs a trusted publisher
#     configured for the package, which can only be done once the package exists.
#   - a token in NODE_AUTH_TOKEN: for the very first publish of a package, before there is anything
#     to configure a trusted publisher on.
#
# The npm CLI detects an OIDC environment by ACTIONS_ID_TOKEN_REQUEST_URL / _TOKEN and then uses it,
# which would fail for a package that has no trusted publisher yet. So when a token is given it is
# used and those two variables are cleared, making the choice deterministic instead of depending on
# npm's fallback behaviour.
#
# No `set -e`/`-u` here: being sourced, it would change the options of the step that sources it.

if [ -n "${NPM_TOKEN:-}" ]; then
  echo "npm: publishing with NPM_TOKEN (no provenance; configure a trusted publisher afterwards)"
  export NODE_AUTH_TOKEN="$NPM_TOKEN"
  unset ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_ID_TOKEN_REQUEST_TOKEN
else
  echo "npm: publishing with trusted publishing (OIDC)"
  unset NODE_AUTH_TOKEN || true
fi
