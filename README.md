# KaraYT

A home karaoke machine for your PC. It plays YouTube karaoke videos, gives every song a number code, and lets people pick songs from their phones.

## Features

- Type a code and press Enter to reserve a song
- Songbook made from karaoke channels or playlists, without Shorts or blocked videos
- Phone remote over Wi-Fi, opened with a QR code
- Queue with singer names, a countdown and a just-for-fun random score
- Favorites, search, printable songbook, and songbook export and import

## Download

Get the Windows version from **Releases**. Unzip it and open `KaraYT.exe`. Nothing to install.

## Run it from the code

You need [Node.js](https://nodejs.org) 22 or newer. There is nothing else to install.

```
node server.js
```

The app opens at `http://localhost:3000`.

## YouTube key

Adding channels and searching YouTube need a free YouTube Data API key. Paste it in Settings, where the steps to get one are listed. Song codes, pasted links and imported songbooks work without it.

The key is saved in `settings.json` on your PC. That file is in `.gitignore`, so it is not committed.

## Build the Windows program

On a Windows PC:

```
npm install
npm run build
```

This makes `dist/KaraYT.exe`, which runs without Node.js.

## Files

| File | What it does |
|---|---|
| `server.js` | Songbook, queue and YouTube requests |
| `index.html` | The whole page, for the PC and phones |
| `qr.js` | [QR code generator](https://github.com/kazuhikoarase/qrcode-generator) by Kazuhiko Arase, MIT license |
| `build.js` | Makes the `.exe` |
| `snd/` | Optional score recordings to build into the program |
| `THIRD-PARTY-LICENSES.txt` | Licenses for Node.js and the QR code generator |

## Good to know

- Made for home use on your own Wi-Fi. It has no login, so do not put it on the open internet.
- Some channels block their videos from playing outside YouTube. Those are skipped.
