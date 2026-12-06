# minecraft-mcp

Control and world-edit a live Minecraft Java Edition world from [`omp`](https://github.com/can1357/oh-my-pi) (Oh My Pi) — including talking to your agent directly from **in-game Minecraft chat**.

Built on top of [**Fabric API MCP Server**](https://github.com/chapmanjw/minecraft-java-fabric-mcp-server) (`fabric-api-mcp-server`), which exposes:
- **`minecraft-java` (`:8765`)** — bulk block/chunk editing (`block_fill_batch`, `block_fill_region`, `block_set_state`), server-side region renders (`block_render_region`), structures, entities, commands, and event subscriptions.
- **`minecraft-java-client` (`:8766`)** — live client perception: first-person PNG screenshots (`view_capture`), crosshair target (`sense_crosshair`), and player status (`client_status`).

## What's in this repo

- [`extensions/mc-chat.ts`](extensions/mc-chat.ts) — an `omp` extension that subscribes to Minecraft's `player.chat` events, polls for messages, injects them into your active `omp` session, and relays replies back to Minecraft chat via `/tellraw`.
- [`skills/minecraft-mcp/SKILL.md`](skills/minecraft-mcp/SKILL.md) — an `omp` skill teaching the agent how to use the Minecraft MCP efficiently (batching with `block_fill_batch` / `block_fill_columns`, avoiding TOON/rate-limit/volume traps, and visual verification).
- [`examples/mcp.json`](examples/mcp.json) — example `~/.omp/agent/mcp.json` entries (disabled by default so `omp` only connects when you want it).
- [`examples/minecraft_fabric_mcp_config.json`](examples/minecraft_fabric_mcp_config.json) — optional mod config bumping `rate_limit_rpm` to `600` for polling + heavy building.

## Setup

### 1. Install Fabric + Mods (Minecraft Java 1.21.11 / 26.1–26.3)

1. Install [Fabric Loader](https://fabricmc.net/use/installer/) for your Minecraft version (e.g. `26.3`).
2. Put both matching jars into your Minecraft `mods/` folder:
   - [Fabric API](https://modrinth.com/mod/fabric-api)
   - [Fabric API MCP Server](https://modrinth.com/mod/fabric-api-mcp-server)
3. *(Optional, recommended)* Copy [`examples/minecraft_fabric_mcp_config.json`](examples/minecraft_fabric_mcp_config.json) to:
   - **macOS:** `~/Library/Application Support/minecraft/config/minecraft_fabric_mcp/config.json`
   - **Linux:** `~/.minecraft/config/minecraft_fabric_mcp/config.json`
   - **Windows:** `%APPDATA%\.minecraft\config\minecraft_fabric_mcp\config.json`

### 2. Add the MCP servers to `omp`

Add the entries from [`examples/mcp.json`](examples/mcp.json) to `~/.omp/agent/mcp.json`:

```json
{
  "mcpServers": {
    "minecraft-java": {
      "type": "http",
      "url": "http://127.0.0.1:8765/mcp",
      "enabled": false
    },
    "minecraft-java-client": {
      "type": "http",
      "url": "http://127.0.0.1:8766/mcp",
      "enabled": false
    }
  }
}
```

### 3. Install the in-game chat extension & skill

```bash
mkdir -p ~/.omp/agent/extensions ~/.omp/agent/skills/minecraft-mcp
cp extensions/mc-chat.ts ~/.omp/agent/extensions/mc-chat.ts
cp skills/minecraft-mcp/SKILL.md ~/.omp/agent/skills/minecraft-mcp/SKILL.md
```

## Usage

1. Launch Minecraft with your Fabric profile and load into a single-player world.
2. Start `omp` and enable the Minecraft MCP server(s):
   ```text
   /mcp enable minecraft-java
   /mcp enable minecraft-java-client
   ```
3. Turn on the in-game chat bridge:
   ```text
   /mc-chat on
   ```
   Or require a prefix (handy if you don't want every chat line sent to the agent):
   ```text
   /mc-chat on !ai
   ```
4. Type in Minecraft chat! The extension posts `[OMP] Thinking...` in-game, sends your message into your active `omp` session, and prints the reply back in Minecraft chat when the turn finishes.

### Commands

| Command | Description |
| --- | --- |
| `/mc-chat on [prefix]` | Start polling Minecraft chat (omit prefix to accept all plain chat) |
| `/mc-chat off` | Stop polling and unsubscribe |
| `/mc-chat status` | Show bridge connection, prefix, and subscription state |
| `/mc-chat prefix <p\|none>` | Set or clear the trigger prefix |
| `/mc-chat say <message>` | Send a message directly to Minecraft chat |

### Configuration

- Set `MC_MCP_URL` to override the default `http://127.0.0.1:8765/mcp` endpoint.

## Credits

- [chapmanjw/minecraft-java-fabric-mcp-server](https://github.com/chapmanjw/minecraft-java-fabric-mcp-server) — the Fabric MCP server mod
- [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi) — `omp` coding agent
