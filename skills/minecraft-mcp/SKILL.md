---
name: minecraft-mcp
description: Efficiently inspect, survey, and world-edit a live Minecraft Java world using the Fabric API MCP Server (minecraft-java on :8765 and minecraft-java-client on :8766). Use whenever building, clearing, terraforming, surveying chunks, or visually verifying Minecraft builds via MCP tools or Python eval scripts.
---

# Minecraft MCP — Fast & Efficient World-Editing Guide

You have access to a live Minecraft Java world via **Fabric API MCP Server**:
- **World / Server endpoint:** `http://127.0.0.1:8765/mcp` (`minecraft-java`) — block/chunk editing, scanning, renders, POIs, structures, entities, commands, events.
- **Client / Screen endpoint:** `http://127.0.0.1:8766/mcp` (`minecraft-java-client`) — `view_capture` (first-person PNG), `sense_crosshair`, `client_status`.

Both endpoints speak stateless Streamable HTTP JSON-RPC 2.0 (`method: "tools/call"`). You can call them via MCP tools directly or from Python (`eval`) for procedural generation and batching.

---

## Critical Gotchas (Read First)

1. **Responses are TOON, NOT JSON.**
   Text tool results (`result.content[0].text`) are encoded in TOON (indentation-based, YAML-like), **not** JSON. Never call `json.loads()` on tool text output — read it directly or parse lines with regex.
2. **Respect rate limits (default 60 RPM).**
   Unless the user raised `rate_limit_rpm` in `config/minecraft_fabric_mcp/config.json`, firing >60 HTTP calls/minute returns **HTTP 429**. Always prefer **one batched call** over loops, and always include 429 backoff in Python helpers.
3. **Never loop `block_get_top_y` over a dense grid.**
   Calling `block_get_top_y` per `(x, z)` in a nested loop burns the rate limit and times out. Sample sparsely (stride 4–8, ≤25 points) with `heightmap: "MOTION_BLOCKING_NO_LEAVES"` (ignores tree canopies), or inspect a wider area with `block_render_region` (`view: "top"`) or `block_scan_region`.
4. **Watch box volume caps.**
   - `block_scan_summary`: volume `<= 1,048,576` blocks (split large surveys into quadrants).
   - `block_scan_region`: volume `<= 65,536` blocks (`limit` defaults to `1024`).
   - `block_fill_region` & `block_fill_batch`: **auto-tiled server-side** past vanilla `/fill`'s 32,768 cap.

---

## Tool Selection Cheat Sheet

| Goal | Best Tool | Why |
| --- | --- | --- |
| Place a structure / multi-part build | `block_fill_batch` | Applies hundreds/thousands of fills in **one** call; auto-tiled |
| Terraform / sculpt hills, rivers, paths | `block_fill_columns` | Sends a compact heightmap + palette in **one** call |
| Single large box fill / hollow / clear | `block_fill_region` | Auto-tiled server-side |
| Huge targeted block replacement (e.g. clear trees in ±80) | `command_execute` (`/fill ... replace`) | Far fewer calls than tiling `block_replace_in_region` (check/raise `command_modification_block_limit` gamerule if needed) |
| Survey materials & bounding box of a big area | `block_scan_summary` | Server-side histogram & non-air bbox up to `1,048,576` blocks |
| Find exact coordinates of specific blocks | `block_scan_region` | Narrow to `<= 65,536` vol and pass `match_block_id` |
| Locate a village / beds / workstations | `level_poi_query` | Instant POI lookup instead of scanning blocks |
| Verify a build from any angle | `block_render_region` | Fast server-side PNG (`view: "iso"`, `"top"`, `"side"`, `"front"`) |
| See the player's actual rendered screen | `view_capture` (`:8766`) | Real first-person PNG; pass `downscale: 2` or `3` for large windows |

---

## Exact Parameter Shapes (Skip Schema Lookups)

- **`dimension`**: `"minecraft:overworld"` | `"minecraft:the_nether"` | `"minecraft:the_end"`
- **`box`** (used by `block_fill_region`, `block_replace_in_region`, `block_scan_summary`, `block_scan_region`, `block_render_region`):
  ```json
  {"from": {"x": 0, "y": 64, "z": 0}, "to": {"x": 32, "y": 96, "z": 32}}
  ```
- **`block_fill_batch`** (note: uses `[x, y, z]` **arrays** and string blockstates!):
  ```json
  {
    "dimension": "minecraft:overworld",
    "default_mode": "replace",
    "fills": [
      {"from": [0, 64, 0], "to": [10, 64, 10], "block": "minecraft:stone_bricks"},
      {"from": [0, 65, 0], "to": [10, 65, 0], "block": "minecraft:oak_stairs[facing=north,half=bottom]"}
    ]
  }
  ```
- **`block_fill_columns`** (terrain in one call):
  ```json
  {
    "dimension": "minecraft:overworld",
    "origin": {"x": 0, "z": 0},
    "width": 32,
    "length": 32,
    "floor_y": 50,
    "palette": ["minecraft:stone", "minecraft:dirt", "minecraft:grass_block", "minecraft:water"],
    "stone_index": 0,
    "height": [/* width * length ints, row-major */],
    "surface": [/* palette indices */],
    "subsurface": [/* palette indices */],
    "subsurface_depth": 3,
    "sea_level": 62,
    "water_index": 3
  }
  ```
- **`block_fill_region`** / **`block_replace_in_region`**:
  - `block` / `replacement`: `{"id": "minecraft:deepslate_bricks", "properties": {}}`
  - `target` (in `block_replace_in_region`): `"minecraft:oak_leaves"`
- **`block_render_region`**:
  - `{"dimension": "minecraft:overworld", "box": {...}, "view": "iso", "step": 1, "scale": 4}`
- **`command_execute`**:
  - `{"command": "fill 0 64 0 30 90 30 minecraft:air replace minecraft:oak_leaves"}`

---

## Fast Python Helper (for `eval` / Procedural Building)

When building procedurally in Python, define this helper once per session so you never hit unhandled 429s or JSON-decode errors on TOON:

```python
import base64, json, time, urllib.error, urllib.request

def mc_call(tool, arguments=None, port=8765, retries=6):
    url = f"http://127.0.0.1:{port}/mcp"
    payload = json.dumps({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {"name": tool, "arguments": arguments or {}},
    }).encode()
    req = urllib.request.Request(
        url,
        data=payload,
        headers={"Content-Type": "application/json", "Accept": "application/json, text/event-stream"},
    )
    for attempt in range(retries):
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                body = json.loads(resp.read().decode())
            if "error" in body:
                raise RuntimeError(body["error"])
            content = body.get("result", {}).get("content", [])
            if body.get("result", {}).get("isError"):
                raise RuntimeError(content[0].get("text", "Tool error") if content else "Tool error")
            return content  # list of {type:"text", text:"...TOON..."} or {type:"image", data:"base64"}
        except urllib.error.HTTPError as e:
            if e.code == 429 and attempt < retries - 1:
                time.sleep(2.0 * (attempt + 1))
                continue
            raise

def mc_text(tool, arguments=None, port=8765):
    blocks = mc_call(tool, arguments, port)
    return "\n".join(b["text"] for b in blocks if b.get("type") == "text")

def mc_save_render(out_path, tool, arguments=None, port=8765):
    blocks = mc_call(tool, arguments, port)
    for b in blocks:
        if b.get("type") == "image":
            with open(out_path, "wb") as f:
                f.write(base64.b64decode(b["data"]))
            return out_path
    raise RuntimeError("No image block returned")
```

## Recommended Workflow

1. **Orient fast (1–2 calls):** Call `client_status` (`:8766`) or `sense_crosshair` to get player position & facing, and `block_scan_summary` (or `level_poi_query`) to map the site.
2. **Sample terrain sparsely:** Use `block_get_top_y` with `MOTION_BLOCKING_NO_LEAVES` at stride 4–8 (or interpolate between key corners).
3. **Design & batch in Python:** Compute all walls, roofs, trims, stairs, and interiors in memory; merge adjacent identical blocks into boxes; push the entire build in **1–3 `block_fill_batch` calls** (and terrain in **1 `block_fill_columns` call**).
4. **Verify visually:** Render an isometric + top-down check with `block_render_region` (or `view_capture` on `:8766` for first-person), fix any floating blocks or clipping in one follow-up `block_fill_batch`.
