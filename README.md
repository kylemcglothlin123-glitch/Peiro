# Peiro website + game server

This folder is the whole game on its own website, with public lobbies anyone can join.

- `server.js` runs the website and the live lobbies.
- `public/index.html` is the game.
- `package.json` tells the host what to install.

## Put it online (free, with Render)

1. Make a free account at https://github.com, then create a new repository called `peiro`.
2. In the new repository, click "uploading an existing file" and drag in `server.js`, `package.json`, `README.md` and the whole `public` folder. Click "Commit changes".
3. Make a free account at https://render.com (sign up with GitHub).
4. Click New, then Web Service, and pick the `peiro` repository.
5. Settings: Language Node, Build Command `npm install`, Start Command `npm start`, Instance Type Free. Click Deploy.
6. After a few minutes Render shows your link, like `https://peiro-xxxx.onrender.com`. Open it on your Quest and press Enter VR.

Notes:
- The free server goes to sleep after about 15 minutes with nobody playing. The first person to open it after that waits up to a minute.
- Public lobbies fill up to 16 players, then a new one starts. Lobby codes make private lobbies.
- To update the game later, upload a new `public/index.html` to the repository. Render redeploys by itself.
