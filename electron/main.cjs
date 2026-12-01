const { app, BrowserWindow } = require("electron");
const http = require("http");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..", "dist");
const port = Number(process.env.DRONE_PROJECTOR_PORT || 47331);

function contentType(file) {
  const ext = path.extname(file).toLowerCase();
  const types = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".wasm": "application/wasm",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".glb": "model/gltf-binary",
    ".svg": "image/svg+xml",
    ".txt": "text/plain; charset=utf-8",
    ".mp4": "video/mp4",
  };
  return types[ext] || "application/octet-stream";
}

function startServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
      const rel = urlPath === "/" ? "/index.html" : urlPath;
      const file = path.normalize(path.join(root, rel));
      if (!file.startsWith(root)) {
        res.writeHead(403);
        res.end("forbidden");
        return;
      }
      fs.readFile(file, (err, data) => {
        if (err) {
          res.writeHead(404);
          res.end("not found");
          return;
        }
        res.writeHead(200, {
          "content-type": contentType(file),
          "cache-control": "no-cache",
        });
        res.end(data);
      });
    });
    server.listen(port, "127.0.0.1", () => resolve(server));
    server.on("error", reject);
  });
}

async function createWindow() {
  const devUrl = process.env.ELECTRON_DEV_URL;
  let url = devUrl;
  if (!url) {
    if (!fs.existsSync(path.join(root, "index.html"))) {
      throw new Error("没有 dist/index.html。先运行 npm run build。");
    }
    await startServer();
    url = `http://127.0.0.1:${port}/`;
  }
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    title: "无人机录像地形投影",
    backgroundColor: "#101216",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  await win.loadURL(url);
}

app.whenReady().then(createWindow);
app.on("window-all-closed", () => app.quit());
