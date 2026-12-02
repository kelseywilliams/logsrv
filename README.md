# logsrv

A small, locked-down logging service for apps that run under Docker Compose. The apps write structured records to stdout. Vector checks every record against a strict schema, Loki stores the ones that pass, and Grafana shows them. An MCP client, such as an AI assistant, can query the logs read-only through Grafana's MCP server.

```
app ── stdout: records ──┐
    └─ stderr: human text ┴─▶ Docker json-file log (per container, size-capped)
                                 │ read-only
                                 ▼
                              Vector: unwrap.vrl → validate.vrl
                                 ├─ stderr, unlabelled containers, successful health checks ─▶ dropped
                                 ├─ valid record ─▶ Loki ◀── Grafana ◀── mcp-grafana ◀── MCP client
                                 └─ invalid line ─▶ Loki: a note {reason, container}; the line stays in docker logs
```

## How it works

- **Apps log to stdout and stderr only.** stdout carries records, one JSON object per line. stderr carries human text (messages, stack traces), which stays in `docker logs` and is never stored anywhere else.
- **Vector reads Docker's own container logs** through a read-only mount of `/var/lib/docker/containers`. It never uses the Docker socket.
- **A container takes part only if it has the label `logging.service: <name>`.** Docker stamps that label onto every log line itself, so an app can't claim to be a different service. Vector ignores containers without the label.
- **Only records that pass the schema reach Loki.** Every string in a record has to come from a fixed list or match a fixed format, so no free text can get through. A line that fails becomes a short note with a reason and a container ID. The original line stays only in `docker logs`.
- **Retention is set in Loki's config:** 30 days by default, and 365 days for `warn` and `error` records.

## Adding a service

1. **Label the container and cap its Docker log** in the app's compose file:

   ```yaml
   labels:
     logging.service: myapp
   logging:
     driver: json-file
     options:
       labels: logging.service   # Docker copies this label onto every log line
       max-size: "10m"
       max-file: "3"
   ```

2. **List its allowed routes and events** in `vector/allowed.csv`, then restart Vector.
3. **Write only records to stdout,** in the format below. Run `node` (or the app's binary) directly in the Dockerfile. `npm start` prints its own lines to stdout.
4. **Keep secrets out of environment variables.** Docker stores a container's environment where Vector can read it, so pass secrets as files (`secrets:`, read from `/run/secrets`).

## Record format (schema v1)

| Field | Type | When | Rule |
|---|---|---|---|
| `timestamp` | string | always | ISO 8601 UTC with milliseconds, e.g. `2026-01-01T12:00:00.123Z` |
| `level` | string | always | `error`, `warn`, `info` or `debug` |
| `service` | string | always | must equal the container's `logging.service` label |
| `type` | string | always | `http` or `srv` |
| `log_id` | string | always | `<12-hex container ID>-<16 hex>`. The first part must be the container's real short ID, which is its default hostname |
| `method` | string | `http` | `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS` |
| `route` | string | `http` | a route pattern listed for this service in `allowed.csv`, never the raw URL |
| `status` | int | `http` | 100–599 |
| `latency_ms` | int | `http` always, `srv` optional | a whole number ≥ 0 |
| `event` | string | `srv` | an event listed for this service in `allowed.csv` |
| `error_code` | int | `warn` and `error` only | 100–255. What each code means is in `codes.json` |

A record with any other key is rejected. `/healthz` and `/readyz` records with a status below 400 are dropped as noise.

## Files

| File | What it is |
|---|---|
| `codes.json` | **Source of truth for error codes:** level, type, status, where each is used, and a title. Apps can keep a copy, so their logging code can look up a code's level and status |
| `vector/allowed.csv` | **Source of truth for the strings a record may contain:** each service's allowed routes and events, as `service,field,value` rows. This is the security boundary |
| `vector/unwrap.vrl` | Docker's line format → `{service, container, time, line}`. Drops stderr and unlabelled containers. The only Docker-specific step; on Kubernetes, only this file changes |
| `vector/validate.vrl` | Schema v1. Produces a valid record or a note, or drops successful health checks |
| `vector/vector.yaml` | The pipeline: one file source, the two steps above, one Loki sink with a disk buffer |
| `vector/tests.yaml` | `vector test` cases for both VRL files |
| `loki/loki-config.yaml` | Storage and retention |
| `grafana/provisioning/` | The Loki datasource and a starter dashboard |
| `scripts/codes-table.js` | Checks `codes.json` and `allowed.csv`, then prints Markdown tables of events and error codes |
| `docker-compose.yaml` | Vector, Loki, Grafana and mcp-grafana, locked down |

## Making Modifications

- **Adding a route or event:**
  1. Add a row to `vector/allowed.csv`.
  2. Run the checks below.
  3. Run `docker compose restart vector`.

  Until the row exists, records that use the route or event become notes.
- **Adding or changing an error code:**
  1. Edit `codes.json`.
  2. Run `npm run codes-table`.
  3. Update every app's copy of `codes.json`. Use `cmp` to check that a copy is current.
- **Retention:** edit `retention_period` and `retention_stream` in `loki/loki-config.yaml`.
- **The dashboard:** edit `grafana/provisioning/dashboards/json/site.json`. Edits made in Grafana's UI are turned off.
- **Rules for the VRL files:**
  - Never use `!`. That way a program that compiles can't fail at runtime.
  - Use `abort` only to drop a line on purpose.

## Verification

These checks catch a broken config before it reaches the server. Run them from this folder on any machine with Docker:
- after changing anything in `vector/` or `loki/`, `codes.json`, `allowed.csv` or `docker-compose.yaml`
- after pulling newer images

None of them starts the stack. Each check runs a throwaway container (`docker run --rm`) with the config folder mounted read-only, or only reads files. It exits 0 when the config is good. When it isn't, the check prints the error and exits non-zero.

**1. Vector's config is valid**

```sh
docker run --rm -v "$PWD/vector:/etc/vector:ro" timberio/vector:latest-alpine validate --no-environment /etc/vector/vector.yaml
```

This parses `vector.yaml`, compiles `unwrap.vrl` and `validate.vrl`, and checks that the source, transforms and sink connect. A VRL mistake fails here, including a call that can fail without being handled. `--no-environment` skips the checks that need the real server, such as whether the log folder exists and whether Loki answers.

**2. The VRL behaves as expected**

```sh
docker run --rm -v "$PWD/vector:/etc/vector:ro" timberio/vector:latest-alpine test /etc/vector/vector.yaml /etc/vector/tests.yaml
```

This feeds each case in `tests.yaml` through the two VRL steps and compares the result with what the case expects. The cases cover valid records, every rejection reason, and the lines that are dropped (stderr, unlabelled containers, successful health checks). The checks use the real `allowed.csv`, so removing a row that a test relies on fails here too. When you change a VRL file, add or update a case for the change.

**3. Loki's config is valid**

```sh
docker run --rm -v "$PWD/loki:/etc/loki:ro" grafana/loki -config.file=/etc/loki/loki-config.yaml -verify-config
```

This loads `loki-config.yaml`, checks it, and exits without starting Loki. It catches unknown keys and invalid values.

**4. The compose file is valid**

```sh
docker compose config --quiet
```

This parses `docker-compose.yaml` and merges the shared `x-locked-down` block into each service. On success it prints nothing.

**5. Error codes and allowed strings agree**

```sh
npm run codes-table > /dev/null
```

This checks that `codes.json` has the right shape, and that every route or event a code names is listed in `allowed.csv` for one of that code's services. The tables it prints are thrown away here; only the exit code matters. Run it without `> /dev/null` to get the Markdown tables.

**On Windows (Git Bash):** put `MSYS_NO_PATHCONV=1` in front of each `docker run` command, and use `$(pwd -W)` instead of `$PWD`. Without these, Git Bash rewrites the container paths into Windows paths and the mounts break.

## Running it

1. **Create the secret files** in `secrets/`, which git ignores. Each must be readable only by the user its container runs as:

   ```sh
   mkdir -p secrets
   openssl rand -base64 24 | sudo tee secrets/grafana_admin_password > /dev/null   # Grafana runs as uid 472
   openssl rand -hex 32 | sudo tee secrets/mcp_server_token > /dev/null             # what MCP clients must send
   sudo touch secrets/grafana_mcp_token                                              # filled in at step 4
   sudo chown 472 secrets/grafana_admin_password                                     # Grafana runs as uid 472
   sudo chown 1000 secrets/grafana_mcp_token secrets/mcp_server_token                # mcp-grafana runs as uid 1000
   sudo chmod 400 secrets/*
   ```

2. **Start it:** `docker compose up -d`. `restart: unless-stopped` brings it back after a reboot.
3. **Open Grafana** through an SSH tunnel, then go to `http://localhost:3000` and log in as `admin`:

   ```sh
   ssh -L 3000:127.0.0.1:3000 <user>@<host>
   ```

4. **Turn on MCP access:**
   1. In Grafana, create a service account with the **Viewer** role, and a token for it.
   2. Write the token into `secrets/grafana_mcp_token`.
   3. Run `docker compose restart mcp-grafana`.
   4. Connect the MCP client to `http://mcp-grafana:8000/mcp`, sending the header `Authorization: Bearer <contents of secrets/mcp_server_token>`. The client's container has to join the external network `mcp`. For Claude Code:

      ```sh
      claude mcp add --transport http grafana http://mcp-grafana:8000/mcp --header "Authorization: Bearer <token>"
      ```

To query Loki directly from the host:

```sh
docker compose exec vector wget -qO- 'http://loki:3100/loki/api/v1/query_range?query=%7Bservice%3D~%22.%2B%22%7D&since=1h'
```

## Security

- **Loki has no published port.** It sits only on the internal `logs` network, which is the only reason running it without authentication is acceptable. Its delete API is off.
- **Grafana listens on `127.0.0.1:3000` only.** Docker's published ports skip host firewalls like ufw, so never publish it on `0.0.0.0`. That localhost binding only holds on Docker Engine 28 or newer, so use 28 or newer.
- **Vector is locked down:**
  - its root filesystem is read-only, and so is the log mount
  - it has no Linux capabilities and can't gain privileges
  - its API is off
  - its only network is the internal `logs` network, so the only place it can send anything is Loki
- **An MCP client reaches only `mcp-grafana`.** It's on the internal `mcp` network and nothing else, so it can't reach Grafana or Loki directly. It also has to send a bearer token, so a container that joins `mcp` by mistake still gets nothing. The client never sees the Grafana token, and the Viewer role makes all access read-only.
- **No container gets a secret through an environment variable.**

## Notes

- **Vector logs `ignoring file too small to fingerprint`** for a container whose log is still empty. The warning stops once that container writes its first line.
- **Loki adds `service_name` and `detected_level`** to each stream by itself. They're harmless.
- **mcp-grafana returns 403 without logging anything** when a request's Host header isn't on its allowed list. This is its DNS-rebinding protection, and it runs before the token check. Clients reach it as `mcp-grafana:8000`, so that exact value is in `--allowed-hosts`. Never use `*`.
- **mcp-grafana uses streamable HTTP (`/mcp`), not SSE.** Over SSE, an idle stream drops and the client resends tool calls without a new handshake, so every call fails with `method "tools/call" is invalid during session initialization`.
- **Images use their latest tags.** After pulling a newer image, run the checks again.
