# AI use disclosure - Task Force Onyx

Prepared for publishers and licensees. Plain-English summary of what was made with generative AI.

**AI tool used:** Claude (model: Claude Opus 5.5), made by Anthropic.

## Made with AI assistance

- **All program code.** Every HTML, CSS and JavaScript file in `index.html` and `js/`, plus the build tools
  (`download_assets.py`, `inspect_glbs.py`, `tools/prune_assets.py`, `build.sh`, `serve.sh`).
  The developer directed the design, reviewed the code and tested the game.
- **Graphics drawn by code.** The emblem/logo, the user-interface icons and the user-interface styling are vector
  graphics (SVG/CSS) written as code with AI assistance. Effects made at runtime (muzzle flash, sparks,
  smoke, bullet marks) are drawn by that code.
- **Sounds made by code.** Interface sounds, impacts, explosions, footsteps and the menu music are produced at
  runtime by code (Web Audio synthesis) written with AI assistance.
- **Game design text and data.** Level layouts, mission names, briefing text and balance numbers were drafted
  with AI assistance and edited by the developer.

## Not AI-generated

- **3D models, textures, lighting environments (HDRI) and recorded sound effects** are third-party assets by
  human creators, used under CC0 or CC-BY licences. Each one is listed with title, author, licence and source in
  `CREDITS.txt` and on the in-game Credits screen.
- **three.js** (rendering engine) is open-source software under the MIT licence; its licence file ships in
  `vendor/three/LICENSE`.
- No AI image, 3D, voice or music generators were used.

## Contact

Developer: Qədir · Build version: 1.0.0 · Date: ______________
