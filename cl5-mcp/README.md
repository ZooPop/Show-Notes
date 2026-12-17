# CL5 MCP: let Claude run your Yamaha CL console

An [MCP](https://modelcontextprotocol.io) server that gives Claude (Claude Desktop or Claude Code) hands on a **Yamaha CL5** (also CL3, CL1, and the QL series). You can say things like:

* "What's on the desk? List the inputs."
* "Bring the pastor's mic up to -5 over 3 seconds."
* "Mute the choir mics." / "Unmute Vox 2."
* "Give the drummer more bass in their IEMs: bass DI to mix 1, up 3 dB."
* "Is anything coming through the drummer's IEM mix? Is anything clipping?"
* "Recall scene 12."
* "Rename input 14 to Sax."

It talks to the console over its built-in network remote protocol (TCP port **49280**, the same one Bitfocus Companion uses). Nothing has to be installed on the console.

```
 Claude Desktop / Claude Code ──stdio──▶ cl5-mcp (node index.js) ──TCP 49280──▶ CL5 NETWORK port
            (your laptop)                       (your laptop)                       (on the same LAN)
```

## Tested on

* **CL5, firmware V5.91a**: connection, device info, channel names and fader levels, current scene, and the Mix meter stream all confirmed with `check.js`. The console refused input meters, as expected.

## What you need

* **Node.js 18 or newer** on a computer on the **control network: the same one your iPad uses for StageMix**, not the Dante network.
* The console's IP address: on the CL5, **SETUP → NETWORK**. If CL Editor or StageMix can reach it from this computer, so can this.

### Which network? Control, not Dante

The CL5 has two separate kinds of network port on the back:

| Port | Carries | Used by |
|---|---|---|
| **NETWORK** (single RJ-45) | Control | StageMix on the iPad (usually through a Wi-Fi access point plugged in here), CL Editor, Companion, **this** |
| **Dante PRIMARY / SECONDARY** | Audio | Rio stage boxes, Dante Virtual Soundcard, recording |

So plug the laptop into the same switch or Wi-Fi access point the iPad uses, or join the same Wi-Fi. The laptop needs an IP address in the same range as the console (for example console `192.168.0.128`, laptop `192.168.0.50`, mask `255.255.255.0`). If StageMix on the iPad works, that Wi-Fi is the one to join.

## Install

```sh
cd cl5-mcp
npm install
```

### Check the connection to your console

On the laptop, plugged into the console's control network:

```sh
node check.js 192.168.0.128      # your console's IP, from SETUP > NETWORK
```

It only reads, never changes anything, and goes step by step: does this laptop have an address in the console's range, is the console's remote port reachable, does it answer (model, name, firmware, the first four inputs, current scene), and do the meters work. Each failed step says what to fix.

### Try it first with no console

The simulator pretends to be a CL5 (with some made-up channel names), so you can test safely:

```sh
node sim.js            # leave this running; it prints every command it receives
```

and set `CL5_HOST` to `127.0.0.1` in the config below.

### Claude Desktop

Settings → Developer → **Edit Config**, and add (use the real path to this folder, and your console's IP):

```json
{
  "mcpServers": {
    "cl5": {
      "command": "node",
      "args": ["/Users/you/show-notes/cl5-mcp/index.js"],
      "env": {
        "CL5_HOST": "192.168.0.128",
        "CL5_LOCK": "mix:1-8"
      }
    }
  }
}
```

On Windows the path looks like `"C:\\Users\\you\\show-notes\\cl5-mcp\\index.js"`. Restart Claude Desktop; the CL5 tools show up under the tools (hammer/sliders) menu.

### Claude Code

```sh
claude mcp add cl5 -e CL5_HOST=192.168.0.128 -e CL5_LOCK=mix:1-8 -- node /path/to/show-notes/cl5-mcp/index.js
```

Then in Claude Code, ask "check the CL5 status" to confirm it connects.

> Claude in a **cloud** session (claude.ai/code, the mobile app) cannot reach a console on your local network. Run this on a computer at the venue, with Claude Desktop or Claude Code on that computer.

## Settings (environment variables)

| Variable | Default | What it does |
|---|---|---|
| `CL5_HOST` | (required) | Console IP address. |
| `CL5_PORT` | `49280` | Only change for the simulator on another port. |
| `CL5_MODEL` | `CL5` | `CL5`, `CL3`, `CL1`, `QL5`, `QL1`: sets how many input channels exist. |
| `CL5_READ_ONLY` | off | `1` = Claude can look but not touch. Good for the first rehearsal. |
| `CL5_LOCK` | none | Channels Claude must never change. Example: `mix:1-8,matrix,stereo,input:47-48`. A send **into** a locked mix is refused too, so `mix:1-8` protects every IEM mix completely. |
| `CL5_MAX_DB` | `10` | Highest level Claude may set on any fader or send, in dB. `0` stops it pushing anything above unity. |
| `CL5_ALLOW_RAW` | off | `1` lets Claude set *any* parameter by its address (EQ, dynamics, etc.) with `cl5_set_parameter`. Locks don't apply to raw changes; read-only still does. |

## Tools Claude gets

| Tool | Does |
|---|---|
| `cl5_status` | Connects; model, name, firmware, current scene, safety settings |
| `cl5_list_channels` | Names, ON and fader levels for a range of inputs / ST IN / mixes / matrices / DCAs |
| `cl5_find_channel` | Finds channels by name ("vox", "IEM") |
| `cl5_get_channel` | One channel in detail: name, ON, fader, pan, head amp gain, colour |
| `cl5_get_sends` | A channel's sends to every mix or matrix |
| `cl5_get_mute_groups` | Mute groups 1-8 |
| `cl5_meters` | Signal levels: peak and current dBFS per channel over a few seconds, with signal and clipping flags |
| `cl5_get_scene`, `cl5_list_scenes` | Current scene; stored scene titles |
| `cl5_get_parameter` | Read any parameter by address |
| `cl5_set_fader`, `cl5_fade` | Set a fader, or move it smoothly over time |
| `cl5_set_on` | Mute / unmute (the ON key) |
| `cl5_set_send` | Send level / on to a mix or matrix |
| `cl5_set_pan`, `cl5_set_gain`, `cl5_set_name` | Pan, head amp gain, channel name |
| `cl5_set_mute_group` | Engage / release a mute group |
| `cl5_recall_scene` | Recall a scene (respects Recall Safe / Focus) |
| `cl5_set_parameter` | Set any parameter by address (only with `CL5_ALLOW_RAW=1`) |

Channel types: `input` (1-72), `stin` (ST IN: 1L = 1, 1R = 2 … 8R = 16), `mix` (1-24), `matrix` (1-8), `stereo`, `mono`, `dca` (1-16). Levels are in dB, or `"-inf"`.

### Meters

Meter readings are in **dBFS**: 0 is clipping, around -18 is a healthy average level, `-inf` is silence. `cl5_meters` watches for a moment (1 second by default, up to 10) and reports each channel's peak and latest reading, with `signal` (peak above -60) and `clipping` flags.

**Limit of the CL remote protocol:** the CL/QL only sends **Mix and Matrix meters** (post ON) over the network. Input channel meters are not offered; Claude tries them and, if the console refuses, says so. To check whether a source is getting through, send it to a mix and meter that mix, or look at the desk. Stereo and Mono meters are tried the same way.

Raw addresses follow Yamaha's CL/QL remote protocol, such as `MIXER:Current/InCh/Dyna2/Threshold` (x = channel index from 0, value in tenths of a dB for thresholds). The full list is in the CL/QL parameter file of the Bitfocus [companion-module-yamaha-rcp](https://github.com/bitfocus/companion-module-yamaha-rcp/tree/main/schemas).

## Using it in a show

* **Rehearse first** with `CL5_READ_ONLY=1`, then with locks on anything you can't afford to have touched (IEM mixes, the main LR, the record matrix).
* Claude can be wrong about which channel you mean. Name channels clearly on the desk; it searches by name and tells you what it changed.
* Every change also shows on the desk instantly, and the desk always wins: move a fader by hand and that's the new level.
* Storing scenes and changing patching are not offered on purpose.

## Tests

```sh
npm test
```

Runs every tool against the simulator.
