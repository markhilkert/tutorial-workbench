# Private lesson chat service

The optional chat process listens on loopback port `18402` and serves only
`/api/lesson-chat`. Course pages remain static standalone HTML on the existing
HTTPS origin. Host-operator-managed Tailscale Serve routing forwards this one API path to
the process and leaves the other course routes in place.
The process is repository-only macOS host code, not part of the npm archive.
Ordinary hosted and standalone builds omit the chat client. The host operator
selects `--chat-service` only for a private preview build.

## Local configuration

Keep the host, origin, and course allowlist in the ignored
`.local/lesson-chat/config.json` file. The service refuses configuration outside
that directory and does not provide a default course allowlist.

```json
{
  "allowedHost": "<private-tailnet-name>:8443",
  "allowedOrigin": "https://<private-tailnet-name>:8443",
  "allowedCourseIds": ["<rust-course-id>", "<pagecraft-course-id>"],
  "port": 18402
}
```

Create the local directory and protect the configuration file:

```sh
mkdir -p .local/lesson-chat
chmod 700 .local/lesson-chat
${EDITOR:-vi} .local/lesson-chat/config.json
chmod 600 .local/lesson-chat/config.json
```

The configured Host must exactly match the HTTPS origin authority, including
port. The course IDs are an explicit allowlist; the service has no wildcard or
fallback course behavior.

## Start and check

Run the service from the repository root on the signed-in Mac:

```sh
node src/chat/privateServer.mjs
```

The process binds only to `127.0.0.1`. It requires the signed-in Codex CLI and
the tested macOS `sandbox-exec` runner. It exits on other platforms and never
falls back to an unrestricted CLI invocation.

After the host operator configures the Tailscale route, it must preserve the same
path on both sides of the proxy:

```sh
tailscale serve --bg --https=8443 --set-path=/api/lesson-chat http://127.0.0.1:18402/api/lesson-chat
```

Check the local process without starting a model request. Replace the two
placeholders with the values from the ignored config:

```sh
curl --include --request GET \
  --header 'Host: <private-tailnet-name>:8443' \
  --header 'Origin: https://<private-tailnet-name>:8443' \
  http://127.0.0.1:18402/api/lesson-chat
```

The expected response is `405 Method Not Allowed` with `Allow: POST`. That
confirms the process and route are active; a real chat answer requires an
explicit learner send. The same GET through the HTTPS origin checks Serve path
and Host/Origin forwarding.

Stop the process with Control-C. The host operator removes the chat path
separately; stopping this process does not change the existing course routes.
Moved `file://` pages disable chat. Chat-enabled standalone output must be
served from the configured HTTPS origin.

## Isolation boundary

Each explicit send creates one ephemeral Codex invocation with a fixed
`gpt-6-sol` model, strict settings, Codex tool network access disabled, and an
empty temporary working directory. The provider request itself still uses the
signed-in account's network connection. The named `tutor` filesystem permission exposes
only that working directory as a read-only workspace. Shell, unified execution,
browser, image, plugin, app, code-mode, skill, and search surfaces are disabled;
unknown tool events fail the request. The prompt contains only validated course
IDs, learner text, visible lesson context, and prior chat turns. Startup errors,
CLI stderr, raw event errors, and local paths are never returned to the browser.

On macOS, the outer sandbox denies child-process creation and blocks reads of
`AGENTS.md`, `AGENTS.override.md`, and `SKILL.md`. The named Codex permission
limits model file tools to the empty workspace, while disabled tool surfaces
prevent the model from asking Codex to read or execute other files. This tested
preview is not a separate OS account or a general operating-system deny-read
boundary for the Codex process itself. The service refuses other platforms
instead of running Codex without these restrictions.
