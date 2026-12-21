// Benchmark only: swaps the bundler's trace.js for one that loads bench/nft-cache.json.gz
const fs = require("fs")
const path = require("path")
const backend = path.join(__dirname, "..")
const candidates = []
try {
  const medusa = fs.realpathSync(path.join(backend, "node_modules/@medusajs/medusa"))
  candidates.push(path.join(medusa, "../.."))
} catch {}
candidates.push(path.join(backend, "node_modules"), path.join(backend, "../../node_modules"))
const nodeModules = candidates.find((dir) => fs.existsSync(path.join(dir, "@medusajs/bundler/dist/trace.js")))
if (!nodeModules) throw new Error("bench: @medusajs/bundler not found")
const target = fs.realpathSync(path.join(nodeModules, "@medusajs/bundler/dist/trace.js"))
const cacheFile = path.join(__dirname, "nft-cache.json.gz")
const source = fs.readFileSync(path.join(__dirname, "trace.js"), "utf8").replace("__NFT_CACHE_FILE__", fs.existsSync(cacheFile) ? cacheFile : "")
fs.writeFileSync(target, source)
console.log(`bench: patched ${target}${fs.existsSync(cacheFile) ? " with the nft cache" : " (no cache file)"}`)
