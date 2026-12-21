"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.traceFiles = traceFiles;
exports.createUntraced = createUntraced;
exports.startTrace = startTrace;
exports.isTraceOutdated = isTraceOutdated;
exports.copyTracedFiles = copyTracedFiles;
exports.vendorPackages = vendorPackages;
exports.listCopiedPackages = listCopiedPackages;
const fs_1 = require("fs");
const child_process_1 = require("child_process");
const module_1 = require("module");
const path_1 = __importDefault(require("path"));
const constants_1 = require("./constants");
const packages_1 = require("./packages");
const selection_1 = require("./selection");
const trace_analysis_1 = require("./trace-analysis");
/**
 * What bundled code can still load from disk that the bundle doesn't contain:
 * native binaries, files read with fs, targets of requires esbuild can't
 * follow. Traced with @vercel/nft (as Next.js's standalone output is).
 */

// --- benchmark only: nft analysis cache, keyed by package name@version ---
const __CACHE_FILE = process.env.NFT_CACHE_FILE || "__NFT_CACHE_FILE__";
const __RECORD_FILE = process.env.NFT_CACHE_RECORD || "";
function __packageRootOf(file) {
    const i = file.lastIndexOf("/node_modules/");
    if (i < 0) return null;
    const rest = file.slice(i + 14).split("/");
    return file.slice(0, i + 14) + rest.slice(0, rest[0].startsWith("@") ? 2 : 1).join("/");
}
function __readPkg(root) {
    try { return JSON.parse(fs_1.readFileSync(path_1.default.join(root, "package.json"), "utf8")); } catch { return null; }
}
function __packageRoots(dirs) {
    const roots = new Set(), seen = new Set();
    const walk = (nm) => {
        let real; try { real = fs_1.realpathSync(nm); } catch { return; }
        if (seen.has(real)) return; seen.add(real);
        let names; try { names = fs_1.readdirSync(real); } catch { return; }
        for (const name of names) {
            if (name === ".pnpm") { for (const id of fs_1.readdirSync(path_1.default.join(real, name))) walk(path_1.default.join(real, name, id, "node_modules")); continue; }
            if (name.startsWith(".")) continue;
            const subs = name.startsWith("@") ? (() => { try { return fs_1.readdirSync(path_1.default.join(real, name)).map((s) => name + "/" + s); } catch { return []; } })() : [name];
            for (const s of subs) {
                let root; try { root = fs_1.realpathSync(path_1.default.join(real, s)); } catch { continue; }
                roots.add(root);
                walk(path_1.default.join(root, "node_modules"));
            }
        }
    };
    for (const d of dirs) walk(path_1.default.join(d, "node_modules"));
    return roots;
}
function __loadCache(dirs) {
    const started = performance.now();
    const map = new Map();
    if (!__CACHE_FILE || !fs_1.existsSync(__CACHE_FILE)) { console.log("[timing] nft cache: no file"); return map; }
    const data = JSON.parse(require("zlib").gunzipSync(fs_1.readFileSync(__CACHE_FILE)).toString());
    let hit = 0, miss = 0;
    for (const root of __packageRoots(dirs)) {
        const pkg = __readPkg(root);
        const entry = pkg && data[pkg.name + "@" + pkg.version];
        if (!entry) { miss++; continue; }
        hit++;
        for (const [rel, a] of Object.entries(entry)) {
            map.set(path_1.default.join(root, rel), { deps: new Set(a.d), imports: new Set(a.i), isESM: a.e, assets: new Set(a.a.map((x) => x.startsWith("./") ? path_1.default.join(root, x.slice(2)) : x)) });
        }
    }
    console.log(`[timing] nft cache: ${map.size} files from ${hit} packages (${miss} packages not in the cache) loaded in ${((performance.now() - started) / 1000).toFixed(2)}s`);
    return map;
}
function __recordCache(analysisCache) {
    const out = {};
    let files = 0, skipped = 0;
    const pkgs = new Map();
    for (const [file, a] of analysisCache) {
        const root = __packageRootOf(file);
        if (!root) continue;
        const assets = [...a.assets];
        if (assets.some((x) => !x.startsWith(root + "/"))) { skipped++; continue; }
        if (!pkgs.has(root)) pkgs.set(root, __readPkg(root));
        const pkg = pkgs.get(root);
        if (!pkg) continue;
        const key = pkg.name + "@" + pkg.version;
        (out[key] ??= {})[file.slice(root.length + 1)] = { d: [...a.deps], i: [...a.imports], e: a.isESM, a: assets.map((x) => "./" + x.slice(root.length + 1)) };
        files++;
    }
    fs_1.writeFileSync(__RECORD_FILE, require("zlib").gzipSync(JSON.stringify(out)));
    console.log(`[timing] nft cache recorded: ${files} files from ${Object.keys(out).length} packages, ${skipped} files left out (assets outside their package)`);
}
// --- end benchmark only ---
async function traceFiles(input) {
    const { nodeFileTrace } = require("@vercel/nft");
    const { entries, outDir, directory } = input;
    const __cache = __RECORD_FILE ? {} : { analysisCache: __loadCache([directory, path_1.default.dirname(path_1.default.dirname(directory))]) };
    const __started = performance.now();
    const { fileList, reasons } = await (0, trace_analysis_1.analyzeInWorkers)(input, () => nodeFileTrace(entries, {
        base: "/",
        processCwd: directory,
        mixedModules: true,
        ignore: createUntraced(input),
        cache: __cache,
    }));
    console.log(`[timing] trace in its process: ${((performance.now() - __started) / 1000).toFixed(2)}s, ${fileList.size} files`);
    if (__RECORD_FILE) __recordCache(__cache.analysisCache);
    const appPrefix = path_1.default.relative("/", outDir) + path_1.default.sep;
    const isAppFile = (relative) => relative.startsWith(appPrefix) &&
        !relative.includes(`${path_1.default.sep}node_modules${path_1.default.sep}`);
    const files = [];
    const dynamic = [];
    const fromApp = [];
    for (const relative of fileList) {
        const file = path_1.default.join("/", relative);
        const reason = reasons.get(relative);
        files.push(file);
        if ((reason?.type ?? []).some((type) => !STATIC_TRACE_REASONS.has(type))) {
            dynamic.push(file);
        }
        if (!isAppFile(relative) && [...(reason?.parents ?? [])].some(isAppFile)) {
            fromApp.push(file);
        }
    }
    return { files, dynamic, fromApp };
}
/**
 * What @vercel/nft skips: the bundle's entry, anything outside the project
 * and its packages, build tooling and what the build leaves out on purpose.
 * Plain data in, so a worker thread can make the same one (trace-analysis.ts).
 */
function createUntraced({ entries, outDir, nodeModulesRoot, directory, leftOut: leftOutInput, }) {
    const leftOut = (0, selection_1.createLeftOut)(leftOutInput);
    // Only the project, its packages and linked ones: paths built at runtime
    // (e.g. from os.homedir()) would otherwise pull in unrelated folders
    const roots = new Set([nodeModulesRoot, outDir, directory]);
    for (const entry of entries) {
        if (!entry.startsWith(nodeModulesRoot + path_1.default.sep)) {
            const root = (0, packages_1.findPackageRoot)(entry);
            if (root) {
                roots.add(root);
            }
        }
    }
    const rootList = [...roots];
    const withinRoots = (file) => rootList.some((root) => file === root || file.startsWith(root + path_1.default.sep));
    // Asked about the same path for each file that reaches it
    const entryFile = path_1.default.join(outDir, constants_1.ENTRY_FILE_NAME);
    const ignored = new Map();
    return (relative) => {
        let result = ignored.get(relative);
        if (result === undefined) {
            const file = path_1.default.join("/", relative);
            result =
                file === entryFile ||
                    !withinRoots(file) ||
                    isBuildToolingPath(file) ||
                    leftOut(file);
            ignored.set(relative, result);
        }
        return result;
    };
}
/**
 * Runs the trace in a process of its own, so it goes on while esbuild
 * bundles: the two take about as long and neither needs the other's result.
 * (A worker thread runs it a third slower than a process does.)
 */
function startTrace(input) {
    const processFile = path_1.default.join(__dirname, "trace-process.js");
    // Run from the TypeScript sources (tests): there is no compiled file to run
    if (!(0, fs_1.existsSync)(processFile)) {
        return { result: traceFiles(input), stop: () => { } };
    }
    const child = (0, child_process_1.fork)(processFile, {
        stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    const result = new Promise((resolve, reject) => {
        child.once("message", (message) => {
            if (message.trace) {
                resolve(message.trace);
            }
            else {
                reject(new Error(`Unable to trace the bundle's files: ${message.error}`));
            }
        });
        child.once("error", reject);
        child.once("exit", (code, signal) => {
            reject(new Error(`Unable to trace the bundle's files: the trace stopped (${signal ?? `exit code ${code}`})`));
        });
    });
    // The caller awaits it once the bundle is written: a failure before that
    // must not count as unhandled
    result.catch(() => { });
    child.send(input);
    return { result, stop: () => void child.kill() };
}
/**
 * Whether a trace made before packages were copied into the output's
 * node_modules (`vendorPackages`) differs from one made after: a file of the
 * app that loads one of those packages finds the copy in the output first,
 * which isn't traced, instead of the installed package.
 */
function isTraceOutdated(trace, vendoredRoots) {
    return trace.fromApp.some((file) => vendoredRoots.some((root) => file.startsWith(root + path_1.default.sep)));
}
/**
 * Copies what the trace found and the bundle doesn't contain next to the
 * bundle, in the same node_modules layout, symlinks included, so lookups
 * resolve as they would unbundled (see the requires rewritten in
 * `keepIdentity`).
 */
function copyTracedFiles({ trace, bundled, addressable, outDir, nodeModulesRoot, }) {
    // Compiled in, but loadable only if nothing reaches it other than through
    // requires esbuild followed too
    const reachedDynamically = new Set(trace.dynamic);
    const candidates = [];
    // Packages with something to copy besides their manifest and links: only
    // those get a package.json and links. A package that's fully bundled must
    // leave nothing behind, or lookups would find a package without its code
    // (instead of resolving it from the bundle).
    const withContent = new Set();
    for (const file of trace.files) {
        if (!file.startsWith(nodeModulesRoot + path_1.default.sep) ||
            file.startsWith(outDir + path_1.default.sep) ||
            /\.(d\.ts|map)$/.test(file) ||
            addressable.has(file) ||
            (bundled.has(file) && !reachedDynamically.has(file))) {
            continue;
        }
        const stat = (0, fs_1.lstatSync)(file, { throwIfNoEntry: false });
        if (!stat) {
            continue;
        }
        candidates.push({ file, stat });
        if (stat.isFile() && path_1.default.basename(file) !== "package.json") {
            const root = (0, packages_1.nearestPackageDir)(file);
            if (root) {
                withContent.add(root);
            }
        }
    }
    const target = path_1.default.join(outDir, "node_modules");
    let files = 0;
    let bytes = 0;
    for (const { file, stat } of candidates) {
        if (stat.isSymbolicLink()) {
            const linked = (0, fs_1.realpathSync)(file);
            if (!withContent.has((0, packages_1.nearestPackageDir)(path_1.default.join(linked, "x")) ?? "")) {
                continue;
            }
        }
        else if (path_1.default.basename(file) === "package.json" &&
            !withContent.has(path_1.default.dirname(file))) {
            continue;
        }
        const destination = path_1.default.join(target, path_1.default.relative(nodeModulesRoot, file));
        if ((0, fs_1.existsSync)(destination)) {
            continue;
        }
        (0, fs_1.mkdirSync)(path_1.default.dirname(destination), { recursive: true });
        if (stat.isSymbolicLink()) {
            // pnpm's links are relative, and stay valid inside the copied tree
            (0, fs_1.symlinkSync)((0, fs_1.readlinkSync)(file), destination);
        }
        else if (stat.isFile()) {
            (0, fs_1.copyFileSync)(file, destination);
            files++;
            bytes += stat.size;
        }
    }
    return { files, bytes };
}
// Reasons @vercel/nft records for a file reached by a plain require/import
const STATIC_TRACE_REASONS = new Set(["initial", "resolve", "dependency"]);
// By the path of the package in node_modules (not its package.json's name, as
// readPackageName gives): the trace skips files without reading anything
function isBuildToolingPath(file) {
    const match = file.match(/.*node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/);
    return !!match && selection_1.BUILD_TOOLING.test(match[1].split(path_1.default.sep).join("/"));
}
// A package's own files, without the packages installed inside it: those are
// copied as packages of their own
function copyPackage(root, destination) {
    (0, fs_1.mkdirSync)(path_1.default.dirname(destination), { recursive: true });
    (0, fs_1.cpSync)(root, destination, {
        recursive: true,
        dereference: true,
        filter: (src) => !src.slice(root.length).includes(`${path_1.default.sep}node_modules`),
    });
}
// Calls `found` with each installed dependency (optional ones included) of the
// package at `root`, and the real root it resolves to from there
function queueDependencies(root, pkg, found) {
    const req = (0, module_1.createRequire)(path_1.default.join(root, "package.json"));
    for (const dependency of Object.keys({
        ...pkg.dependencies,
        ...pkg.optionalDependencies,
    })) {
        let dependencyRoot;
        try {
            dependencyRoot = path_1.default.dirname(req.resolve(`${dependency}/package.json`));
        }
        catch {
            try {
                dependencyRoot = (0, packages_1.findPackageRoot)(req.resolve(dependency)) ?? undefined;
            }
            catch {
                // An optional dependency may not be installed on this platform.
            }
        }
        if (dependencyRoot) {
            found(dependency, (0, fs_1.realpathSync)(dependencyRoot));
        }
    }
}
/**
 * Copies packages into `<outDir>/node_modules`, with their dependencies.
 *
 * A package installed in `nodeModulesRoot` is copied at the same path under
 * it, with the links (pnpm's) its dependents find it through, so several
 * versions of one package can be copied and each package finds the version it
 * was installed with. A package installed anywhere else (a linked workspace
 * package) is copied to `node_modules/<name>`, where only one version fits.
 *
 * Returns the source root of each copied package, by where it's copied in the
 * output's node_modules.
 */
function vendorPackages(roots, outDir, logger = console, nodeModulesRoot) {
    const target = path_1.default.join(outDir, "node_modules");
    const isInstalled = (dir) => !!nodeModulesRoot &&
        dir.startsWith(nodeModulesRoot + path_1.default.sep) &&
        !dir.startsWith(target + path_1.default.sep);
    // Where a package's copy goes in the output's node_modules
    const destinationOf = (root, name) => isInstalled(root) ? path_1.default.relative(nodeModulesRoot, root) : name;
    // Recreates, in the output, a link that points at a package that is copied,
    // pointing at its copy
    const copyLink = (link, root, name) => {
        const destination = path_1.default.join(target, path_1.default.relative(nodeModulesRoot, link));
        if ((0, fs_1.lstatSync)(destination, { throwIfNoEntry: false })) {
            return;
        }
        (0, fs_1.mkdirSync)(path_1.default.dirname(destination), { recursive: true });
        (0, fs_1.symlinkSync)(path_1.default.relative(path_1.default.dirname(destination), path_1.default.join(target, destinationOf(root, name))), destination);
    };
    // The link a lookup of `dependency` from `root` finds first, as Node looks
    // it up, if that is a link inside nodeModulesRoot
    const linkTo = (root, dependency) => {
        for (let dir = root;; dir = path_1.default.dirname(dir)) {
            if (path_1.default.basename(dir) !== "node_modules") {
                const candidate = path_1.default.join(dir, "node_modules", dependency);
                const stat = (0, fs_1.lstatSync)(candidate, { throwIfNoEntry: false });
                if (stat) {
                    return stat.isSymbolicLink() && isInstalled(candidate)
                        ? candidate
                        : undefined;
                }
            }
            if (path_1.default.dirname(dir) === dir) {
                return undefined;
            }
        }
    };
    const queue = [...roots];
    const copied = new Map();
    const seen = new Set();
    const versions = new Map();
    while (queue.length) {
        const root = (0, fs_1.realpathSync)(queue.pop());
        if (seen.has(root)) {
            continue;
        }
        seen.add(root);
        const name = (0, packages_1.readPackageName)(root);
        if (!name) {
            continue;
        }
        const pkg = JSON.parse((0, fs_1.readFileSync)(path_1.default.join(root, "package.json"), "utf8"));
        const installed = isInstalled(root);
        if (installed) {
            // The project's own link to it (a direct dependency under pnpm), so
            // the app's files left on disk still find it by name
            const projectLink = path_1.default.join(nodeModulesRoot, name);
            if ((0, fs_1.lstatSync)(projectLink, { throwIfNoEntry: false })?.isSymbolicLink() &&
                (0, fs_1.realpathSync)(projectLink) === root) {
                copyLink(projectLink, root, name);
            }
            copied.set(destinationOf(root, name), root);
            copyPackage(root, path_1.default.join(target, destinationOf(root, name)));
            queueDependencies(root, pkg, (dependency, dependencyRoot) => {
                const link = linkTo(root, dependency);
                const dependencyName = (0, packages_1.readPackageName)(dependencyRoot);
                if (link && dependencyName) {
                    copyLink(link, dependencyRoot, dependencyName);
                }
                queue.push(dependencyRoot);
            });
            continue;
        }
        // The first copy can be unversioned. Still compare all known versions.
        const known = versions.get(name);
        if (typeof pkg.version === "string" && pkg.version) {
            if (known && known.version !== pkg.version) {
                throw new Error(`Cannot vendor "${name}": ${known.version} at "${known.root}" and ${pkg.version} at "${root}" ` +
                    `both target "node_modules/${name}". Align the installed versions and rebuild.`);
            }
            if (!known) {
                versions.set(name, { root, version: pkg.version });
            }
        }
        const previous = copied.get(name);
        if (previous !== undefined) {
            logger.warn(`Multiple installations of "${name}" target "node_modules/${name}". ` +
                `Keeping "${previous}" instead of "${root}". Check for different peer dependencies.`);
            continue;
        }
        copied.set(name, root);
        copyPackage(root, path_1.default.join(target, name));
        queueDependencies(root, pkg, (_, dependencyRoot) => queue.push(dependencyRoot));
    }
    return copied;
}
/**
 * The `package.json` of every package under a `node_modules` folder (including
 * the ones nested in a package's own `node_modules`), relative to it, sorted.
 */
function listCopiedPackages(nodeModules) {
    const found = [];
    const walk = (dir) => {
        for (const entry of (0, fs_1.readdirSync)(dir, { withFileTypes: true })) {
            // Links point into the same tree: their targets are listed themselves
            if (!entry.isDirectory()) {
                continue;
            }
            const child = path_1.default.join(dir, entry.name);
            if ((0, fs_1.existsSync)(path_1.default.join(child, "package.json"))) {
                found.push(path_1.default.relative(nodeModules, path_1.default.join(child, "package.json")));
                // Inside a package, only its own node_modules hold more packages
                const nested = path_1.default.join(child, "node_modules");
                if ((0, fs_1.existsSync)(nested)) {
                    walk(nested);
                }
            }
            else {
                walk(child);
            }
        }
    };
    if ((0, fs_1.existsSync)(nodeModules)) {
        walk(nodeModules);
    }
    return found.sort();
}
//# sourceMappingURL=trace.js.map