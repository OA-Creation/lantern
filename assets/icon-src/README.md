# App icon sources

The Lantern icon is the portrait from the 3.3.0 icon (a blue-haired girl reading, chin on her hand), cleaned up: the original line work, eyes and colours kept, the bookshelf, glass glare and stray marks on the clothes removed, on a flat blue ground `#B9C8E3`. maple chose it (option B2, the bluer ground) on 2026-12-07. It is a bitmap, not a vector drawing: do not redraw the figure, every redrawn version lost the original's look.

Two bitmaps are the source for every icon file in the repo. After changing one, rebuild them all:

```sh
NODE_PATH="$(npm root -g)" node scripts/build-app-icons.mjs
```

| Source | Used for |
| --- | --- |
| `icon.png` | The 1024 px master, full-bleed square. Every size above 40 px; iOS light, dark (the same picture) and tinted (its greyscale); the Icon Composer layer; Android adaptive layers; the README. |
| `icon-small.png` | The head alone, `(150, 0)–(850, 700)` of the master. 40 px and below, and the in-app logo (`public/app-icon*.png`, shown at about 28 px). The whole portrait at 16 px is a smudge with no face. |

The master (`B2-更蓝-1024.png`) and the crop were made by `cel.py` from the original 3.3.0 bitmap, with `bg=#B9C8E3`; script and original are kept outside the repo, in the project files under `icon-redraw-2026-12-07/定稿/`.

Shapes per platform: iOS and Android get a full-bleed square that the system masks. The macOS `.icns` and the PNGs Tauri bundles carry the rounded tile themselves, with the margin macOS expects (824 of 1024). The Windows `.ico` is a rounded tile with no margin. Tiles have a faint hairline so the ground does not vanish on a white background.

Android: the adaptive foreground places the master so the middle 72 of the 108 dp a launcher shows is `(120, 0)–(920, 800)` of it, head and hands; the background layer is the ground colour. The monochrome layer keeps ink and dark cloth opaque, hair half, skin and ground clear.

## Icon Composer document

`src-tauri/icons/AppIcon.icon` is the same portrait as an Apple Icon Composer document (the layered format macOS, iOS and iPadOS 26 prefer): the ground colour as fill and one flat layer, the master (`portrait.png`), with its greyscale (`portrait-mono.png`) for the tinted and clear appearances, where the system keeps only lightness. No glass and no shadow: glass would lay a highlight across her face. The system's edge highlight (`specular`) stays on. Both layer images are written by the build script; `icon.json` is edited by hand.

`icon-composer.yml` renders it with `ictool` in all six appearances and compiles it with `actool`.

The Mac app ships it compiled: `src-tauri/icons/Assets.car`, listed in `tauri.macos.conf.json`. macOS 26 draws the icon from that catalog (glass and shadow included). `icon.icns` stays in the bundle beside it for systems that do not use the catalog. The catalog is committed rather than built on the fly because listing the `.icon` itself makes `tauri build` fail on macOS 26: `actool` throws inside the bundler, though the same command line succeeds when run by hand. The bundler copies a `.car` as it is.

After changing the document, recompile: run the "Icon Composer render" workflow by hand with `print_car`, take the catalog from its log (or its artifact), replace `src-tauri/icons/Assets.car`, and run `node scripts/check-app-icons.mjs --record-car`. `check-app-icons.mjs` fails if the document changes without that; the workflow fails if the committed catalog is not what the document compiles to, and asks macOS 26 and macOS 15 to draw the icon of a bundle carrying both files (26 must be using the catalog; on 15 it must still be our icon). The iPhone app takes the document itself: it is a resource of the Xcode target (`src-tauri/gen/apple/project.yml` and the committed `.xcodeproj`), named `AppIcon` like the PNG set, and Xcode 26 compiles it in place of that set. The iOS Simulator check fails if the built app has no layered icon.
