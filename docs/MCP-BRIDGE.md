# Running `forge mcp` — the bridge, llama-swap or Strata, and your harness

How to wire the three processes together on one box, and what each one has to
be told. The design and the reasoning are in `DESIGN-AGENT-LOOP.md`; this is
the runbook.

```
  harness ──MCP──▶ forge mcp ──REST+WS──▶ ForgeUI ──▶ ComfyUI ──┐
     │                  │                                       │ one GPU
     └──OpenAI API──▶ llama-swap ──▶ llama-server (the VLM) ─────┘
                          ▲
                          └── forge mcp evicts the VLM before it generates
```

---

## 1. Ports, and who talks to whom

| Process | Listens on | Talks to |
| --- | --- | --- |
| ForgeUI | `:7860` | ComfyUI (it manages that itself) |
| llama-swap | `:8080` | starts `llama-server` on a port it picks |
| `forge mcp` | `:7801` | ForgeUI, llama-swap (or Strata, §2.1) |
| your harness | — | llama-swap (completions), `forge mcp` (tools) |

Nothing here is authenticated: ForgeUI has no auth, and the bridge adds none.
Bind everything to `127.0.0.1` unless the harness is on another machine, in
which case bind only the bridge wider and leave ForgeUI and llama-swap local.

---

## 2. llama-swap

```yaml
# llama-swap.yaml
models:
  qwen-vlm:
    cmd: >
      llama-server --port ${PORT}
      --model /models/Qwen3.5-9B-Q4_K_M.gguf
      --mmproj /models/mmproj-F16.gguf
      -c 16384 -ctk q8_0 -ctv q8_0
    ttl: 1800
    unloadTimeout: 30
```

Two things worth getting right:

- **`--mmproj` is not optional for vision.** The vision tower ships as its own
  GGUF and stays at F16; without it the model loads and simply cannot see, and
  `get_output_preview` will hand it a picture it ignores.
- **`ttl` is a backstop, not the mechanism.** The bridge evicts explicitly, so
  the timer never runs during a round. It exists for the round you walked away
  from: without it the VLM stays resident, and your own next generation from
  the web UI meets a GPU that is already full. Thirty minutes is long enough
  never to interrupt thinking and short enough to have let go by the time you
  sit back down.

Start it:

```sh
llama-swap --config llama-swap.yaml --listen 127.0.0.1:8080
```

Check it the way the bridge will:

```sh
curl -s localhost:8080/running          # what is resident
curl -sX POST localhost:8080/api/models/unload   # make the GPU free
```

If `/running` returns a shape the bridge cannot read it falls back to the
configured `--llm-model` and carries on — a label is not worth failing a round
over — but it is worth looking at that output once, because it is where the
`source` on every generation comes from.

### 2.1 Or: Strata instead of llama-swap

[Strata](https://github.com/niko1221/strata) serves one model itself, with its
own load and unload, so it takes llama-swap's place rather than sitting behind
it (DESIGN-LLM-BACKENDS). Unloading ends only Strata's engine: the HTTP server
stays up and the next completion loads the model again. On the box this was
written for an unload takes about a second and a load about 25.

The bridge needs nothing from Strata's own config. It runs without an API key
by default; if yours has one, give it to the bridge through
`FORGEUI_LLM_API_KEY` (or `--llm-api-key`, which shows up in `ps`).

Check it the way the bridge will:

```sh
S=http://127.0.0.1:8080
curl -s $S/health                                     # "loaded": true, and "model"
curl -si -X POST -H 'Content-Type: application/json' "$S/unload?wait=30"
curl -s $S/health                                     # "loaded": false
time curl -si -X POST -H 'Content-Type: application/json' $S/load
```

The bridge sends that same `/unload?wait=<--llm-busy-wait>`, then reads
`/health` until `loaded` is false. A 409, or a `"status": "busy"`, means
another request was still running when the wait ran out; the round is refused
and nothing is submitted.

---

## 3. The bridge

```sh
deno task mcp \
  --http 127.0.0.1:7801 \
  --forgeui http://127.0.0.1:7860 \
  --llama-swap http://127.0.0.1:8080 \
  --llm-model qwen-vlm
```

With Strata in llama-swap's place:

```sh
deno task mcp --http 127.0.0.1:7801 --strata http://127.0.0.1:8080
```

Or build a binary once and run that:

```sh
deno task compile          # produces ./forge
./forge mcp --http 127.0.0.1:7801 --llama-swap http://127.0.0.1:8080 --llm-model qwen-vlm
```

| Flag | Why |
| --- | --- |
| `--forgeui` | default `http://127.0.0.1:7860` |
| `--llama-swap <url>` | take turns with llama-swap. **Omit it and `--strata` and the bridge never evicts anything** — correct when the LLM is not on this GPU (hosted, or another box) |
| `--strata <url>` | take turns with Strata instead (§2.1). The two are exclusive |
| `--llm-backend`, `--llm-url` | the long form of either: `--llm-backend strata --llm-url <url>` |
| `--llm-model` | the name recorded as `source`; for llama-swap also the id to unload. Without it the bridge asks (`/running`, or Strata's `/health`) and uses whatever it finds |
| `--llm-unload-timeout` | seconds the LLM may take to let go of the GPU (60) |
| `--llm-busy-wait` | Strata: seconds to let a request already running finish before refusing the round (30) |
| `--llm-reload` | Strata: `lazy` (default) leaves loading to the harness's next completion; `eager` has the bridge `POST /load` once ComfyUI has let go |
| `--llm-load-timeout` | Strata: seconds that eager load may take (45) |
| `--llm-api-key` | Strata's bearer token, only if it has one. Prefer `FORGEUI_LLM_API_KEY` |
| `--http host:port` | Streamable HTTP |
| `--stdio` | the harness launches the bridge as a subprocess instead |
| `--no-free-vram` | skip asking ComfyUI to unload after a round |
| `--progress` | relay progress notifications, one per finished job. **The model never sees these** — it is unloaded for the whole call. Turn them on if your harness renders them for you; pi does (§5.1). A heartbeat every 20 s is sent either way |
| `--timeout` | default ceiling for one round, seconds (900). The model can ask for its own with `timeout_s` |
| `--on-timeout` | what a round past that ceiling does: `finish` (default) lets the jobs end, then answers with an **error** carrying the outputs and each job's `queued_s`/`ran_s`, so you can see where the time went; `cancel` stops what is still running and answers with what finished. Neither answers while ComfyUI is still working. A client that hangs up cancels in both modes — see §4 |

A systemd unit, if you want it to come back after a reboot:

```ini
[Unit]
Description=ForgeUI MCP bridge
After=network.target

[Service]
ExecStart=/usr/local/bin/forge mcp --http 127.0.0.1:7801 \
  --forgeui http://127.0.0.1:7860 \
  --llama-swap http://127.0.0.1:8080 --llm-model qwen-vlm
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

---

## 4. Pointing the harness at it

The harness needs two connections, and they are unrelated to each other:

1. **Completions** go to llama-swap's OpenAI-compatible endpoint —
   `http://127.0.0.1:8080/v1`, model `qwen-vlm`. This is the connection that
   *reloads* the VLM after a round: llama-swap loads on demand, so the harness
   simply sending its next request is what brings the model back. Nothing has
   to ask for that.
2. **Tools** come from the bridge over MCP.

### If the harness takes an MCP server over HTTP

```json
{
  "mcpServers": {
    "forgeui": {
      "type": "http",
      "url": "http://127.0.0.1:7801/mcp"
    }
  }
}
```

### If it launches servers as subprocesses

```json
{
  "mcpServers": {
    "forgeui": {
      "command": "/usr/local/bin/forge",
      "args": [
        "mcp", "--stdio",
        "--forgeui", "http://127.0.0.1:7860",
        "--llama-swap", "http://127.0.0.1:8080",
        "--llm-model", "qwen-vlm"
      ]
    }
  }
}
```

On stdio, stdout belongs to the protocol — the bridge logs to stderr for
exactly that reason.

### The one setting that matters

**Raise the harness's MCP request timeout above your longest batch.** (In pi
that setting is `timeout`, in seconds — §5.1.) A
`generate` of six Flux images can run for minutes. While a round runs the
bridge sends a progress notification every 20 s, and pi restarts its timeout
on each one, so in pi a round normally outlives a short `timeout`; a harness
that does not do that needs the setting sized for the whole batch.

It matters because of what happens when a harness gives up. It answers the
model with an error, the model's next turn **reloads the LLM**, and if ComfyUI
were still generating the two would fill the same memory — on a box that runs
both, that locks the machine. So a call the client hangs up on is cancelled:
the bridge interrupts its jobs, waits for them to stop, frees VRAM, and only
then is the GPU anyone's. A round that runs long while the client is still
listening is what `--on-timeout` decides: `finish` (the default) lets it end
and answers with an error to investigate; `cancel` stops it at `--timeout`.

---

## 5. pi, end to end

[pi](https://github.com/earendil-works/pi) is the harness this was built
against. Four pieces have to line up; the rest of its setup is untouched.

### 5.1 MCP is built in

pi has had an MCP client of its own since 1.0 — no extension to install. Put
the bridge in `~/.pi/agent/mcp.json` (or `.pi/mcp.json` to keep it per
project):

```json
{
  "mcpServers": {
    "forgeui": {
      "url": "http://127.0.0.1:7801/mcp",
      "exposure": "direct",
      "timeout": 1800
    }
  }
}
```

`pi mcp add forgeui --url http://127.0.0.1:7801/mcp --exposure direct` writes
all of that but `timeout`, which it has no flag for — add that line by hand.

Both keys after `url` matter:

- **`exposure: "direct"`** declares each of the bridge's tools to the model as
  a real tool, `mcp__forgeui__generate` and so on. The default, `codemode`,
  declares none of them: the model has to write a script that finds them with
  `searchTools()` first — an extra round trip, and it wastes the tool
  descriptions. Fourteen tools is the small set `direct` is for.
- **`timeout`** is §4's "one setting that matters", by its real name. It is in
  *seconds*, per request, and defaults to 60; a round runs for minutes. 30
  minutes here. A progress notification restarts it, but with `--progress`
  (§3) the bridge sends one only as each job finishes, so size it for the
  whole batch anyway.

Nothing else needs saying: the built-in client keeps the connection between
rounds and reconnects on the next call if it drops, and it speaks the
2025-11-25 protocol, which the bridge serves through its handler's
`legacy: 'stateless'` default. `pi mcp list` connects and prints the tools —
the quickest check that the two can talk:

```text
forgeui: connected, 14 tools (direct, global)
```

An installed extension that registers its own `/mcp` command replaces this
built-in support entirely, and pi then does not read `mcp.json` at all. If
`pi mcp list` shows the bridge but a session has no `mcp__forgeui__*` tools,
look at `pi list` for one.

The bridge does not use MCP's *tasks* (the long-running-request extension),
and nothing in this loop needs them: `generate` is one ordinary `tools/call`
held open for the whole round, and `wait: false` covers a client that cannot
wait (§4). No tool declares `execution.taskSupport`, so a client without
tasks — pi's included — loses nothing.

### 5.2 llama-swap has to own llama-server

This is the part that is easy to miss. **The bridge cannot evict a process
llama-swap does not own.** If pi keeps talking to a `llama-server` you started
yourself, eviction silently does nothing and ComfyUI meets a full GPU.

A launch script that starts `llama-server` directly:

```sh
llama-server --model "${MODEL_FILE}" --alias "${ALIAS}" \
  --host 127.0.0.1 --port "${LLAMA_PORT}" \
  --ctx-size "${LLAMA_CTX}" --no-context-shift \
  --n-gpu-layers 99 --flash-attn on --jinja &
```

becomes a llama-swap entry, with the same flags:

```yaml
# llama-swap.yaml
models:
  qwen3.8-27b:                     # this key is what pi asks for
    cmd: >
      llama-server
      --model /models/Qwen3.8-27B-UD-Q6_K_L.gguf
      --mmproj /models/Qwen3.8-27B-mmproj-F16.gguf
      --alias qwen3.8-27b
      --host 127.0.0.1 --port ${PORT}
      --ctx-size 32768 --no-context-shift
      --n-gpu-layers 99 --flash-attn on --jinja
    ttl: 1800
    unloadTimeout: 30
```

Two edits to the command itself: `--port ${PORT}` instead of a fixed one —
llama-swap assigns it — and no trailing `&`, because llama-swap owns the
lifecycle now.

**`--mmproj` is the flag that makes the loop a loop.** Qwen3.8-27B is a native
vision-language model, but llama.cpp ships the vision tower as its own GGUF and
does not load it unless told. Without it the model writes prompts and is blind
to `get_output_preview`: it will generate happily and never see what it made.
Keep the projector at F16 — it is under a gigabyte and quantising it is what
degrades visual grounding first.

### 5.3 The launcher

```sh
llama-swap --config llama-swap.yaml --listen 127.0.0.1:8080 &

forge mcp --http 127.0.0.1:7801 \
  --forgeui http://127.0.0.1:7860 \
  --llama-swap http://127.0.0.1:8080 \
  --llm-model qwen3.8-27b &

exec pi \
  --provider local \
  --model qwen3.8-27b \
  --session-dir "$OUTPUT_DIR/sessions"
```

`--llm-model` is the llama-swap key, and it is also what lands in the gallery:
every generation from this loop records `source: llm:qwen3.8-27b`.

### 5.4 `models.json`

```json
{
  "providers": {
    "local": {
      "baseUrl": "http://localhost:8080/v1",
      "api": "openai-completions",
      "apiKey": "local",
      "compat": {
        "supportsDeveloperRole": false,
        "supportsReasoningEffort": false,
        "maxTokensField": "max_tokens"
      },
      "models": [
        {
          "id": "qwen3.8-27b",
          "name": "Qwen 3.8 27B (local)",
          "reasoning": true,
          "input": ["text", "image"],
          "inputLimits": {
            "images": {
              "resize": { "maxWidth": 1024, "maxHeight": 1024, "jpegQuality": 85 }
            }
          },
          "contextWindow": 32768,
          "maxTokens": 8192
        }
      ]
    }
  }
}
```

Five things in there are deliberate:

- **`baseUrl` points at llama-swap**, not at a llama-server you launched. If
  llama-swap takes the port llama-server used to have, this line does not
  change at all — and pi sending its next completion here is what *reloads* the
  model after a round. That reload is the whole of "waking the LLM back up".
- **`id` must equal the llama-swap model key.** A `.gguf` filename works, but
  the id is also what the bridge records as `source`, so a clean name is worth
  it: `llm:qwen3.8-27b` reads better in the gallery than
  `llm:Qwen3.8-27B-UD-Q6_K_L.gguf`. Change it in both places or neither.
- **`input: ["text", "image"]` is required for the critique half.** Without it
  pi will not send `get_output_preview`'s picture to the model, and `--mmproj`
  will have been for nothing. Both halves are needed; neither is sufficient.
- **`inputLimits.images.resize` is a second line, not the first.**
  `get_output_preview` already arrives at 768px (`max_edge` moves it) as long
  as ForgeUI's machine has ffmpeg; without ffmpeg it says so and returns the
  full frame, and this is what keeps a 1024² PNG from costing a lot of vision
  tokens.
- **`contextWindow` must match `--ctx-size`, not the model's spec sheet.**
  Qwen3.8-27B is documented at 256K, but llama.cpp only allocates what
  `--ctx-size` asks for; declaring 200000 against a 32768 server means pi packs
  prompts the server rejects. Keep `maxTokens` well under `contextWindow` too,
  or there is no room left for the input.

One note on VRAM: at Q6_K this model is 23–26GB, which is essentially the whole
card. That is not a problem here — it is the reason the eviction exists — but
it does mean the loop will not work at all if llama-swap is not in the path.

---

## 6. Checking it works, without an LLM

The bridge is a normal MCP server, so `curl` is a fine client. Note that the
2026-07-28 binding mirrors the method and tool name into headers:

```sh
META='"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28",
"io.modelcontextprotocol/clientInfo":{"name":"curl","version":"0"},
"io.modelcontextprotocol/clientCapabilities":{}}'

# what tools exist
curl -sX POST localhost:7801/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2026-07-28' \
  -H 'Mcp-Method: tools/list' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\",\"params\":{$META}}"

# is the GPU free?
curl -sX POST localhost:7801/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2026-07-28' \
  -H 'Mcp-Method: tools/call' -H 'Mcp-Name: gpu_status' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{$META,\"name\":\"gpu_status\",\"arguments\":{}}}"
```

A round, start to finish:

```sh
curl -sX POST localhost:7801/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2026-07-28' \
  -H 'Mcp-Method: tools/call' -H 'Mcp-Name: generate' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{$META,
       \"name\":\"generate\",\"arguments\":{
         \"project\":\"herons\",\"note\":\"round 1\",
         \"jobs\":[{\"workflow_id\":\"krea2\",\"params\":{\"prompt\":\"a heron in reeds\"}}]}}}"
```

Watch llama-swap's log while that runs: you should see `/running` read, then
the unload, then nothing until the round ends.

### 6.1 Chaining: picture, take, video

The round comes back with its outputs named, so the next call can point at
one. `attach_input` puts it in the input store and gives back the value a
media param binds to:

```sh
call() {  # call <tool> <json arguments>
  curl -sX POST localhost:7801/mcp \
    -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' \
    -H 'MCP-Protocol-Version: 2026-07-28' \
    -H 'Mcp-Method: tools/call' -H "Mcp-Name: $1" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":9,\"method\":\"tools/call\",
         \"params\":{$META,\"name\":\"$1\",\"arguments\":$2}}"
}

# 1. a first frame                        -> jobs[0].outputs[0].id
call generate '{"jobs":[{"workflow_id":"krea2","params":{"prompt":"a cactus creature"}}]}'
# 2. a take                               -> jobs[0].outputs[0].id
call generate '{"jobs":[{"workflow_id":"breeze-tts-design","params":{
  "voice":"a low, unhurried voice","text":"Nothing grows out here but me."}}]}'
# 3. both into the store                  -> .value, and .duration_s for the clip
call attach_input '{"output_id":"<frame id>"}'
call attach_input '{"output_id":"<take id>"}'
# 4. the video. duration is the clip rounded UP to the param's step (0.5)
call generate '{"jobs":[{"workflow_id":"ltx2-ia2v","params":{
  "image":"<frame value>","audio":"<take value>",
  "prompt":"the creature talks to the camera","duration":6.5}}]}'
```

`attach_input` also takes `{"file":"/path/on/the/bridge/photo.png"}`, for
reference media that was not made here. The path is read by the **bridge**,
not by ForgeUI, so it is a path on whichever machine runs `forge mcp`.

`add_model_sample` takes the same two sources and puts the picture on a
model's page instead, as dropping a file there or **Save as sample** does:
`{"model":"<name>","file":"/path/on/the/bridge/photo.png"}`, or `output_id`
for something made here, which keeps its params.

The file that `attach_input` attaches is the real one, hardlinked — not the downscaled
picture `get_output_preview` returns. That one is for looking at.

Two tools hand media to the model, and the split is deliberate:

- **`get_output_preview`** — the convenient one. A picture as a JPEG and a
  video as a small MP4, fitted inside `max_edge` (768 by default). Cheap
  enough to call on every output of a round. Audio has no preview.
- **`get_output_file`** — the output itself, byte for byte: the PNG, the full
  video, the audio take. Inline up to 32 MB; with `save_to` it is written to a
  path on the bridge's machine instead, which is how a finished video leaves.

MCP has image and audio content blocks but none for video, so both tools send
a clip as an embedded resource: `{"type":"resource","resource":{"uri",
"mimeType":"video/mp4","blob"}}`. Whether the model can watch it is up to the
harness and the model; most VLMs cannot, and the preview is still the cheap
way to hand one to a person. pi saves such a clip to a temporary file and
tells the model its path; an audio block reaches the model only as a
placeholder, so in pi a take is something to `save_to`, not to listen to.

---

## 7. When it goes wrong

| Symptom | Cause |
| --- | --- |
| `refusing to submit into an OOM` | llama-swap said it unloaded but `/running` still lists the model after `unloadTimeout`. Raise `unloadTimeout`, or look at whether the model is wedged |
| ComfyUI OOMs anyway | something reloaded the VLM mid-round. **While a batch is running, nothing else may talk to llama-swap** — one client only |
| `upstream command exited prematurely` when llama-swap starts the model | the GPU is still full. Check `nvidia-smi`: if ComfyUI is holding the weights, the bridge could not free them — look for `could not free ComfyUI's VRAM` on its stderr, and confirm `POST /api/system/free_vram` answers `{"freed": true}`. As a one-off, `curl -XPOST <comfy>/free -d '{"unload_models":true,"free_memory":true}'` |
| `source` reads `llm:unknown` | the bridge could not reach llama-swap (or Strata) and had no `--llm-model`. Harmless, but pass `--llm-model` |
| `Strata is still answering another request after 30s` | something else was mid-completion when the round started. Nothing was submitted; retry, or raise `--llm-busy-wait` |
| `Strata still has its model loaded … after unload` | `/unload` answered but `/health` kept saying `loaded: true`. Check Strata's log for an engine that would not stop |
| `Strata did not load again after the round` on stderr | only with `--llm-reload eager`; the next completion tries again. A 503 here usually means ComfyUI is still holding VRAM against Strata's `min_free_vram_mib` |
| `forge mcp` exits 2 straight away | a flag combination that cannot mean anything — both `--llama-swap` and `--strata`, or a Strata-only flag with llama-swap. The message names it |
| The model "sees" nothing | `--mmproj` missing from the llama-swap `cmd`, **or** `input: ["text","image"]` missing from `models.json` — both are needed (§5.2, §5.4) |
| Eviction seems to do nothing | llama-swap is not the thing that started `llama-server` (§5.2) |
| pi packs a prompt the server rejects | `contextWindow` in `models.json` exceeds `--ctx-size` (§5.4) |
| The tool call dies after N seconds | the harness's MCP timeout, not the bridge. §4; in pi, a missing `timeout` is 60 seconds (§5.1) |
| stderr: `the client abandoned a generate call…` | the harness hung up: you pressed Esc, or its timeout fired despite the heartbeat (no `progressToken` sent, or a harness that does not restart its timeout on progress). The bridge cancelled the round's jobs so the LLM's reload does not land on a GPU ComfyUI is still using; raise `timeout` above your longest round |
| `generate` answers with an error, `timed_out.action: "finished"` | the round ran past `--timeout` (or `timeout_s`) and was left to finish (`--on-timeout finish`). The outputs are there; each job's `queued_s` and `ran_s` say whether it waited behind other work or was slow itself |
| pi has no `mcp__forgeui__*` tools | `exposure` is not `direct`, or an installed extension that registers `/mcp` has replaced the built-in MCP support (§5.1) |
| `Mcp-Method header is absent` | you are hand-rolling a client; the 2026-07-28 HTTP binding mirrors `method` and `params.name` into headers |
| Images are enormous in context | the model called `get_output_file` rather than `get_output_preview`, or ForgeUI's machine has no ffmpeg — the preview then says `max_edge … was not applied`. Install ffmpeg where ForgeUI runs, or resize client side: `inputLimits.images.resize` in `models.json` (§5.4) |
