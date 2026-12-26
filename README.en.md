# Yukkuri Voice Plugin · dsh-yukkuri

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/main/LICENSE)
[![declauded](https://raw.githubusercontent.com/delip/declauded/main/declauded.svg)](https://github.com/delip/declauded)

[English](README.en.md) | [简体中文](README.md)


> !?⑨⑨?! is that a genuine Gensokyo accent!?

**Let DSH read its own replies out loud in Yukkuri's voice (ᗜˬᗜ)**

Everything is synthesized locally: text → kana → phonemes → WAV. No online TTS is called, no browser is
required, and the audio never leaves your machine. **Both the Web build and the TUI build are supported**:
the Web build speaks in the tab you are already looking at, the TUI build hands the audio over to mpv and
adds footer playback controls, a global stop shortcut and multi-window coordination.

- **Six voices**: Reimu / Marisa / Cirno / Tenshi / Patchouli / deep-voice Patchouli
- **Seven emotions**: neutral, happy, angry, sad, surprised, shy, sleepy
- **Only the reply of the current turn**: no thinking trace, no tool output, no older messages — every passage
  is read exactly once
- **Long answers stream in**: they are split by kana length, so you do not have to wait for the whole answer
  to be synthesized
- **Chinese works too**: kanji are converted to kana first, and numbers are read the Chinese way
  (`123` → 一百二十三)
- **Playback controls in the TUI**: pause / resume / replay straight from the footer, `Alt+C` stops
  everything, and several open windows never talk over each other

Audio samples live in [`output-chars/`](https://github.com/ODO-TECH/dsh-yukkuli/tree/main/output-chars)
(6 WAV files, one per voice).

---

## Install

### Requirements

- **Windows** (the only platform this has been verified on)
- **Node.js ≥ 22** and **DSH** (the `dsh` command has to be available)
- **AquesTalk SDK** — you have to obtain it yourself (from [yukumo.net](https://www.yukumo.net/) or from the
  netdisk link below); this repository **does not contain** its binaries
- **mpv** — only the TUI build needs it, the Web build does not

### 1. Put the SDK in place

Get the **AquesTalk10** and **AqKanji2Koe** libraries from
[yukumo.net](https://www.yukumo.net/) and lay them out like this (the default location is `~/yukkuri-sdk`):

```
%USERPROFILE%\yukkuri-sdk\
├── aqk2k_win\
│   ├── lib64\AqKanji2Koe.dll
│   └── aq_dic\aqdic.bin
└── aqtk10_win\
    └── lib64\AquesTalk.dll
```

Two libraries are enough: Tenshi / Patchouli / deep-voice Patchouli run on AquesTalk1, and that engine is
emulated locally by `aquestalk.js` (v86), which already ships as a dependency — **you do not need to download
another SDK**.

If you install it somewhere else, point the environment variable `YUKKURI_SDK_ROOT` at it.

> I also prepared the official SDK files: **<https://wwbfp.lanzout.com/b0o0mfwmb>**, extraction code
> **`1qac`**. Download, unzip, and place them following the layout above.

> ⚠️ **The path must be pure ASCII.** AqKanji2Koe reads the dictionary path as ANSI, so a path containing
> non-ASCII characters makes `Create` fail with
> 「システム辞書(aqdic.bin)が不正、または辞書パスの文字コード不正」. The message looks like a broken
> dictionary, but it is really a path encoding problem.

### 2. Install the plugin

```bash
dsh plugin --profile web add github:ODO-TECH/dsh-yukkuli
```

The synthesis core ships inside the same package, **there is no second package to install**. **Restart DSH**
afterwards. This plugin **is not published to npm**, so the plain package name
(`add dsh-yukkuri-tts`) will not work — do not use it.

Three other routes install exactly the same thing:

| Route | Command |
|---|---|
| DSH "Discover" page | Plugin page → enable the experimental "custom plugin index" → **Discover** → add the index source `https://odo-tech.github.io/dsh-yukkuli/market/index.json` → click install on the card |
| Local source | `git clone https://github.com/ODO-TECH/dsh-yukkuli.git`, then `dsh plugin --profile web add "file:<absolute path of the repository>"` |
| Offline bundle | After unzipping: `dsh plugin --profile web add "file:<unzipped directory>\dsh-yukkuri-tts"` — the details are in `安装.md` inside the bundle |

The offline bundle ships with its dependencies preinstalled (Windows x64, ~27 MB), so the target machine
does not need network access.

**The Web and the TUI are separate profiles and have to be installed separately.** Install it into the profile
you start the TUI with (the profile name is the one you pass to `dsh --profile <name>`, commonly `dsh-tui`):

```bash
dsh plugin --profile dsh-tui add github:ODO-TECH/dsh-yukkuli
```

**Restart DSH / the TUI** afterwards, just like for the Web profile.

> Actually the simplest way is to hand this repository's link to your favourite assistant, and it will be
> installed in the time it takes to sip a cup of tea. (Girl coding in progress...)

### 3. Confirm it really went in

```bash
dsh --profile web --dump-config | grep -A1 yukkuri-tts
```

You should see `- id: yukkuri-tts` / `name: dsh-yukkuri-tts`. If you do not, the plugin never made it into
the profile — that is not a plugin bug.

Check the TUI profile the same way (use your own profile name):

```bash
dsh --profile dsh-tui --dump-config | grep -A1 yukkuri-tts
```

---

## Using it

Open the settings page → "油库里" (Yukkuri): tick "自动朗读" (auto-read) → pick a voice → tick the sessions
you want to hear. From then on, every finished turn of the assistant is read out loud.

**No session is watched by default** — this is on purpose, starting to talk the moment you install it is
startling.

You can also drive it from the command line:

```
/yukkuri status            show status
/yukkuri on                enable (in TUI this also watches the current session)
/yukkuri off               disable
/yukkuri watch all         watch every session
/yukkuri watch current     watch the current session only
/yukkuri voice cirno       change voice
/yukkuri emotion happy     change emotion
/yukkuri say 那句要念的话    preview (the text that should be read)
```

### Web build

Under every assistant reply there is a row of little speakers: **▶ read this one with Yukkuri** / **⏸ stop**.
Clicking ▶ synthesizes that message and plays it, clicking ⏸ stops it again. With several tabs open at once
only the leader tab plays, so you never hear it twice.

### TUI build

In the TUI the audio is handed to **mpv** (`mpv.exe` has to be on PATH, or point `YUKKURI_MPV` at it; on Windows
do not point at the `mpv.com` wrapper, it cannot be killed).

**Footer playback controls**: the bottom-right footer always shows a `油库里` field. In fullscreen it is
clickable with the mouse (in inline mode you can only look at it):

| State | Shown as | Clicking it |
|---|---|---|
| Playing | `⏸ 油库里` | **pause** (the mpv process, the queue and the speaker lock are kept) |
| Paused | `⏵ 油库里` | **resume where it stopped** |
| Idle (just finished / just stopped) | `⏵ 油库里` | **replay the last batch** (a hint appears if nothing was read yet) |
| Another window is playing | `⏸ 油库里` | **stop that window** |

**Hard global stop**: `Alt+C` (rebindable) or `/yukkuri stop` — stops the audio of **every** TUI window and
clears the queues. Rebind with `/yukkuri key ctrl+alt+k` (it must include ctrl or alt; it takes effect
immediately and is saved to the configuration).

**Several TUI windows at once**: only one window is allowed to speak at a time. While another window is
playing, a new turn on your side is simply skipped (no queueing, no replaying it later) and `skipped` in
`/yukkuri status` counts it up; `/yukkuri say` is a manual takeover and stops the other window before reading
itself; when you send a message in another window, the old window stops within roughly a second and your
window takes over.

In the TUI, `/yukkuri on` also watches the current session only.

---

## Configuration

The config file lives at `~/.dsh/yukkuri-tts.json` (it follows `DSH_HOME` when that points somewhere else).
The settings page edits exactly this file.

```json
{
  "enabled": true,
  "watch": [],
  "voice": "reimu",
  "emotion": "neutral",
  "maxKana": 100,
  "intervalMs": 1500,
  "keepSegments": 40,
  "tuiKey": "alt+c"
}
```

| Key | Meaning |
|---|---|
| `enabled` | master switch for auto-reading |
| `watch` | ids of the sessions to listen to; an empty array = listen to nothing |
| `voice` / `emotion` | voice and emotion (see below) |
| `maxKana` | maximum number of kana per segment (engine limit: 100) |
| `intervalMs` | polling interval in milliseconds |
| `keepSegments` | how many segments are kept in memory |
| `tuiKey` | TUI stop shortcut (must include ctrl or alt; default `alt+c`) |

### Voices

| voice | character | engine |
|---|---|---|
| `reimu` | Hakurei Reimu | AquesTalk10 F1 |
| `marisa` | Kirisame Marisa | AquesTalk10 F2 |
| `cirno` | Cirno | AquesTalk10 F3 |
| `tenshi` | Tenshi Hinanawi | AquesTalk1 F1 |
| `patchouli` | Patchouli Knowledge | AquesTalk1 f1 (pitch +4%, speed 92) |
| `patchouli_bass` | deep-voice Patchouli | AquesTalk1 R1 |

> Remilia / Sakuya Izayoi / Suika Ibuki were tried and have been **disabled** (the timbres do not match —
> see the comparison table), so there is no `remilia` in the configuration and you do not need the AquesTalk2
> SDK.

`emotion`: `neutral` / `happy` / `angry` / `sad` / `surprised` / `shy` / `sleepy`

Timbre parameters and engine details:
[core/docs/角色音色对照.md](https://github.com/ODO-TECH/dsh-yukkuli/blob/main/core/docs/%E8%A7%92%E8%89%B2%E9%9F%B3%E8%89%B2%E5%AF%B9%E7%85%A7.md)
(Chinese).

---

## No sound? Check in this order

1. **Is your session in `watch`?** By default, nothing is watched.
2. **Does the SDK path contain non-ASCII characters?** See the warning above; set `YUKKURI_SDK_ROOT` when the
   SDK is not in the default location.
3. **Did you reinstall and restart after changing the source?** What gets installed from a tarball is a
   snapshot copy — without reinstalling, your changes do not take effect.
4. **Silent in TUI but fine on the Web** → `mpv` is not on PATH, or set `YUKKURI_MPV` to point at it.
5. **The `/yukkuri` command does nothing** → most likely the plugin never loaded at all. Check whether the
   `package.json` at the root of the plugin package carries a UTF-8 BOM: DSH reads it with `JSON.parse`, and
   a BOM makes it **silently skip the whole package** (the only log line is
   `dsh: skipping profile bundle …`). Re-save it as UTF-8 without BOM.

Two tabs should never speak twice — only the leader tab plays. If you really hear two copies, the leader
election is broken; compare in a private window.

---

## Known limitations

- **Verified on Windows only** (koffi + Windows DLLs).
- **About 100 kana per synthesis call**, so long answers are split into segments; converting Chinese to kana
  inflates the length by roughly 2.3×, which takes even more segments.
- **The cache is in-memory only**: it is gone when the process restarts, and it holds at most 500 entries.
- No voice cloning, no streaming synthesis.
- **The TUI build needs mpv**; the Web build does not.
- **The footer cannot be clicked in inline mode** — only fullscreen supports the mouse.
- **Web and TUI do not coordinate with each other**: the browser audio of the Web build takes no part in the
  cross-window coordination, so having both open may produce one voice each.
- **Switching away from a window without sending a message does not stop it** (the TUI does not expose window
  focus).
- **A turn that was skipped because another window was playing is never replayed later.**

---

## License

The code is released under **MITNC-1.0 (MIT + NO CLAUDE)** — see
[LICENSE](https://github.com/ODO-TECH/dsh-yukkuli/blob/main/LICENSE).

**No AquesTalk SDK binaries or dictionaries are included.** The terms of use for AquesTalk / AqKanji2Koe
belong to [eBike / 株式会社アクエスト](https://www.aquestalk.com/) and yukumo.net; obtain them yourself and
follow their terms. The copy on the netdisk is the same official package and stays the property of those
parties — sharing a link is not a redistribution license, so please check that your use complies.
Rights related to the Touhou Project and its characters belong to 上海アリス幻樂団 / ZUN.
This project is an unofficial fan tool and is not affiliated with any of the above.

---

## More documentation

All of these live in the repository (the npm package only carries the runtime files):

| Document | Contents |
|---|---|
| [plugin/README.md](https://github.com/ODO-TECH/dsh-yukkuli/blob/main/plugin/README.md) | plugin interface, HTTP routes, commands, settings panel, environment variables, Web/TUI differences (Chinese) |
| [core/README.md](https://github.com/ODO-TECH/dsh-yukkuli/blob/main/core/README.md) | synthesis core interface and timbre parameters (Chinese) |
| [HANDOFF.md](https://github.com/ODO-TECH/dsh-yukkuli/blob/main/HANDOFF.md) | architecture, hard constraints, the four distribution channels, layout of the packaged artifacts (Chinese) |
| [AGENTS.md](https://github.com/ODO-TECH/dsh-yukkuli/blob/main/AGENTS.md) | the rules of working in this repository: how to run the tests, the three prohibitions (Chinese) |
| [marketplace/README.md](https://github.com/ODO-TECH/dsh-yukkuli/blob/main/marketplace/README.md) | marketplace material and hard requirements for maintainers (Chinese) |
| [packaging/offline-install.md](https://github.com/ODO-TECH/dsh-yukkuli/blob/main/packaging/offline-install.md) | the original `安装.md` shipped inside the offline bundle (Chinese) |
| [WORKLOG.md](https://github.com/ODO-TECH/dsh-yukkuli/blob/main/WORKLOG.md) | the log of every pitfall we hit on the way (Chinese) |
