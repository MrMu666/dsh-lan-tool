/**
 * dsh-lan-tool — node half.
 *
 * LAN access for the DSH Web GUI with a password-gated full-access channel.
 * Installed as an ordinary profile bundle (`dsh.bundle.patch`); there is no
 * installer script and nothing asks for a password at install time.
 *
 * - Composition: the bundle patch deliberately declares NO `webserver`
 *   override. DSH's own listener stays on `127.0.0.1` (0.2.1+ rejects wildcard
 *   binds, and the desktop shell talks to loopback), and the LAN door is this
 *   plugin's own reverse proxy — one listener per LAN address, reusing DSH's
 *   port, forwarding to the loopback listener.
 * - Admission (0.2.3-alpha.1+): every webserver route authorizes through
 *   `webserver/authorize` → `connection.isTrustedRequest` (Host/Origin fence)
 *   → `connection.authentication.authenticate` (credentials → Peer). This
 *   plugin wraps exactly those two methods while the door is open: a request
 *   its proxy stamped passes the fence, and one that also carries the password
 *   is authenticated as DSH's own owner Peer. Nothing else is relaxed.
 * - Firewall: keeps a host firewall rule for the bound port while LAN access is
 *   on (Windows Defender Firewall via netsh on Windows; firewalld / ufw /
 *   iptables on Linux), removes it when toggled off.
 * - `/lanapi/*` proxy: re-runs an `/api/*` request through the in-process API
 *   gateway via the connection service's shared fetch handler.
 * - Own endpoints: `/dsh-lan/status` (read-only), `/dsh-lan/configure`
 *   (host-machine only), `/dsh-lan/unlock` (password check), `/dsh-lan/`
 *   (landing page) and `/dsh-lan/fs/*` (the shadow folder dialog's primitives).
 *
 * SECURITY: turning LAN access on deliberately relaxes the built-in
 * Host/Origin trust posture. Requests from the HOST MACHINE are always open —
 * "local" is decided by the TCP peer address (loopback or one of this machine's
 * own addresses), never by the Host header, so the desktop host keeps working
 * whatever name it reaches the GUI through (1.4.1). Everything else must carry
 * the dsh-LAN password; without a password the LAN is unusable (never
 * unguarded). Anyone on the LAN who knows the password can change settings,
 * credentials, and agent presets. Only enable on networks you trust.
 *
 * @module dsh-lan-tool
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { opendir, stat } from "node:fs/promises";
import { homedir, networkInterfaces } from "node:os";
import { dirname, join, parse as parsePath, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createLanProxy, viaProxy } from "./lan-proxy.js";

const name = "dsh-lan-tool";
const inject = ["webServer", "connection", "connection.authentication"];
/**
 * Kept in sync with package.json (the offline test asserts that). `/dsh-lan/status`
 * reports it and the client sends its own copy as `x-dsh-lan-client`, because in a
 * running app the two halves update at DIFFERENT times: the browser half is re-read
 * from disk by client-hmr, while the node half stays whatever was imported when the
 * app started — reinstalling the plugin in the same session does not swap it. That
 * mixed pair was invisible in 1.4.1 and produced a password gate nobody could
 * explain; now it is logged and the gate stays off.
 */
const PLUGIN_VERSION = "1.9.3";

const LOOPBACK = "127.0.0.1";
const FIREWALL_RULE_NAME = "dsh-lan-tool (auto)";
/**
 * Rule names left behind by the installer-era releases (`install.ps1` created
 * `dsh-LAN (auto)`; the pre-rename build used `DSH LAN Access (auto)`).
 * Renaming the rule makes the old ones unreachable for `removeFirewallRule()`
 * — they would stay in the system forever, still allowing inbound traffic to
 * the port while the UI reports "LAN off". They are removed once by the
 * one-time migration below.
 */
const LEGACY_FIREWALL_RULE_NAMES = ["dsh-LAN (auto)", "DSH LAN Access (auto)"];
/**
 * The `webserver` override this plugin used to write into the active profile's
 * patch file. v1.5.0 removed the WRITE side entirely and kept the markers so
 * leftovers can be recognised and stripped; see LEGACY_BLOCKS.
 */
const BLOCK_BEGIN = "# --- dsh-lan-tool LAN block (managed - do not edit) ---";
const BLOCK_END = "# --- end dsh-lan-tool LAN block ---";
/**
 * Every managed block that must be stripped when found. Three generations:
 *
 * - 1.3.x installer/toggle blocks (pre-rename, still beat the bundle layer and
 *   would keep the socket exposed while the card said "off"),
 * - the pre-1.5.0 LAN block, which wrote `host: '0.0.0.0'`. On DSH 0.2.1-rc.2
 *   that value is no longer merely unsafe, it is REJECTED: `webserver` validates
 *   its bind address as a concrete IP literal and refuses wildcards, and because
 *   `webserver` is a required row the whole Host then refuses to start (measured
 *   2026-10-17). A leftover block therefore bricks the desktop app; stripping it
 *   on load is the only self-healing this plugin can do (it cannot run at all
 *   while the webserver row is failing, so a bricked install needs the README's
 *   manual step once).
 *
 * After stripping, the profile patch is back to the official default — a clean
 * "off". LAN access now comes from this plugin's own proxy (lib/lan-proxy.js),
 * never from a `webserver` override.
 */
const LEGACY_BLOCKS = [
	["# --- dsh-LAN install block (managed - do not edit) ---", "# --- end dsh-LAN install block ---"],
	["# --- dsh-LAN toggle block (managed - do not edit) ---", "# --- end dsh-LAN toggle block ---"],
	[BLOCK_BEGIN, BLOCK_END]
];
/** State-file key holding the DESIRED LAN state (the socket can no longer tell us). */
const LAN_STATE_KEY = "lanEnabled";
const MAX_PROXY_BODY_BYTES = 256 * 1024 * 1024;
const MAX_CONFIG_BODY_BYTES = 1024 * 1024;
/** How often the LAN proxy re-reads this machine's interface addresses. */
const PROXY_REFRESH_MS = 10000;
/**
 * Verdict lifetimes. A verdict we own (our own named rule) is stable; anything
 * else — and every refusal — is provisional, because the OS can change the real
 * state behind our back: Windows' own "allow this app" dialog creates a
 * program-scoped rule that our named-rule check cannot see, which is why the
 * card kept saying "blocked (needs admin)" after the user had already allowed
 * it (≤1.4.2). Refusals are therefore re-checked with a short backoff, in the
 * background, so the card converges on its own.
 */
const FIREWALL_TTL_STABLE_MS = 600 * 1000;
const FIREWALL_TTL_PROVISIONAL_MS = 60 * 1000;
/**
 * How soon an UNPROVEN verdict is re-checked. The first re-check has to be
 * quick: right after the switch flips, the rule we just created may still be
 * invisible to the OS, and the Windows "allow this app" dialog may be waiting
 * for the user. 10s (<=1.5.6) made the card sit on "not allowed" long after the
 * truth had changed; 2s converges while the user is still looking at the switch,
 * and the doubling backoff keeps a genuinely blocked port from costing a query
 * every two seconds.
 */
const FIREWALL_RECHECK_MIN_MS = 2 * 1000;
const FIREWALL_RECHECK_MAX_MS = 60 * 1000;
/**
 * After the switch turns on, a NEGATIVE firewall verdict is not yet meaningful:
 * the rule add may be in flight, the OS dialog may be unanswered, and the first
 * probe can even beat the rule creation. For this long the card says "checking"
 * (green) instead of "blocked" — the state is genuinely unknown, and showing
 * the worst case here is what made a normal toggle look broken.
 */
const FIREWALL_SETTLE_MS = 15 * 1000;
/** How long a cold status call waits for the OS before answering "checking". */
const FIREWALL_STATUS_WAIT_MS = 1200;
const firewallSummaryCache = new Map();
const firewallRefreshInFlight = new Set();
let firewallRecheckAttempts = 0;
/** When LAN access was last turned on, and when a LAN peer was last admitted. */
let lanEnabledAt = 0;
let remotePeerSeenAt = 0;
let firewallFailureLogged = false;
/** Last time the degraded-fence warning was printed (service events repeat it). */
let fenceWarningAt = 0;

// ── LAN password fence ─────────────────────────────────────────────────────
// Transport for the dsh-lan-tool credential (the password itself, same scheme
// as the x-dsh-lan-key header the browser already sends): fetch calls carry
// the header (attached by lib/client.js), top-level navigations and WebSocket
// upgrades carry the session cookie (set on unlock, cleared on lock).
const LAN_KEY_HEADER = "x-dsh-lan-key";
const LAN_COOKIE_NAME = "dsh-lan-key";
// unlock/mint brute-force ledger: per-IP failures, lockout after threshold.
const UNLOCK_MAX_FAILS = 5;
const UNLOCK_LOCK_MS = 5 * 60 * 1000;
const unlockAttempts = new Map();

function dshHome() {
	return process.env.DSH_HOME ?? join(homedir(), ".dsh");
}

/**
 * Password/state file. The name intentionally stays `dsh-lan.json` (it is a
 * data file, not a package name): renaming it would discard the password of
 * every existing installation.
 */
function stateFile() {
	return join(dshHome(), "dsh-lan.json");
}

function readState() {
	try {
		const parsed = JSON.parse(readFileSync(stateFile(), "utf8"));
		return typeof parsed === "object" && parsed !== null ? parsed : {};
	} catch {
		return {};
	}
}

function writeState(state) {
	mkdirSync(dirname(stateFile()), { recursive: true });
	writeFileSync(stateFile(), JSON.stringify(state, null, 2) + "\n");
}

// ── active profile resolution ──────────────────────────────────────────────
// `profileContext` is provided by the profile boot for every launch path
// (`dsh web`, `dsh --profile …`, the desktop host) and carries the profile's
// name AND its patch path, so the switch reads and writes the file the harness
// actually watches. The row `config.profile` value is only a fallback.
let active = { profile: "web", patchPath: join(dshHome(), "profiles", "web", "cordis.patch.yml"), installAnchor: "" };

function profileOf(ctx, config) {
	let context = null;
	try {
		context = typeof ctx?.get === "function" ? ctx.get("profileContext") : null;
	} catch {
		context = null;
	}
	const fromContext = context?.name;
	const fromConfig = config?.profile;
	const profile = typeof fromContext === "string" && fromContext !== ""
		? fromContext
		: typeof fromConfig === "string" && fromConfig !== ""
			? fromConfig
			: "web";
	const patchPath = typeof context?.patchPath === "string" && context.patchPath !== ""
		? context.patchPath
		: join(dshHome(), "profiles", profile, "cordis.patch.yml");
	// Absolute path of the INSTALLED dsh package.json (`@deepseek-ai/dsh`). The
	// profile boot provides it on every launch path, and it is the only reliable
	// way to learn which DSH build is actually running: `@deepseek-ai/dsh` is not
	// a dependency of this plugin, so `require.resolve` from here cannot find it.
	const installAnchor = typeof context?.installAnchor === "string" ? context.installAnchor : "";
	return { profile, patchPath, installAnchor };
}

/** Bare hostname from the request's Host header (brackets stripped). */
function hostnameOf(req) {
	const raw = String(req.headers.host ?? "");
	const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(raw);
	if (bracketed) return bracketed[1].toLowerCase();
	return raw.split(":")[0].toLowerCase();
}

/**
 * Host-header loopback — DISPLAY ONLY (`/dsh-lan/status.loopback`), never an
 * access decision. See isLocalRequest() for why.
 */
function isLoopback(req) {
	const host = hostnameOf(req);
	return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

/** Normalize an address for comparison (brackets, zone id, v4-mapped form). */
function normalizeAddress(value) {
	let address = String(value ?? "").trim().toLowerCase();
	if (address === "") return "";
	const zone = address.indexOf("%"); // fe80::1%eth0
	if (zone !== -1) address = address.slice(0, zone);
	const bracketed = /^\[([^\]]+)\]$/.exec(address);
	if (bracketed) address = bracketed[1];
	if (address.startsWith("::ffff:")) address = address.slice("::ffff:".length);
	return address;
}

function isLoopbackAddress(address) {
	return address === "127.0.0.1" || address === "::1";
}

/**
 * Every address this machine owns (loopback plus every interface, IPv4 and
 * IPv6), cached briefly: the set follows DHCP/VPN changes and the test runs per
 * request. Used only to recognize OUR OWN addresses as "the host machine".
 */
const LOCAL_ADDRESS_TTL_MS = 10000;
let localAddressCache = { at: 0, set: new Set() };

function localHostAddresses() {
	const now = Date.now();
	if (now - localAddressCache.at < LOCAL_ADDRESS_TTL_MS) return localAddressCache.set;
	const set = new Set(["127.0.0.1", "::1"]);
	try {
		for (const list of Object.values(networkInterfaces())) {
			for (const iface of list ?? []) {
				const address = normalizeAddress(iface?.address);
				if (address !== "") set.add(address);
			}
		}
	} catch {
		// keep the loopback-only set
	}
	localAddressCache = { at: now, set };
	return set;
}

/**
 * Is this request from THE HOST MACHINE?
 *
 * Decided by the TCP peer address ONLY — loopback, or one of this machine's own
 * interface addresses (reaching your own LAN address from the same box is still
 * the same box). The Host header deliberately plays no part:
 *
 * - the desktop host can load the GUI under a name this code cannot enumerate
 *   (`[::1]`, which browsers report WITH brackets; the machine name; the LAN
 *   address; a webview that rewrites the host), and
 * - "the host machine is never asked for the LAN password" is a hard product
 *   rule (1.4.1): a hostname allow-list is exactly how 1.4.0 locked the desktop
 *   out of its own GUI with a password page nobody could satisfy.
 *
 * A LAN device cannot pass this test: the peer address is enforced by TCP, and
 * its address is not in this machine's set (spoofing `Host: 127.0.0.1` does not
 * help either). Residual trade-off, recorded in AGENTS.md §3.6: a browser ON
 * this machine that reaches the GUI through a rebinding domain is treated as
 * local, exactly like DSH's own loopback trust.
 */
function isLocalPeer(req) {
	const peer = normalizeAddress(req.socket?.remoteAddress);
	if (peer === "") return false;
	if (isLoopbackAddress(peer)) return true;
	return localHostAddresses().has(peer);
}

/** Access decision: the host machine is always local, LAN devices never are. */
function isLocalRequest(req) {
	return isLocalPeer(req);
}

/** Client IP for the unlock/mint brute-force ledger (best effort). */
function clientIp(req) {
	return req.socket?.remoteAddress ?? "unknown";
}

function unlockAllowed(req) {
	const entry = unlockAttempts.get(clientIp(req));
	return entry === void 0 || entry.lockedUntil <= Date.now();
}

function recordUnlockFail(req) {
	const ip = clientIp(req);
	const prev = unlockAttempts.get(ip) ?? { fails: 0, lockedUntil: 0 };
	const fails = prev.fails + 1;
	unlockAttempts.set(ip, {
		fails,
		lockedUntil: fails >= UNLOCK_MAX_FAILS ? Date.now() + UNLOCK_LOCK_MS : 0
	});
}

function resetUnlock(req) {
	unlockAttempts.delete(clientIp(req));
}

/**
 * One request header, in either shape DSH hands us: a node headers object, or a
 * WHATWG `Headers` (what `webserver/authorize` and the frontend fallback pass).
 * Returns "" when absent, so callers never branch on the shape.
 */
function readHeader(req, name) {
	const headers = req?.headers;
	if (headers === undefined || headers === null) return "";
	if (typeof headers.get === "function") return String(headers.get(name) ?? "");
	const value = headers[name] ?? headers[name.toLowerCase()];
	if (Array.isArray(value)) return value.join(", ");
	return typeof value === "string" ? value : "";
}

/** Raw dsh-lan-tool credential from the request (header first, then cookie). */
function lanKeyOf(req) {
	const headerKey = readHeader(req, LAN_KEY_HEADER);
	if (headerKey !== "") return headerKey;
	const rawCookie = readHeader(req, "cookie");
	if (rawCookie === "") return "";
	for (const segment of rawCookie.split(";")) {
		const at = segment.indexOf("=");
		if (at === -1) continue;
		if (segment.slice(0, at).trim() !== LAN_COOKIE_NAME) continue;
		try {
			return decodeURIComponent(segment.slice(at + 1).trim());
		} catch {
			return "";
		}
	}
	return "";
}

/** Whether the request carries the dsh-lan-tool password (header or cookie). */
function hasLanCredential(req) {
	const key = lanKeyOf(req);
	return key !== "" && passwordMatches(readState(), key);
}

function hashPassword(password, salt) {
	return createHash("sha256").update(salt).update(password).digest("hex");
}

function passwordMatches(state, candidate) {
	if (typeof state.passwordHash !== "string" || typeof state.salt !== "string") return false;
	const actual = Buffer.from(hashPassword(String(candidate), state.salt), "hex");
	const expected = Buffer.from(state.passwordHash, "hex");
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Bump the password epoch whenever the password is set or cleared. */
function bumpPasswordVersion(state) {
	state.passwordVersion = (typeof state.passwordVersion === "number" ? state.passwordVersion : 0) + 1;
	return state;
}

function lanAddresses() {
	const out = [];
	for (const list of Object.values(networkInterfaces())) {
		for (const iface of list ?? []) {
			if (iface.family === "IPv4" && !iface.internal) out.push(iface.address);
		}
	}
	return out;
}

// ── firewall (cross-platform) ──────────────────────────────────────────────
// Windows: manage the Windows Defender Firewall rule (private+domain) via
// netsh, exactly as before. Linux: use the first available firewall manager
// among firewalld / ufw / iptables. When no supported firewall tool is found
// (common on desktop distros and containers) the port needs no rule and the
// plugin reports the firewall as unmanaged-but-open. When a tool exists but
// the plugin lacks permission (needs root), the rule cannot be asserted and
// the UI reports "needs admin" — the same posture as Windows without admin.

function spawnTool(cmd, args) {
	const result = spawnSync(cmd, args, {
		shell: false,
		encoding: "utf8",
		windowsHide: process.platform === "win32",
		timeout: 20000
	});
	return { ok: result.status === 0, out: result.stdout ?? "", err: result.stderr ?? "", error: result.error };
}

function execFileAsync(cmd, args, timeout = 20000) {
	return new Promise((resolve) => {
		execFile(
			cmd,
			args,
			{ shell: false, encoding: "utf8", windowsHide: process.platform === "win32", timeout },
			(error, stdout, stderr) => {
				resolve({ ok: !error, out: stdout ?? "", err: stderr ?? "", error });
			}
		);
	});
}

async function ufwRuleExistsAsync(port) {
	const result = await execFileAsync("ufw", ["status"]);
	return result.ok && new RegExp(`${port}/tcp\\s+ALLOW`, "i").test(result.out);
}

/** True when the binary can be spawned (exists on PATH / at its usual spot). */
function toolAvailable(cmd) {
	return spawnTool(cmd, ["--version"]).error === undefined;
}

const netshBackend = {
	label: "netsh",
	ruleExists: () => ruleExistsByName(FIREWALL_RULE_NAME),
	addRule: (port) => spawnTool("netsh", ["advfirewall", "firewall", "add", "rule", `name=${FIREWALL_RULE_NAME}`, "dir=in", "action=allow", "protocol=TCP", `localport=${port}`, "profile=private,domain"]).ok,
	removeRule: () => {
		if (!ruleExistsByName(FIREWALL_RULE_NAME)) return true;
		return spawnTool("netsh", ["advfirewall", "firewall", "delete", "rule", `name=${FIREWALL_RULE_NAME}`]).ok;
	}
};

function ruleExistsByName(ruleName) {
	return spawnTool("netsh", ["advfirewall", "firewall", "show", "rule", `name=${ruleName}`]).ok;
}

const firewalldBackend = {
	label: "firewalld",
	available: () => toolAvailable("firewall-cmd") && spawnTool("firewall-cmd", ["--state"]).ok,
	ruleExists: (port) => spawnTool("firewall-cmd", ["--permanent", "--query-port", `${port}/tcp`]).ok,
	addRule: (port) => {
		const add = spawnTool("firewall-cmd", ["--permanent", "--add-port", `${port}/tcp`]);
		const reload = spawnTool("firewall-cmd", ["--reload"]);
		return add.ok && reload.ok;
	},
	removeRule: (port) => {
		const del = spawnTool("firewall-cmd", ["--permanent", "--remove-port", `${port}/tcp`]);
		const reload = spawnTool("firewall-cmd", ["--reload"]);
		return del.ok && reload.ok;
	}
};

const ufwBackend = {
	label: "ufw",
	available: () => toolAvailable("ufw"),
	ruleExists: (port) => {
		const result = spawnTool("ufw", ["status"]);
		return result.ok && new RegExp(`${port}/tcp\\s+ALLOW`, "i").test(result.out);
	},
	addRule: (port) => spawnTool("ufw", ["allow", `${port}/tcp`]).ok,
	removeRule: (port) => spawnTool("ufw", ["delete", "allow", `${port}/tcp`]).ok
};

const iptablesBackend = {
	label: "iptables",
	available: () => toolAvailable("iptables"),
	ruleExists: (port) => spawnTool("iptables", ["-C", "INPUT", "-p", "tcp", "--dport", String(port), "-j", "ACCEPT"]).ok,
	addRule: (port) => spawnTool("iptables", ["-A", "INPUT", "-p", "tcp", "--dport", String(port), "-j", "ACCEPT"]).ok,
	removeRule: (port) => spawnTool("iptables", ["-D", "INPUT", "-p", "tcp", "--dport", String(port), "-j", "ACCEPT"]).ok
};

let firewallBackendCache = null;

function firewallBackend() {
	if (firewallBackendCache !== null) return firewallBackendCache;
	let backend = null;
	if (process.platform === "win32") {
		backend = netshBackend;
	} else if (process.platform === "linux") {
		if (firewalldBackend.available()) backend = firewalldBackend;
		else if (ufwBackend.available()) backend = ufwBackend;
		else if (iptablesBackend.available()) backend = iptablesBackend;
	}
	firewallBackendCache = backend;
	return backend;
}

function firewallRuleExists(port) {
	const backend = firewallBackend();
	return backend !== null && backend.ruleExists(port);
}

/**
 * Delete-and-add: recreating the rule is idempotent and locale-proof (netsh
 * output is localized, so parsing the current rule's port is fragile; the
 * Linux backends follow the same recreate pattern).
 */
function ensureFirewallRule(port) {
	const backend = firewallBackend();
	if (backend === null) return true;
	backend.removeRule(port);
	return backend.addRule(port);
}

function removeFirewallRule(port) {
	const backend = firewallBackend();
	if (backend === null) return true;
	return backend.removeRule(port);
}

/**
 * One-time cleanup of the pre-rename rule names. Linux backends match rules by
 * port, not by name, so a renamed rule leaves nothing behind there.
 */
function removeLegacyFirewallRules(log) {
	if (process.platform !== "win32") return;
	for (const ruleName of LEGACY_FIREWALL_RULE_NAMES) {
		if (!ruleExistsByName(ruleName)) continue;
		const removed = spawnTool("netsh", ["advfirewall", "firewall", "delete", "rule", `name=${ruleName}`]).ok;
		log(`migration: legacy firewall rule "${ruleName}" ${removed ? "removed" : "could not be removed (needs admin)"}`);
	}
}

/**
 * Does a Windows port spec ("Any", "19387", "80,443", "8000-8100") cover this
 * port? Pure string work, so it is unit-testable.
 */
function portSpecCovers(spec, port) {
	const wanted = String(port);
	for (const raw of String(spec ?? "").split(",")) {
		const part = raw.trim();
		if (part === "") continue;
		if (part.toLowerCase() === "any") return true;
		if (part === wanted) return true;
		const range = /^(\d+)\s*-\s*(\d+)$/.exec(part);
		if (range !== null && Number(range[1]) <= Number(wanted) && Number(wanted) <= Number(range[2])) return true;
	}
	return false;
}

/** Normalize a Windows path for comparison. */
function sameImage(a, b) {
	const norm = (value) => String(value ?? "").replace(/\//g, "\\").toLowerCase();
	const left = norm(a);
	const right = norm(b);
	if (left === "" || right === "") return false;
	if (left === right) return true;
	// Fall back to the file name: Windows stores the same image under different
	// prefixes (short names, env-var forms) in its own auto-created rules.
	return left.slice(left.lastIndexOf("\\") + 1) === right.slice(right.lastIndexOf("\\") + 1);
}

/**
 * Does one inbound allow rule really admit THIS process on this port?
 *
 * The program test is essential, not decoration: Windows' own "allow this app"
 * dialog creates a PROGRAM-scoped rule with `LocalPort = Any`, and there are
 * plenty of unrelated rules with `Any` ports (measured: 130 inbound allow rules
 * on the author's machine, the first `Any` hit belonged to Wi-Fi Direct). A
 * port-only test would report "open" for anybody.
 */
function ruleAdmitsPort(rule, port, exePath) {
	const protocol = String(rule?.protocol ?? "Any").toUpperCase();
	if (protocol !== "ANY" && protocol !== "TCP") return false;
	if (!portSpecCovers(rule?.port, port)) return false;
	const program = String(rule?.program ?? "").trim();
	if (program === "" || program.toLowerCase() === "any") return true;
	return exePath !== "" && sameImage(program, exePath);
}

/**
 * One PowerShell pass over the inbound allow rules, filtered inside PowerShell
 * (the per-rule join is what costs; a full pass measured ~4s for 130 rules, so
 * this must never run inline in a request). Emits the first rule that admits
 * `Exe` on `Port` as JSON, or nothing.
 */
function windowsAllowScript(port, exePath) {
	const psString = (value) => "'" + String(value).replace(/'/g, "''") + "'";
	return [
		// Windows PowerShell writes its redirected stdout in the console codepage
		// (GBK on a Chinese system), so an allow rule whose DisplayName is Chinese
		// arrived as mojibake ("������ѧУ�˻�") once decoded as UTF-8. Ask for
		// UTF-8 explicitly; sanitizeFirewallNote() is the belt to these braces.
		"[Console]::OutputEncoding=[Text.Encoding]::UTF8",
		"$ErrorActionPreference='Stop'",
		`$Port=${psString(port)}; $Exe=${psString(exePath)}`,
		"foreach ($r in (Get-NetFirewallRule -Direction Inbound -Enabled True -Action Allow)) {",
		"  $p = $r | Get-NetFirewallPortFilter",
		"  $proto = [string]$p.Protocol",
		"  if ($proto -ne 'Any' -and $proto -ne 'TCP') { continue }",
		"  $spec = [string]$p.LocalPort",
		"  $covers = $false",
		"  foreach ($part in ($spec -split ',')) {",
		"    $t = $part.Trim()",
		"    if ($t -eq 'Any' -or $t -eq $Port) { $covers = $true; break }",
		"    if ($t -match '^(\\d+)-(\\d+)$' -and [int]$Matches[1] -le [int]$Port -and [int]$Port -le [int]$Matches[2]) { $covers = $true; break }",
		"  }",
		"  if (-not $covers) { continue }",
		"  $a = $r | Get-NetFirewallApplicationFilter",
		"  $prog = [string]$a.Program",
		"  if ($prog -ne '' -and $prog -ne 'Any' -and $prog.ToLower() -ne $Exe.ToLower()) { continue }",
		"  [pscustomobject]@{ name=[string]$r.DisplayName; port=$spec; protocol=$proto; program=$prog } | ConvertTo-Json -Compress",
		"  break",
		"}",
	].join("\n");
}

/**
 * A rule name is shown verbatim in the settings card, so never let a decoding
 * accident reach it: drop replacement characters (the signature of "decoded
 * with the wrong codepage") and control characters, and fall back to a neutral
 * label when nothing legible is left.
 */
function sanitizeFirewallNote(value, fallback) {
	const text = String(value ?? "")
		.replace(/\uFFFD+/g, "")
		.replace(/[\u0000-\u001f\u007f]+/g, " ")
		.trim();
	if (text === "") return fallback;
	return text.length > 60 ? text.slice(0, 57) + "…" : text;
}

/** Ask the OS which rule admits this port, or `null` when we cannot tell. */
async function windowsPortAllowed(port) {
	const script = windowsAllowScript(port, process.execPath ?? "");
	const result = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], 60000);
	if (!result.ok) return null;
	const text = result.out.trim();
	if (text === "") return { allowed: false, name: "" };
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	const rules = Array.isArray(parsed) ? parsed : [parsed];
	for (const rule of rules) {
		// Re-validate in JS: the OS side is a fast filter, this is the verdict.
		if (ruleAdmitsPort(rule, port, String(process.execPath ?? ""))) {
			return { allowed: true, name: String(rule?.name ?? "").trim() };
		}
	}
	return { allowed: false, name: "" };
}

/** One verdict; may spawn processes, so it only ever runs in the background. */
async function probeFirewall(port, enabled) {
	const backend = firewallBackend();
	if (backend === null) {
		return { ok: true, managed: false, note: "no supported firewall detected", source: "none" };
	}
	if (backend.label === "ufw") {
		const exists = await ufwRuleExistsAsync(port);
		return { ok: enabled ? exists : !exists, managed: true, note: backend.label, source: "plugin" };
	}
	const ours = backend.ruleExists(port);
	if (!enabled) return { ok: !ours, managed: true, note: backend.label, source: "plugin" };
	if (ours) return { ok: true, managed: true, note: backend.label, source: "plugin" };
	// Our rule is missing — usually because adding it needs admin. The LAN can
	// still be open: (a) a LAN device already got through, or (b) the user
	// allowed the OS dialog, which creates a rule we do not own.
	if (remotePeerSeenAt > 0 && (lanEnabledAt === 0 || remotePeerSeenAt >= lanEnabledAt)) {
		return { ok: true, managed: false, note: "LAN device admitted", source: "observed" };
	}
	if (process.platform === "win32") {
		const system = await windowsPortAllowed(port);
		if (system !== null && system.allowed) {
			return { ok: true, managed: false, note: sanitizeFirewallNote(system.name, "Windows rule"), source: "system" };
		}
	}
	return { ok: false, managed: true, note: backend.label, source: "plugin" };
}

/** Refresh one cache entry; concurrent refreshes of the same key are coalesced. */
async function refreshFirewallSummary(cacheKey, port, enabled) {
	if (firewallRefreshInFlight.has(cacheKey)) return;
	firewallRefreshInFlight.add(cacheKey);
	try {
		const value = await probeFirewall(port, enabled);
		const stable = value.ok === true && value.source === "plugin";
		if (stable) firewallRecheckAttempts = 0;
		const ttl = stable
			? FIREWALL_TTL_STABLE_MS
			: Math.min(FIREWALL_RECHECK_MAX_MS, FIREWALL_RECHECK_MIN_MS * 2 ** firewallRecheckAttempts);
		firewallSummaryCache.set(cacheKey, { value, expiresAt: Date.now() + ttl });
		if (!stable) firewallRecheckAttempts += 1;
	} finally {
		firewallRefreshInFlight.delete(cacheKey);
	}
}

/**
 * Firewall verdict for `/dsh-lan/status`: stale-while-revalidate. No request
 * ever waits on the OS query (a full rule pass is seconds); a stale entry is
 * returned as-is and refreshed in the background with a 2s→60s backoff, which
 * is what lets the card flip to "open" by itself a few seconds after the user
 * clicks Allow in the Windows dialog.
 *
 * A COLD entry (right after the switch flipped) still waits briefly, because
 * "we just created the rule" is answerable in milliseconds and the card should
 * show it at once. If the OS needs longer than {@link FIREWALL_STATUS_WAIT_MS},
 * the answer is `checking: true` — an honest "not known yet" — and the verdict
 * lands in the cache behind it.
 */
async function firewallSummary(port, enabled) {
	const cacheKey = `${port}:${enabled}`;
	const cached = firewallSummaryCache.get(cacheKey);
	if (cached !== void 0) {
		// A failed probe must not turn the status route into a 500: keep the last
		// verdict and try again on the next re-check.
		if (cached.expiresAt <= Date.now()) void refreshFirewallSummary(cacheKey, port, enabled).catch(() => {});
		return cached.value;
	}
	const refresh = refreshFirewallSummary(cacheKey, port, enabled).catch(() => undefined);
	const settled = await Promise.race([
		refresh.then(() => firewallSummaryCache.get(cacheKey)?.value),
		boundedSleep(FIREWALL_STATUS_WAIT_MS)
	]);
	if (settled !== undefined) return settled;
	return { ok: false, managed: true, note: "checking", source: "plugin", checking: true };
}

/** Resolve after `ms`; the timer never keeps the process alive. */
function boundedSleep(ms) {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(undefined), ms);
		if (typeof timer?.unref === "function") timer.unref();
	});
}

// ── the managed profile-patch block ────────────────────────────────────────

function escapeRegex(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readPatchContent(file) {
	try {
		return existsSync(file) ? readFileSync(file, "utf8") : "";
	} catch {
		return "";
	}
}

function stripBlock(content, begin, end) {
	const pattern = new RegExp(`\\r?\\n?${escapeRegex(begin)}[\\s\\S]*?${escapeRegex(end)}\\r?\\n?`, "g");
	return content.replace(pattern, "\n");
}

/** Strip every managed block this plugin (or its ancestors) may have written. */
function stripLegacyBlocks(content) {
	let out = content;
	for (const [begin, end] of LEGACY_BLOCKS) out = stripBlock(out, begin, end);
	return out;
}

function hasLegacyBlocks(content) {
	return LEGACY_BLOCKS.some(([begin]) => content.includes(begin));
}

/**
 * A patch file that has become empty must stay a YAML sequence (`[]`), or the
 * loader rejects it; otherwise keep the user's content verbatim.
 */
function tidyPatch(content) {
	const trimmed = content.trim();
	return trimmed === "" ? "[]\n" : `${trimmed}\n`;
}

/**
 * Remove every managed block from the profile patch. v1.5.0: this is the ONLY
 * writer this plugin has for that file — there is no block to compose any more.
 *
 * The old managed block set `webserver.host`, and on DSH 0.2.1-rc.2 no value it
 * could set is both legal and survivable: wildcards are rejected by the schema
 * (and `webserver` is required, so the app will not start), and the desktop
 * shell authenticates against a URL it builds with a hardcoded `127.0.0.1`, so
 * any concrete non-loopback bind breaks its handshake. LAN access therefore
 * comes from lib/lan-proxy.js instead, and this function exists to undo the
 * damage older versions left on disk.
 * @param patchPath - profile patch to clean.
 * @returns whether the file changed.
 */
function clearLanBlock(patchPath = active.patchPath) {
	const content = readPatchContent(patchPath);
	const next = tidyPatch(stripLegacyBlocks(content));
	if (next === content) return false;
	mkdirSync(dirname(patchPath), { recursive: true });
	writeFileSync(patchPath, next);
	return true;
}

/**
 * The LAN port the user pinned, or undefined to follow DSH's own port.
 *
 * Pinning matters because DSH's port is OS-assigned on every launch (the desktop
 * launcher passes `--port 0`), so the LAN URL changes each start — and a page
 * already open on the LAN then reconnects to a dead port for ever ("重新
 * connecting" with the session list still on screen). Pinning belongs HERE, on
 * the plugin's own listener, and not on DSH's: a `webserver` override with a
 * busy port would stop the whole app from starting (see LEGACY_BLOCKS), while a
 * busy LAN port only means "no LAN access" plus a clear line in the card.
 */
function lanPortSetting() {
	const port = readState().lanPort;
	return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : undefined;
}

/**
 * `ctx.webServer.port` / `ctx.webServer.host`, or a neutral value when the
 * service is gone.
 *
 * A cordis service getter THROWS once the providing fiber is disposed — and a
 * torn-down composition is exactly when this plugin's handlers still get hit
 * (`dsh-host-webserver` answers 400 with an empty body to any route handler
 * that throws). Reading through these helpers keeps a broken composition from
 * turning every `/dsh-lan/*` call — and the whole GUI behind it — into a 400.
 */
function webServerPort(ctx) {
	try {
		const port = ctx?.webServer?.port;
		return Number.isInteger(port) ? port : 0;
	} catch {
		return 0;
	}
}

function webServerHost(ctx) {
	try {
		const host = ctx?.webServer?.host;
		return typeof host === "string" ? host : "";
	} catch {
		return "";
	}
}

/** The port the LAN door listens on: the pinned one, else DSH's own. */
function lanListenPort(ctx) {
	const pinned = lanPortSetting();
	if (pinned !== undefined) return pinned;
	return webServerPort(ctx);
}

/** Desired state: the user's toggle, recorded in the state file. */
function desiredLanOn() {
	return readState()[LAN_STATE_KEY] === true;
}

/** Record the desired state; returns whether it changed. */
function setDesiredLanOn(enabled) {
	const state = readState();
	if ((state[LAN_STATE_KEY] === true) === enabled) return false;
	state[LAN_STATE_KEY] = enabled;
	writeState(state);
	return true;
}

/**
 * Which DSH build is running, or "" when it cannot be read.
 * @returns the `version` field of the installed `@deepseek-ai/dsh` manifest.
 */
function readDshVersion() {
	if (typeof active.installAnchor !== "string" || active.installAnchor === "") return "";
	try {
		const manifest = JSON.parse(readFileSync(active.installAnchor, "utf8"));
		return typeof manifest.version === "string" ? manifest.version : "";
	} catch {
		return "";
	}
}

/**
 * Close the LAN door whenever the plugin OR the DSH build changes (v1.9.0).
 *
 * The version gate only decides whether the plugin may load at all; it cannot
 * know whether the internals this plugin patches still behave the same way. So
 * every install, upgrade, downgrade, or DSH update starts with the door CLOSED
 * and the switch OFF, and turning it back on runs the compatibility self-check
 * in `probeContract()` — a user-initiated action that can also report a failure.
 *
 * A plain restart of the same plugin on the same DSH build keeps the switch
 * where the user left it; only a change of identity resets it.
 * @param log - diagnostic sink.
 * @returns true when the switch was forced off.
 */
function reconcileBuildIdentity(log) {
	const state = readState();
	const dshVersion = readDshVersion();
	const previousPlugin = typeof state.pluginVersion === "string" ? state.pluginVersion : "";
	const previousDsh = typeof state.dshVersion === "string" ? state.dshVersion : "";
	const pluginChanged = previousPlugin !== PLUGIN_VERSION;
	const dshChanged = previousDsh !== dshVersion;
	if (!pluginChanged && !dshChanged) return false;
	const wasOn = state[LAN_STATE_KEY] === true;
	state.pluginVersion = PLUGIN_VERSION;
	state.dshVersion = dshVersion;
	state[LAN_STATE_KEY] = false;
	if (wasOn) state.autoDisabled = { plugin: PLUGIN_VERSION, dsh: dshVersion || null };
	writeState(state);
	const what = [
		pluginChanged ? `plugin ${previousPlugin || "(new)"} -> ${PLUGIN_VERSION}` : "",
		dshChanged ? `DSH ${previousDsh || "(unknown)"} -> ${dshVersion || "(unknown)"}` : ""
	].filter(Boolean).join(", ");
	log(`LAN access switched off: ${what}. Turning it on runs a compatibility self-check`);
	return true;
}

/** The last self-check failure, or null. Process-local: a restart re-probes. */
let probeFailure = null;
/**
 * Why the last enable attempt could not open a listener, or null (v1.9.2).
 *
 * Separate from `probeFailure`: this one is about the socket, not the contract.
 * Shown in red on the card so the switch never sits on "正在生效…" without a
 * reason.
 */
let applyError = null;
/**
 * Process-global hand-off between plugin instances (v1.9.2).
 *
 * Routes can be reclaimed (v1.9.1), but an old instance's LAN LISTENERS cannot:
 * they keep the port and answer 503 from a dead context, so the new instance
 * binds nothing and the card shows "正在生效…" for ever. Every instance now
 * publishes a `retire` hook on a process-global symbol and the next instance
 * calls it before doing anything else.
 */
const INSTANCE_SLOT = Symbol.for("dsh-lan-tool.instance");

/**
 * Decide whether this DSH build still offers the contract this plugin patches.
 *
 * Deliberately a CAPABILITY check, not a version comparison: the gate range
 * admits every 0.2.3 build, and only the running code can say whether the two
 * seams are still there. Anything missing means "do not open the door".
 * @param ctx - plugin context carrying `connection` and `webServer`.
 * @returns `{ ok, reason }`; `reason` names the missing piece.
 */
function probeContract(ctx) {
	let connection;
	try {
		connection = ctx.get("connection");
	} catch {
		return { ok: false, reason: "connection service" };
	}
	if (connection === void 0 || typeof connection.isTrustedRequest !== "function") {
		return { ok: false, reason: "connection.isTrustedRequest" };
	}
	const authentication = connection.authentication;
	if (authentication === void 0 || typeof authentication.authenticate !== "function") {
		return { ok: false, reason: "connection.authentication.authenticate" };
	}
	let registering = false;
	try {
		registering = typeof ctx.webServer?.register === "function";
	} catch {
		registering = false;
	}
	if (!registering) return { ok: false, reason: "webServer.register" };
	if (!ensureFencePatched(ctx, () => {})) return { ok: false, reason: "the LAN fence" };
	return { ok: true, reason: "" };
}

/**
 * End-to-end self-check through the just-opened door (v1.9.0).
 *
 * `probeContract()` proves the seams exist; this proves they WORK together:
 * a credential-less request to the landing page must come back 200 (proxy →
 * fence → `anonymous` route → handler), and a credential-less request to `/`
 * must still be redirected (the door is not simply wide open). Both run from
 * this machine against the LAN address, i.e. through the same path a phone
 * takes. Skipped when nothing was bound (no LAN interface), where there is
 * nothing to probe.
 * @param proxy - the live proxy.
 * @returns `{ ok, reason }`.
 */
async function probeLive(proxy) {
	const addresses = proxy.addresses();
	const port = proxy.port();
	if (addresses.length === 0 || !Number.isInteger(port) || port <= 0) return { ok: true, reason: "" };
	const base = `http://${addresses[0]}:${String(port)}`;
	const timed = (promise) => Promise.race([
		promise,
		new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error("timeout")), 3000); timer.unref?.(); })
	]);
	try {
		const landing = await timed(fetch(`${base}/dsh-lan/`, { redirect: "manual" }));
		if (landing.status !== 200) return { ok: false, reason: `landing page answered ${String(landing.status)}` };
		const bare = await timed(fetch(`${base}/`, { redirect: "manual" }));
		if (bare.status !== 302) return { ok: false, reason: `an unauthenticated "/" answered ${String(bare.status)}` };
		return { ok: true, reason: "" };
	} catch (error) {
		return { ok: false, reason: `self-check request failed (${String(error?.message ?? error)})` };
	}
}

/**
 * Whether a bind address is a loopback literal (127/8 or `::1`, including the
 * IPv4-mapped spelling). This replaces the old `=== "0.0.0.0"` test: the fence
 * must protect any listener that is reachable from off-box, and after 0.2.1 the
 * interesting case is a concrete LAN address rather than the wildcard.
 */
function isLoopbackLiteral(host) {
	const address = normalizeAddress(host);
	if (address === "") return false;
	if (address === "::1") return true;
	return /^127\./.test(address);
}

/** Real state: DSH's own listener is reachable from off-box (not loopback). */function boundToNonLoopback(ctx) {
	try {
		const host = ctx?.webServer?.host;
		return typeof host === "string" && host !== "" && !isLoopbackLiteral(host);
	} catch {
		return false;
	}
}

/**
 * Whether ANYTHING off-box can reach this DSH — the condition that decides
 * whether the request fence must be installed.
 *
 * It is deliberately broader than {@link boundToNonLoopback}: proxied LAN
 * traffic also needs it, and that is not obvious. The proxy only forwards bytes;
 * admission is still DSH's decision, and DSH's own `isTrustedApiRequest` accepts
 * a request only when its Host authority is loopback, the listener's bind
 * address, or a declared `trustedHosts` entry. Proxied requests deliberately
 * keep the browser's `Host` (the LAN authority — see lib/lan-proxy.js), so the
 * official fence rejects every one of them with 403: the page would load while
 * every API call failed. Installing our fence fixes that, because it admits
 * anything whose TCP peer is this machine — and through the proxy that is
 * exactly what a password-checked LAN client looks like.
 *
 * (Missing this is what made 1.5.0 load the GUI over the LAN but 403 all of its
 * RPC; test/lan-proxy-e2e.mjs now compares the local and LAN status of the same
 * paths, so the proxy has to be transparent, not merely reachable.)
 */
function lanDoorOpen(ctx) {
	if (boundToNonLoopback(ctx)) return true;
	return lanProxy !== null && lanProxy.listening();
}

/**
 * "This request really came from the host machine's own browser."
 *
 * Deliberately stricter than {@link isLocalRequest}: through the proxy every LAN
 * client also has a loopback peer, so a peer-only test would let a device that
 * merely knows the password change the password, flip the switch, or read the
 * diagnostics. The proxy stamps what it forwards, so a stamped request is known
 * to be off-box even though its socket says otherwise.
 *
 * Host-only endpoints use this; the *posture* flag in `buildStatus().local` keeps
 * the peer-only meaning on purpose (it drives the client's gate decision, which
 * must not change under this hardening).
 * @param req - request to classify.
 * @returns true only for an unstamped request from this machine.
 */
function isHostOnlyRequest(req) {
	return isLocalRequest(req) && !viaProxy(req);
}

/**
 * One-time upgrade migration (refactor plan §4.8), idempotent by construction:
 *
 * 1. strip every managed block (installer-era, toggle-era, and the pre-1.5.0
 *    LAN block). The profile layer overrides every bundle layer, so a leftover
 *    block keeps overriding the bundle patch forever — and since 0.2.1 a
 *    leftover LAN block is fatal, not just unsafe: its `host: '0.0.0.0'` is
 *    rejected by the `webserver` schema, which is a required row;
 * 2. remove the pre-rename firewall rule names, which no code can reach any
 *    more once `FIREWALL_RULE_NAME` changed.
 *
 * After step 1 the profile patch is back to the official default
 * (127.0.0.1 + gzip). LAN access now lives in this plugin's own proxy, so the
 * desired state comes from the state file rather than from a patch block.
 * NOTE: this runs during plugin activation, which cannot happen while the
 * webserver row is failing to activate — a profile that is already bricked by a
 * leftover block needs the manual step documented in README once.
 */
function migrateLegacy(ctx, log) {
	let migrated = false;
	const content = readPatchContent(active.patchPath);
	if (hasLegacyBlocks(content)) {
		const stripped = stripLegacyBlocks(content);
		if (stripped !== content) {
			mkdirSync(dirname(active.patchPath), { recursive: true });
			writeFileSync(active.patchPath, tidyPatch(stripped));
			migrated = true;
			log(`migration: removed a managed block from ${active.patchPath} — on DSH 0.2.1 a leftover LAN block's wildcard bind makes the app refuse to start, so it is stripped on sight`);
		}
	}
	const state = readState();
	if (state.legacyCleanupDone !== true) {
		removeLegacyFirewallRules(log);
		state.legacyCleanupDone = true;
		writeState(state);
	}
	return migrated;
}

// ── request fence ──────────────────────────────────────────────────────────

// Every connection instance ever wrapped (the tree recreates the service a
// number of times during boot composition; each gets its own wrapper pair).
const fenceWraps = new Set();
let fenceInstallLogged = false;
/**
 * The LAN proxy of the CURRENT apply() (v1.5.0). The LAN door is this plugin's
 * own listener now, so "is LAN on?" is "is this listening?" — and its `admit()`
 * closure is the gate, which is why dispose() must close it immediately rather
 * than leaving it for the 8-second removal timer.
 */
let lanProxy = null;

function enforcementState(ctx) {
	const exposed = boundToNonLoopback(ctx);
	const proxied = lanProxy !== null && lanProxy.listening();
	if (!exposed && !proxied) return "off";
	try {
		const connection = typeof ctx?.get === "function" ? ctx.get("connection") : void 0;
		// Both doors need the fence: the proxy's gate is its own admit(), but DSH's
		// trust funnel still has to accept the LAN authority for the API to answer
		// (see patchedIsTrusted). A recomposition can drop the patch either way.
		return fenceInstalled(connection) ? "full" : "degraded";
	} catch {
		return "degraded";
	}
}

/**
 * Last distinct (host, peer) pairs the fence judged, for diagnosis. "Why did the
 * gate fire on MY machine?" used to be unanswerable without guessing which name
 * the desktop window used; now the host reads it back from /dsh-lan/status.
 * Host-machine eyes only (the status payload hides it from LAN devices).
 */
const seenRequestHosts = new Map();
function noteRequestHost(req, local) {
	// A peer that is NOT this machine got a request through, which by itself
	// proves the firewall admits LAN traffic on this port — the cheapest possible
	// "the LAN really works" signal for the settings card.
	if (local !== true) remotePeerSeenAt = Date.now();
	const key = `${hostnameOf(req) || "(no host)"} · peer=${normalizeAddress(req.socket?.remoteAddress) || "unknown"}`;
	const entry = seenRequestHosts.get(key);
	if (entry === void 0 && seenRequestHosts.size >= 12) return; // keep the first dozen
	seenRequestHosts.set(key, { local, count: (entry?.count ?? 0) + 1, at: Date.now() });
}

/**
 * Warn once when the browser half and the node half disagree: the app is running
 * a stale copy (usually "installed but never restarted"), which is exactly the
 * state that made 1.4.1 look broken.
 */
let clientVersionSeen = null;
function noteClientVersion(req, log) {
	const client = String(req.headers?.["x-dsh-lan-client"] ?? "");
	if (client === "" || client === clientVersionSeen) return;
	clientVersionSeen = client;
	if (client !== PLUGIN_VERSION) {
		log(`WARNING: browser half is ${client} but the node half is ${PLUGIN_VERSION} — the app is running a stale copy; fully quit and restart the desktop app`);
	}
}

/**
 * Decision log for the LAN door, host-only: which Host authorities the fence
 * judged, and how. See noteRequestHost().
 */

/**
 * LAN password fence over DSH's own request admission (runtime patch, no DSH
 * files touched).
 *
 * 0.2.3-alpha.1 rebuilt Connection around authentication PROVIDERS and moved
 * every request decision onto one path:
 *
 *   route (auth: required) → `webserver/authorize` (bail)
 *     → connection.isTrustedRequest(request)        — Host/Origin fence only
 *     → connection.authentication.authenticate(request) — credentials → Peer
 *
 * `requestRejection`, `browserAuth`, `authorizeIndex`, `authenticatedUrl`,
 * `isTrusted` and `admitConnection` are gone. Two public instance methods are
 * left on that path, so the fence wraps exactly those:
 *
 * 1. `isTrustedRequest` — the Host/Origin fence. Our proxy forwards with the
 *    browser's own LAN authority ON PURPOSE (the browser-session cookie is
 *    bound to it), and the official fence rejects every such request with 403.
 *    While the door is open, a request our proxy stamped is trusted.
 * 2. `connection.authentication.authenticate` — the credential step. A stamped
 *    request carrying this plugin's password IS authenticated: it receives the
 *    same owner Peer DSH hands its own browser session. Nothing else changes —
 *    without the password the official providers decide (DSH token, desktop
 *    shell cookie), so a stale/absent DSH session is still refused.
 *
 * Both patches exist only while the door is open, and both decide per request:
 * closing the door restores stock DSH immediately.
 */
function ensureFencePatched(ctx, log) {
	let connection;
	try {
		connection = ctx.get("connection");
	} catch {
		// A disposed context (teardown / failed reload) must report "not patched",
		// never throw into whatever asked.
		return false;
	}
	if (connection === void 0 || typeof connection.isTrustedRequest !== "function") return false;
	const authentication = connection.authentication;
	if (authentication === void 0 || typeof authentication.authenticate !== "function") return false;
	// Cordis's ctx.get() returns a fresh traceable Proxy on every access, so
	// comparing `wrap.connection === connection` can never match: the guard must
	// key on the __dshLanPatched marker instead. Otherwise every 10s refresh
	// nests another wrapper until the call stack overflows, and guarded()'s
	// catch retries the same chain forever (100% CPU, server unresponsive).
	if (fenceInstalled(connection)) return true;
	const origIsTrusted = connection.isTrustedRequest;
	const origAuthenticate = authentication.authenticate;
	/**
	 * A patched method must NEVER throw (v1.5.9).
	 *
	 * These run inside DSH's request path, where `dsh-host-webserver` turns any
	 * thrown handler into `400 Bad Request` with an empty body. While this
	 * plugin is being torn down — a reload, a removal, a composition that lost
	 * `webServer` — the closures below can reach a dead context and throw, and
	 * that took the WHOLE API down with it ("model calls fail with HTTP 400,
	 * plugins disappear, looks like the backend is gone"). So every decision
	 * falls back to the official method on ANY error: degraded means "stock
	 * DSH", never "broken DSH".
	 */
	const guarded = (fallback, decide) => function (request, ...rest) {
		try {
			return decide.call(this, request, ...rest);
		} catch {
			return fallback.call(this, request, ...rest);
		}
	};
	/**
	 * Decision 1 — the trust funnel.
	 *
	 * `isLocalRequest()` cannot answer here: `webserver/authorize` hands over a
	 * facts object whose `socket` is only `{ destroyed }`, with no address. The
	 * proxy stamp is the one signal that survives both shapes (a node headers
	 * object or a WHATWG `Headers`), and it is random per process plus stripped
	 * from every client-supplied copy, so it cannot be forged from outside.
	 *
	 * While the door is open, a stamped request is one our proxy already
	 * password-checked. Everything else keeps DSH's rule verbatim.
	 */
	const patchedIsTrusted = guarded(origIsTrusted, function (request) {
		noteSocketHost(request);
		if (lanDoorOpen(ctx) && viaProxy(request)) return true;
		return origIsTrusted.call(connection, request);
	});
	patchedIsTrusted.__dshLanPatched = true;
	/**
	 * Decision 2 — the credential.
	 *
	 * Same two conditions plus this plugin's password. A password-holding LAN
	 * client gets `{ peer: browserPeer }`, the very object DSH's own
	 * `isAuthenticated` branch returns, so every downstream check keeps its
	 * meaning (exact fetch routes want an owner Peer; api-remote-access decides
	 * per method). The password IS this plugin's credential by design, and the
	 * proxy has verified it before anything reaches this code.
	 */
	const patchedAuthenticate = guarded(origAuthenticate, function (request) {
		/**
		 * Two ways a password-holding client reaches DSH:
		 * - through this plugin's proxy (stamped) — the supported door;
		 * - a deliberate `dsh web --host <lan-ip>` deployment, where DSH's own
		 *   fence already accepts the authority and the password replaces the
		 *   token (the pre-1.5 behaviour of `requestRejection`). `trustedByDsd`
		 *   asks the ORIGINAL funnel, so a forged Host still fails: only the
		 *   listener's own bind address is accepted there.
		 */
		if (lanDoorOpen(ctx) && hasLanCredential(request)) {
			let admitted = viaProxy(request);
			if (!admitted) {
				try {
					admitted = origIsTrusted.call(connection, request) === true;
				} catch {
					admitted = false;
				}
			}
			if (admitted) return { peer: connection.browserPeer };
		}
		return origAuthenticate.call(authentication, request);
	});
	patchedAuthenticate.__dshLanPatched = true;
	connection.isTrustedRequest = patchedIsTrusted;
	authentication.authenticate = patchedAuthenticate;
	fenceWraps.add({ connection, authentication, origIsTrusted, origAuthenticate });
	if (!fenceInstallLogged && typeof log === "function") {
		fenceInstallLogged = true;
		log("LAN password fence installed (isTrustedRequest + authentication.authenticate)");
	}
	return true;
}

/**
 * Record a judged (host, peer) pair — only when the request really carries a
 * socket. `webserver/authorize` passes a facts object whose `socket` is just
 * `{ destroyed }`; treating that as a non-local peer would fake the "a LAN
 * device got through" firewall evidence (and the settings card would say the
 * port is open because the host's own page loaded).
 */
function noteSocketHost(request) {
	try {
		if (typeof request?.socket?.remoteAddress !== "string") return;
		noteRequestHost(request, isLocalRequest(request));
	} catch {}
}

function removeFencePatch(ctx, log) {
	if (fenceWraps.size === 0) return;
	for (const wrap of fenceWraps) {
		try {
			if (wrap.connection.isTrustedRequest?.__dshLanPatched === true) {
				wrap.connection.isTrustedRequest = wrap.origIsTrusted;
			}
		} catch {}
		try {
			if (wrap.authentication.authenticate?.__dshLanPatched === true) {
				wrap.authentication.authenticate = wrap.origAuthenticate;
			}
		} catch {}
	}
	fenceWraps.clear();
	fenceInstallLogged = false;
	if (typeof log === "function") log("LAN password fence removed");
}

/**
 * Whether the fence is fully in place: the trust funnel AND the credential
 * step. Either one missing means DSH would answer 403/401 to the LAN page.
 */
function fenceInstalled(connection) {
	try {
		if (connection?.isTrustedRequest?.__dshLanPatched !== true) return false;
		return connection.authentication?.authenticate?.__dshLanPatched === true;
	} catch {
		return false;
	}
}

/**
 * Keep the firewall, the fence and the LAN proxy aligned with the DESIRED state.
 *
 * Two doors can be open and each has its own gate:
 * - OUR proxy (the supported path since v1.5.0): its `admit()` checks the
 *   password;
 * - a DIRECT non-loopback bind of DSH's listener (a `dsh web --host <ip>`
 *   deployment, or a hand-written override): the request fence is the gate.
 *
 * The fence is installed for BOTH: proxied requests keep the LAN Host authority,
 * and DSH's trust funnel rejects a non-loopback authority, so without the fence
 * the API answers 403 even though the proxy let the client in.
 */
function syncEnforcement(ctx, log) {
	/**
	 * A deferred `refresh().then(() => syncEnforcement(...))` can still land while
	 * the composition is being torn down (the settings toggle and the pin both
	 * schedule one). The context is dead by then, so `ensureFencePatched` would
	 * answer false and log "enforcement degraded" on every shutdown — a false
	 * alarm that hides the one case the line exists for. Nothing is enforceable
	 * without a connection service either, so return quietly.
	 */
	let alive = false;
	try {
		alive = typeof ctx?.get === "function" && ctx.get("connection") !== undefined;
	} catch {
		alive = false;
	}
	if (!alive) return;
	// The firewall must admit the port LAN devices actually connect to — the
	// plugin's listener, which is DSH's port only while nothing is pinned.
	const port = lanListenPort(ctx);
	if (desiredLanOn() && port > 0) {
		if (lanEnabledAt === 0) lanEnabledAt = Date.now();
		if (lanProxy !== null) void lanProxy.refresh();
		if (!ensureFirewallRule(port) && !firewallFailureLogged) {
			firewallFailureLogged = true;
			log("firewall: could not create the rule (needs admin) — Windows asks once when the port opens, and the settings card picks the resulting system rule up on its own");
		}
	} else {
		lanEnabledAt = 0;
		remotePeerSeenAt = 0;
		if (port > 0) removeFirewallRule(port);
	}
	if (lanDoorOpen(ctx)) {
		if (!ensureFencePatched(ctx, log)) {
			// Service events fire on every (re)creation, so a recomposition would
			// otherwise print this dozens of times a second while the connection
			// service is momentarily absent. Keep the signal, cap the noise.
			const now = Date.now();
			if (now - fenceWarningAt > 60 * 1000) {
				fenceWarningAt = now;
				log("WARNING: LAN fence patch failed, enforcement degraded");
			}
		}
	} else {
		removeFencePatch(ctx, log);
	}
}

// ── deactivation cleanup ───────────────────────────────────────────────────
// Removing the package (or disabling the row) takes the password gate with it,
// so nothing may keep serving LAN traffic: dispose() closes the proxy at once.
// Two leftovers need a little longer, because a hot reload disposes this row and
// immediately re-applies it (cleaning up on every dispose would fight the on/off
// switch): the firewall rule and any managed block an older version wrote into
// the PROFILE PATCH, which is not part of the package and would outlive it.
// A real removal never re-applies: wait out a generous window (far longer than
// any reload) and only then tidy up. Every failure mode of this timer is
// "LAN ends up closed", never "LAN ends up open".
const DISPOSE_CLEANUP_DELAY_MS = 8000;
let applyGeneration = 0;
let disposeCleanupTimer = null;

function scheduleDisposalCleanup(ctx, log) {
	const generation = applyGeneration;
	const patchPath = active.patchPath; // captured: a later apply may have moved on
	const port = webServerPort(ctx);
	disposeCleanupTimer = setTimeout(() => {
		disposeCleanupTimer = null;
		if (generation !== applyGeneration) return; // re-applied: a reload, not a removal
		try {
			if (clearLanBlock(patchPath)) {
				log(`deactivated (not reloaded): removed a leftover managed block from ${patchPath}`);
			}
			if (port > 0) removeFirewallRule(port);
		} catch (error) {
			log("WARNING: deactivation cleanup failed:", String(error?.message ?? error));
		}
	}, DISPOSE_CLEANUP_DELAY_MS);
	if (typeof disposeCleanupTimer?.unref === "function") disposeCleanupTimer.unref();
}

/**
 * Self-healing hook for request handlers: the connection service can be
 * recreated by a recomposition (which drops the monkey patch) between the
 * service event and the next request, so every endpoint we serve re-asserts the
 * fence whenever a LAN door is open. Cheap: one Set scan.
 */
function ensureFenceIfExposed(ctx, log) {
	if (lanDoorOpen(ctx)) ensureFencePatched(ctx, log);
}

/**
 * The password gate for PROXIED LAN traffic (v1.5.0).
 *
 * DSH cannot gate it for us: the proxy connects from 127.0.0.1, and DSH's peer
 * test then correctly concludes "the host machine", which is exactly what the
 * old fence keyed on. So the proxy asks this before forwarding anything, and the
 * proxy itself is the only way in from off-box (DSH stays on loopback).
 *
 * A request is admitted when it
 * - addresses `/dsh-lan/*` — the landing page, the password exchange and the
 *   status probe that page needs; every handler rate-limits and verifies what it
 *   is allowed to answer, and the host-only ones check isHostOnlyRequest(), or
 * - carries the LAN credential (the browser half's header / the landing page's
 *   cookie). Nothing else is forwarded, with one exception (v1.8.0): the
 *   credential-less web-app assets in PUBLIC_WEB_ASSET, because a browser
 *   fetches the manifest and its home-screen icons with cookies omitted.
 * @param ctx - plugin context carrying the connection service.
 * @returns the admission predicate.
 */
/**
 * Root-level web-app assets a browser fetches WITHOUT credentials.
 *
 * `<link rel="manifest">` is fetched with credentials omitted (HTML spec, not a
 * Chrome quirk), and the home-screen icons it names are fetched the same way.
 * DSH itself serves all of them as `anonymous` static files, so refusing them is
 * stricter than the upstream policy — the observed effect was a 403 on
 * `/manifest.webmanifest` for every LAN page (which silently breaks "add to home
 * screen"). Nothing here carries session data: it is the app name and its icons,
 * the same bytes any browser already has.
 */
const PUBLIC_WEB_ASSET = /^\/(?:manifest\.webmanifest|favicon\.ico|apple-touch-icon[^/]*\.png|icon-[^/]+\.png)$/;
function makeLanAdmit(ctx) {
	return (req) => {
		let url;
		try {
			url = new URL(req.url ?? "/", "http://x");
		} catch {
			return false;
		}
		if (url.pathname.startsWith("/dsh-lan/")) return true;
		if ((req.method === "GET" || req.method === "HEAD") && PUBLIC_WEB_ASSET.test(url.pathname)) return true;
		return hasLanCredential(req);
	};
}

/**
 * Drop a `?token=` from a forwarded request (v1.8.0).
 *
 * DSH's launch token used to be the LAN entrance: the old mint step handed the
 * browser a token URL and DSH traded it for a session cookie. Since 0.2.3-alpha.1
 * the entrance is this plugin's own password (see the fence comment), and DSH's
 * token plugin intercepts `GET /?token=` BEFORE any route is matched — so a
 * stale bookmark dead-ends on one line of plain text, the exact failure 1.7.1
 * fixed from the other side. Removing the parameter turns that request into an
 * ordinary `/`, where the password decides. A live token is never needed on this
 * path, and the desktop shell's own handshake never traverses this proxy.
 * @param req - request about to be forwarded.
 * @returns the rewritten path, or undefined to forward it untouched.
 */
function stripTokenFromRequest(req) {
	const raw = String(req?.url ?? "");
	if (!raw.includes("?")) return undefined;
	let url;
	try {
		url = new URL(raw, "http://x");
	} catch {
		return undefined;
	}
	if (!url.searchParams.has("token")) return undefined;
	url.searchParams.delete("token");
	return `${url.pathname}${url.search}`;
}

async function buildStatus(ctx, config, req) {
	const state = readState();
	/**
	 * Real state since v1.5.0: OUR proxy is listening. DSH's own listener can no
	 * longer be the LAN door — 0.2.1 rejects wildcard binds, and the desktop shell
	 * authenticates against a hardcoded 127.0.0.1, so any other bind breaks its
	 * startup handshake. The proxy reuses the DSH port on each LAN address.
	 *
	 * "LAN on" therefore has TWO forms and either one counts:
	 * - our proxy is listening (the supported path since v1.5.0);
	 * - DSH's own listener is bound to a non-loopback address (a deliberate
	 *   `dsh web --host <ip>` deployment, or a hand-written override), where the
	 *   request fence is the gate.
	 */
	const proxied = lanProxy !== null && lanProxy.listening();
	const exposed = boundToNonLoopback(ctx);
	const enabled = proxied || exposed;
	const desired = desiredLanOn();
	const port = webServerPort(ctx);
	/** The port LAN devices connect to (pinned, or DSH's own). */
	const lanPort = lanListenPort(ctx);
	const passwordSet = typeof state.passwordHash === "string";
	/**
	 * Host detail is host-only. A LAN device needs to know whether a password
	 * exists at all (the landing page says so instead of offering a form that
	 * cannot succeed) and what the switch state is — not this machine's
	 * filesystem paths and interface addresses.
	 */
	const local = isLocalRequest(req);
	/**
	 * Whether this request may CHANGE anything (v1.5.5). `local` says "the socket
	 * comes from this machine", which is also true for a LAN client the proxy
	 * forwards; `hostOnly` additionally requires that the proxy did not stamp it.
	 * The card uses it to decide whether to render the mutating controls, so a LAN
	 * device sees the state but cannot flip the switch or change the password.
	 */
	const hostOnly = isHostOnlyRequest(req);
	const firewall = local ? await firewallSummary(lanPort, enabled) : { ok: false, managed: false, note: "" };
	/**
	 * "We do not know yet" is a state of its own (v1.5.7). Right after the switch
	 * flips, the rule may still be appearing and the Windows dialog unanswered —
	 * the honest answer is "checking", not "blocked". The card paints this green
	 * so a normal toggle never reads as a failure.
	 */
	const firewallChecking = enabled && firewall.ok !== true && (
		firewall.checking === true
		|| (lanEnabledAt > 0 && Date.now() - lanEnabledAt < FIREWALL_SETTLE_MS)
	);
	return {
		ok: true,
		/**
		 * Peer-verified: this request came from the host machine itself. This is
		 * the flag clients must use to decide "am I the host?" (the password
		 * gate, the posture classes and the settings card all key on it).
		 */
		local,
		/**
		 * Whether this page may change the plugin's own settings (v1.5.5). A LAN
		 * client the proxy forwarded is `local` (loopback peer) but NOT `hostOnly`,
		 * so the card renders its state read-only for it.
		 */
		hostOnly,
		/** Display only: the page was opened through a loopback NAME. */
		loopback: isLoopback(req),
		/** Real state: something on this machine is reachable from the LAN. */
		enabled,
		/** Desired state: the toggle recorded in the state file. */
		desiredEnabled: desired,
		/**
		 * The toggle moved but the proxy has not caught up. Deliberately compares
		 * the toggle against the PROXY only: an operator-exposed direct bind is
		 * not something the switch is waiting on.
		 */
		applying: desired !== proxied,
		/** DSH's own bind address — informational; the LAN door is the proxy. */
		bindHost: webServerHost(ctx),
		port,
		passwordSet,
		passwordVersion: typeof state.passwordVersion === "number" ? state.passwordVersion : 0,
		/** K5: exposed but nobody can get in — the card must not stay silent. */
		warning: enabled && !passwordSet ? "no-password" : null,
		/**
		 * v1.9.0: the switch was forced off by a plugin/DSH update. Shown once,
		 * as neutral information, and cleared when the user toggles the switch.
		 */
		autoDisabled: state.autoDisabled ?? null,
		/**
		 * v1.9.0: why the last enable-time self-check refused to open the door.
		 * Null while everything is fine — the card shows nothing on success.
		 */
		incompatible: probeFailure === null ? null : probeFailure.reason,
		/** v1.9.2: why the socket could not be opened (port taken, no interface). */
		applyError,
		/** Node-half version: the browser half compares it with its own copy. */
		version: PLUGIN_VERSION,
		...(local
			? {
					profile: active.profile,
					patchFile: active.patchPath,
					/** v1.5.0: LAN is served by this plugin's proxy, not by a bind override. */
					proxied: true,
					/** The port LAN devices use; null means "follow DSH". */
					lanPort: lanPortSetting() ?? null,
					/** The port those URLs actually contain. */
					lanPortEffective: lanPort,
					lanUrls: proxied ? lanProxy.addresses().map((ip) => `http://${ip}:${lanPort}`) : [],
					firewallOk: firewall.ok,
					/**
					 * v1.5.7: the verdict is not known yet (the rule is being
					 * created, or the OS dialog is still unanswered). The card
					 * shows a green "checking" line instead of "not allowed".
					 */
					firewallChecking,
					firewallManaged: firewall.managed,
					firewallNote: firewall.note,
					/** plugin | system | observed | none — drives the card's wording. */
					firewallSource: firewall.source,
					enforcement: enforcementState(ctx),
					platform: process.platform,
					/** Diagnosis: which names/peers the fence has judged so far. */
					seenHosts: [...seenRequestHosts.entries()].map(([request, entry]) => ({ request, local: entry.local, count: entry.count }))
				}
			: { lanUrls: [] })
	};
}

function sendJson(res, status, value) {
	const body = Buffer.from(JSON.stringify(value));
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": String(body.length),
		"cache-control": "no-store"
	});
	res.end(body);
}

function sendText(res, status, text) {
	res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
	res.end(text);
}

/**
 * A route handler that cannot throw (v1.5.9).
 *
 * `dsh-host-webserver` answers an empty `400 Bad Request` when a route handler
 * throws. During a teardown/recomposition any of our handlers can reach a dead
 * context, and the old behaviour turned that into 400s for the GUI's own calls
 * (`/dsh-lan/status` and, through the fence patches, every `/api/*`). Reporting
 * a JSON 500 instead keeps the failure legible and never leaves the socket
 * without a response.
 */
function routeHandler(handler) {
	return async function guardedHandler(req, res, peer) {
		try {
			await handler(req, res, peer);
		} catch (error) {
			const message = String(error?.message ?? error);
			try {
				if (!res.headersSent) {
					sendJson(res, 500, { ok: false, error: { code: "internal", message } });
					return;
				}
			} catch {}
			try { res.destroy?.(); } catch {}
		}
	};
}

async function readJsonBody(req, maxBytes) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > maxBytes) return { tooLarge: true };
		chunks.push(chunk);
	}
	const text = Buffer.concat(chunks).toString("utf8");
	if (text.trim() === "") return { value: {} };
	try {
		return { value: JSON.parse(text) };
	} catch {
		return { invalid: true };
	}
}

/** Standalone password landing page (no app shell, no dependencies). */
let landingHtmlCache = null;
function landingHtml() {
	if (landingHtmlCache !== null) return landingHtmlCache;
	try {
		const here = dirname(fileURLToPath(import.meta.url));
		landingHtmlCache = readFileSync(join(here, "landing.html"), "utf8");
	} catch {
		landingHtmlCache = "<!doctype html><html><body>dsh-lan-tool landing page missing</body></html>";
	}
	return landingHtmlCache;
}

/**
 * /lanapi proxy: password-gated re-entry into the in-process API gateway.
 *
 * NOTE (refactor plan §4.5): 0.2.0 has no method-specific loopback tier, so
 * this channel is an optional simplification — privileged methods work over
 * plain `/api` once the fence admits the caller. Removing it needs an
 * end-to-end LAN verification of every official surface that routes through
 * it, so it is kept until that run happens. It is password-gated and
 * loopback-open, exactly like before.
 */
async function handleProxy(ctx, req, res) {
	if (!isLocalRequest(req) && !hasLanCredential(req)) {
		sendText(res, 403, "forbidden: dsh-lan key required");
		return;
	}
	const connection = ctx.get("connection");
	if (connection === void 0 || typeof connection.createSharedFetchHandler !== "function") {
		sendText(res, 503, "api proxy unavailable");
		return;
	}
	const raw = req.url ?? "/";
	const qIndex = raw.indexOf("?");
	const suffix = qIndex === -1 ? raw : raw.slice(0, qIndex);
	const query = qIndex === -1 ? "" : raw.slice(qIndex);
	if (!suffix.startsWith("/lanapi/")) {
		sendText(res, 404, "not found");
		return;
	}
	const rewritten = `/api${suffix.slice("/lanapi".length)}${query}`;
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > MAX_PROXY_BODY_BYTES) {
			sendText(res, 413, "payload too large");
			return;
		}
		chunks.push(chunk);
	}
	const body = Buffer.concat(chunks);
	const headers = {};
	for (const [key, value] of Object.entries(req.headers)) {
		if (value === void 0) continue;
		if (key === "content-length" || key === "x-dsh-lan-key") continue;
		headers[key] = Array.isArray(value) ? value.join(", ") : value;
	}
	let fetchResponse;
	try {
		const apiPort = webServerPort(ctx);
		if (apiPort === 0) {
			sendText(res, 503, "api proxy unavailable");
			return;
		}
		const request = new Request(`http://127.0.0.1:${apiPort}${rewritten}`, {
			method: req.method,
			headers,
			...(body.length === 0 ? {} : { body, duplex: "half" })
		});
		/**
		 * The shared `/api` channel needs a PEER (v1.5.7): its dispatch reads
		 * `peer.signal` / `peer.principal`, so calling `.fetch(request)` alone
		 * made EVERY privileged call routed through here fail with
		 * `gateway/internal: Cannot read properties of undefined (reading
		 * 'signal')` — which is exactly what a LAN page (and a desktop page in
		 * the first moments before it learns it is the host) showed as a
		 * read-only, erroring settings page. A request that reaches this
		 * function has already passed `isLocalRequest || hasLanCredential`, and
		 * that is DSH's own "authenticated browser" principal, the same peer
		 * `admit()` hands out for a browser session.
		 */
		const peer = connection.browserPeer;
		fetchResponse = peer === undefined
			? await connection.createSharedFetchHandler("/api").fetch(request)
			: await connection.createSharedFetchHandler("/api").fetch(request, peer);
	} catch (error) {
		sendText(res, 500, `proxy failure: ${String(error?.message ?? error)}`);
		return;
	}
	try {
		for (const [key, value] of fetchResponse.headers) res.setHeader(key, value);
		res.writeHead(fetchResponse.status);
		res.end(Buffer.from(await fetchResponse.arrayBuffer()));
	} catch (error) {
		sendText(res, 500, `proxy response failure: ${String(error?.message ?? error)}`);
	}
}

// ── the shadow folder picker's filesystem primitives (v1.5.8) ──────────────
/**
 * Why the host serves these itself.
 *
 * Since DSH 0.2.1 the Host MUST bind loopback (a wildcard host is rejected by
 * the `webserver` schema, and that row is required), and
 * `@deepseek-ai/dsh-host-directory-picker-auto` composes the NATIVE picker
 * whenever the bind is loopback. In that composition `directoryPicker/list`
 * does not exist: `uiWorkspace.listDirectory()` answers
 * `directory-picker/unavailable`, which is what made "新建工作区" fail with
 * "无法打开文件夹：… directory browse failed …". This plugin shadows the
 * official `directoryFlow` holes with its own in-app browser, so IT owns the
 * two primitives the dialog needs — listing one level and creating a folder.
 *
 * The routes sit behind the same door as every other LAN endpoint: the host
 * machine itself, a holder of the LAN password, or a browser session minted by
 * the landing flow. Nothing else reaches them (the proxy admits `/dsh-lan/*`
 * for the landing page, so the check cannot be skipped there).
 */
const FS_LIST_LIMIT = 1000;

/** Whether this request may use the host filesystem primitives. */
function lanFileAccess(ctx, req, peer) {
	if (isHostOnlyRequest(req)) return true;
	if (hasLanCredential(req)) return true;
	// A `required` route hands over whatever Peer DSH admitted (its own browser
	// session, or the owner Peer this plugin's password produced). Either way the
	// request already passed the proxy gate and the fence.
	return peer !== undefined;
}

/** Absolute path, or null. Mirrors the official picker's fullyQualified(). */
function fullyQualifiedPath(value) {
	return typeof value === "string" && (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\") || value.startsWith("/"));
}

/** Root-to-target breadcrumb rows, in the official listing's order and shape. */
function ancestryCrumbs(target) {
	const root = parsePath(target).root;
	const crumbs = root === "" ? [] : [{ name: root, path: root }];
	let current = root;
	for (const part of target.slice(root.length).split(sep).filter((segment) => segment !== "")) {
		current = current === "" ? part : join(current, part);
		crumbs.push({ name: part, path: current });
	}
	return crumbs;
}

/** One directory level, shaped like `directoryPicker/list`'s DirectoryListing. */
async function listDirectoryLevel(path) {
	const home = homedir();
	if (path !== void 0 && !fullyQualifiedPath(path)) {
		throw new Error(`cannot list "${path}": not a fully qualified path`);
	}
	const target = resolve(path ?? home);
	const entries = [];
	let truncated = false;
	const level = await opendir(target);
	try {
		for (;;) {
			const dirent = await level.read();
			if (dirent === null) break;
			if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;
			if (entries.length >= FS_LIST_LIMIT) {
				truncated = true;
				break;
			}
			// A symlink only counts when it resolves to a directory; a broken or
			// cyclic link cannot be entered, so it is skipped like the official one.
			if (!dirent.isDirectory()) {
				let enterable = false;
				try {
					enterable = (await stat(join(target, dirent.name))).isDirectory();
				} catch {
					enterable = false;
				}
				if (!enterable) continue;
			}
			entries.push({
				name: dirent.name,
				path: join(target, dirent.name),
				hidden: dirent.name.startsWith(".")
			});
		}
	} finally {
		try { await level.close(); } catch {}
	}
	return { path: target, home, crumbs: ancestryCrumbs(target), entries, truncated };
}

/**
 * Route disposers from the CURRENT apply (v1.9.1).
 *
 * Module-level on purpose: a second apply of the same row in this process — a
 * cordis reload, the Plugins-page enable toggle, an HMR re-apply — must be able
 * to give back the seats its predecessor still holds before registering again.
 */
let staleRouteDisposers = [];

/** Give back every route the previous apply in THIS module instance registered. */
function releaseStaleRoutes() {
	if (staleRouteDisposers.length === 0) return;
	const leftover = staleRouteDisposers;
	staleRouteDisposers = [];
	for (const dispose of leftover) {
		try { dispose(); } catch {}
	}
}

/**
 * Remove a route that a DIFFERENT instance left behind, so this one can take
 * the seat (v1.9.1).
 *
 * Needed for the cross-version case: 1.8.0's module registered these paths and
 * its disposer lives in that module, so `releaseStaleRoutes()` cannot reach it.
 * The `WebServer` service keeps one plain `Map` per routing table, so the seat
 * is reclaimable — used only for the exact duplicate error, and only when the
 * table is accessible.
 * @param server - the webserver service.
 * @param kind - the route kind that failed to register.
 * @param path - its absolute pathname.
 * @returns true when a stale entry was removed.
 */
function forgetRoute(server, kind, path) {
	const table = kind === "exact" ? server?.exact : server?.prefixes;
	if (!(table instanceof Map)) return false;
	return table.delete(path) === true;
}

/**
 * Force-close listeners a previous plugin instance left behind (v1.9.3).
 *
 * A reload can leave the old instance's `http.Server`s bound with nobody able to
 * close them: its disposer was never called and its module instance is no longer
 * reachable from this one. The sockets, however, belong to this PROCESS, so
 * `process._getActiveHandles()` still sees those servers — closing them frees the
 * address without moving to another port or asking the user to restart.
 *
 * Only handles that are listening on one of OUR LAN addresses at OUR port and are
 * not ours are touched. A listener in ANOTHER process is invisible from here,
 * which is exactly the case that ends in the "quit and restart" red line.
 * @param options.owns - predicate: is this handle one of the current proxy's?
 * @param options.port - the port the door wants.
 * @param options.addresses - the LAN addresses it will bind.
 * @returns how many abandoned listeners were closed.
 */
export function reclaimAbandonedListeners({ owns, port, addresses }) {
	if (!Number.isInteger(port) || port <= 0) return 0;
	const wanted = new Set((addresses ?? []).map(normalizeAddress).filter((address) => address !== ""));
	if (wanted.size === 0) return 0;
	let handles;
	try {
		handles = typeof process._getActiveHandles === "function" ? process._getActiveHandles() : [];
	} catch {
		return 0;
	}
	let closed = 0;
	for (const handle of handles) {
		try {
			if (handle === null || handle === void 0 || handle.listening !== true) continue;
			if (typeof handle.address !== "function") continue;
			const address = handle.address();
			if (address === null || typeof address !== "object") continue;
			if (Number(address.port) !== port) continue;
			if (!wanted.has(normalizeAddress(address.address))) continue;
			if (typeof owns === "function" && owns(handle)) continue;
			handle.close();
			closed += 1;
		} catch {}
	}
	return closed;
}

function apply(ctx, config = {}) {
	applyGeneration += 1;
	if (disposeCleanupTimer !== null) {
		clearTimeout(disposeCleanupTimer);
		disposeCleanupTimer = null;
	}
	active = profileOf(ctx, config);
	const log = (...args) => console.log("[dsh-lan-tool]", ...args);
	// v1.9.2: take over from a previous instance BEFORE touching routes, ports or
	// the firewall. The previous row may never have been disposed (that is what
	// produced both the "duplicate route" error and the zombie listener that made
	// the switch spin for ever), so its `retire` hook closes its proxy now.
	try {
		const previous = globalThis[INSTANCE_SLOT];
		if (previous !== void 0 && typeof previous.retire === "function") previous.retire();
	} catch {}
	// Defensive: when the webserver row itself failed to activate (a leftover
	// wildcard override does exactly that on 0.2.1), reading its config here
	// would throw and hide the real reason behind a second, misleading error.
	const bindLabel = (() => {
		try {
			return `${ctx.webServer.host}:${String(ctx.webServer.port)}`;
		} catch {
			return "unknown (webServer unavailable)";
		}
	})();
	log(`activated (profile=${active.profile}, bind=${bindLabel})`);

	// Upgrade path first: a leftover managed block must be gone before anything
	// reads state — on 0.2.1 a leftover LAN block's wildcard host makes the
	// required `webserver` row fail, and then this plugin never loads at all.
	try {
		migrateLegacy(ctx, log);
	} catch (error) {
		log("WARNING: profile migration failed:", String(error?.message ?? error));
	}

	// v1.9.0: a new plugin build or a new DSH build starts with the LAN door
	// CLOSED, so enabling it always passes through the self-check below.
	try {
		reconcileBuildIdentity(log);
	} catch (error) {
		log("WARNING: could not reconcile the build identity:", String(error?.message ?? error));
	}

	// ── v1.5.0: the LAN door is THIS plugin's reverse proxy ────────────────
	// DSH keeps listening on 127.0.0.1. It has to: 0.2.1's schema rejects
	// wildcard binds (and `webserver` is required, so the app would not start),
	// while the desktop shell authenticates against a URL it builds with a
	// hardcoded 127.0.0.1 (measured: binding anything else makes that fetch fail
	// with ECONNREFUSED). So the proxy accepts on this machine's LAN addresses
	// and forwards to the loopback listener, reusing its port number.
	const proxy = createLanProxy({
		target: () => {
			let port;
			try {
				port = ctx.webServer.port;
			} catch {
				return undefined;
			}
			return Number.isInteger(port) && port > 0 ? { host: LOOPBACK, port } : undefined;
		},
		admit: makeLanAdmit(ctx),
		rewrite: stripTokenFromRequest,
		listenPort: lanPortSetting,
		log
	});
	lanProxy = proxy;
	// `refresh()` binds asynchronously, so the fence is (re)asserted AFTER it
	// resolves: `lanDoorOpen()` is false until the proxy is actually listening,
	// and without the fence DSH's own fence 403s every proxied API call.
	if (desiredLanOn()) void proxy.refresh().then(() => ensureFenceIfExposed(ctx, log)).catch(() => {});
	// Interfaces come and go (Wi-Fi toggles, VPN, DHCP lease changes), so the
	// bound set is re-checked periodically — but only while the toggle is on,
	// because `refresh()` re-arms a proxy that `stop()` closed. The same tick
	// re-asserts the fence, which a recomposition can silently drop.
	const proxyTimer = setInterval(() => {
		if (!desiredLanOn()) return;
		void proxy.refresh().then(() => ensureFenceIfExposed(ctx, log)).catch(() => {});
	}, PROXY_REFRESH_MS);
	if (typeof proxyTimer?.unref === "function") proxyTimer.unref();

	/**
	 * Composition watchdog (v1.5.9).
	 *
	 * Everything this plugin installs lives on services it does not own. When a
	 * teardown/recomposition removes `webServer` from this context, the plugin's
	 * closures start reading a dead context — and, before v1.5.9, that silently
	 * turned the whole API into empty 400s ("the backend is gone"). The guards
	 * now degrade instead of breaking, and this line records the EXACT moment the
	 * service went away, so a recurrence is diagnosable from the log instead of
	 * being guessed from 400s. It is a single integer read every 30 s.
	 */
	let compositionAlive = webServerPort(ctx) > 0;
	const watchdog = setInterval(() => {
		const alive = webServerPort(ctx) > 0;
		if (alive === compositionAlive) return;
		compositionAlive = alive;
		if (alive) log("the webServer service is visible to this plugin again — LAN enforcement is back");
		else log("WARNING: the webServer service disappeared from this plugin's context (the composition was torn down); every route and patched call now degrades to stock DSH — restart the app to clear it");
	}, 30000);
	if (typeof watchdog?.unref === "function") watchdog.unref();

	const statusRoute = {
		kind: "exact",
		path: "/dsh-lan/status",
		auth: "anonymous",
		handler: async (req, res) => {
			ensureFenceIfExposed(ctx, log);
			noteRequestHost(req, isLocalRequest(req));
			noteClientVersion(req, log);
			sendJson(res, 200, await buildStatus(ctx, config, req));
		}
	};

	const configureRoute = {
		kind: "exact",
		path: "/dsh-lan/configure",
		auth: "anonymous",
		handler: async (req, res) => {
			if (req.method !== "POST") {
				sendJson(res, 405, { ok: false, error: "POST required" });
				return;
			}
			if (!isHostOnlyRequest(req)) {
				sendJson(res, 403, { ok: false, error: "configure is host-only" });
				return;
			}
			const parsed = await readJsonBody(req, MAX_CONFIG_BODY_BYTES);
			if (parsed.tooLarge) {
				sendJson(res, 413, { ok: false, error: "payload too large" });
				return;
			}
			if (parsed.invalid) {
				sendJson(res, 400, { ok: false, error: "invalid JSON" });
				return;
			}
			const body = parsed.value ?? {};
			const state = readState();
			if (Object.prototype.hasOwnProperty.call(body, "password")) {
				const password = body.password;
				if (password === null || password === "") {
					delete state.passwordHash;
					delete state.salt;
					bumpPasswordVersion(state);
					writeState(state);
				} else if (typeof password === "string") {
					if (password.length < 4) {
						sendJson(res, 400, { ok: false, error: "password too short (min 4)" });
						return;
					}
					state.salt = randomBytes(16).toString("hex");
					state.passwordHash = hashPassword(password, state.salt);
					bumpPasswordVersion(state);
					writeState(state);
				} else {
					sendJson(res, 400, { ok: false, error: "password must be a string or null" });
					return;
				}
			}
			if (Object.prototype.hasOwnProperty.call(body, "lanPort")) {
				// null (or 0 / "") means "follow DSH's port"; a number pins it.
				const requested = body.lanPort;
				const clears = requested === null || requested === 0 || requested === "";
				if (clears) {
					delete state.lanPort;
					writeState(state);
				} else if (Number.isInteger(requested) && requested >= 1024 && requested <= 65535) {
					state.lanPort = requested;
					writeState(state);
				} else {
					sendJson(res, 400, { ok: false, error: "lanPort must be null or an integer between 1024 and 65535" });
					return;
				}
							applyError = null;
				// Rebind now: the proxy closes listeners bound to the old port and
				// opens the new one on the next refresh.
				if (lanProxy !== null && desiredLanOn()) {
					lanProxy.stop();
					void lanProxy.refresh().then(() => syncEnforcement(ctx, log)).catch(() => {});
				}
			}
			if (typeof body.enabled === "boolean") {
				// v1.5.0: the toggle no longer writes a `webserver` override. It
				// records the desire and opens/closes OUR proxy instead — see the
				// LEGACY_BLOCKS note for why no override may be written on 0.2.1.
				const changed = setDesiredLanOn(body.enabled);
				// v1.9.0: the "switched off by an update" notice is one-shot; any
				// deliberate toggle retires it (the self-check is what the user is
				// trusting instead).
				const noticed = readState();
				if (noticed.autoDisabled !== undefined) {
					delete noticed.autoDisabled;
					writeState(noticed);
				}
				// A missing password makes the LAN unusable (the proxy refuses
				// everything without it); the card warns about that state rather
				// than silently exposing a door nobody can open.
				const passwordSet = typeof readState().passwordHash === "string";
				if (body.enabled) {
					/**
					 * v1.9.0: never open the door on a build this plugin has not
					 * verified. `probeContract()` checks the two seams the fence
					 * patches, installs it, and reports a missing piece by name; when
					 * it fails the switch stays off and the card says why. The
					 * end-to-end half (probeLive) runs once the listeners are up.
					 */
					const contract = probeContract(ctx);
					if (!contract.ok) {
						setDesiredLanOn(false);
						lanEnabledAt = 0;
						probeFailure = { at: Date.now(), reason: contract.reason };
						log(`WARNING: LAN not enabled — this DSH build has no usable ${contract.reason}; the switch stays off`);
					} else {
					probeFailure = null;
					// Same bookkeeping as syncEnforcement: remember when LAN went
					// on (the card's "a LAN device got through" evidence window)
					// and say out loud when the rule needs admin rights, because
					// the OS dialog that follows is expected, not a failure.
					if (lanEnabledAt === 0) lanEnabledAt = Date.now();
					firewallSummaryCache.clear();
					firewallRecheckAttempts = 0;
					/**
					 * Create the rule BEFORE the status this reply carries is
					 * built (v1.5.7). Until 1.5.6 the rule was added by the
					 * deferred `syncEnforcement`, i.e. AFTER the response — so the
					 * fresh probe in that very response could only answer "not
					 * allowed", and the card showed a failure for the first
					 * seconds of a perfectly normal toggle. `ensureFirewallRule`
					 * is a synchronous, sub-second `netsh` call; when it cannot
					 * run (no admin) the verdict honestly stays negative and the
					 * card shows the green "checking" line instead.
					 */
					const firewallPort = lanListenPort(ctx);
					if (firewallPort > 0) {
						const created = ensureFirewallRule(firewallPort);
						if (!created && !firewallFailureLogged) {
							firewallFailureLogged = true;
							log("firewall: could not create the rule (needs admin) — Windows asks once when the port opens, and the settings card picks the resulting system rule up on its own");
						}
					}
					// Open the listeners and settle the fence AFTER replying. The
					// card's green "正在生效…" line (1.4.6) needs the reply to
					// describe the not-yet-settled state, and it polls a moment
					// later for the settled one. The self-check then runs through
					// the live door: if it fails, the door is closed again.
					if (lanProxy !== null) {
						void lanProxy.refresh()
							.then(async (bound) => {
								let liveBound = bound;
								if (liveBound.length === 0 && desiredLanOn() && lanProxy.lastFailure() !== null) {
									/**
									 * v1.9.3: the port is held — almost always by a listener a
									 * previous plugin instance left behind in THIS process. Take it
									 * away from that instance and bind again; never move to another
									 * port, because the pinned URL is the user's contract.
									 */
									const reclaimed = reclaimAbandonedListeners({
										owns: (handle) => lanProxy.owns(handle),
										port: lanListenPort(ctx),
										addresses: lanAddresses(),
									});
									if (reclaimed > 0) {
										log(`reclaimed ${String(reclaimed)} listener(s) left on port ${String(lanListenPort(ctx))} by a previous instance`);
										await new Promise((resolve) => setTimeout(resolve, 250));
										liveBound = await lanProxy.refresh();
									}
								}
								if (liveBound.length === 0) {
									// Nothing could be bound: stop spinning, say why, leave the switch off.
									setDesiredLanOn(false);
									lanEnabledAt = 0;
									probeFailure = null;
									const failure = lanProxy.lastFailure();
									applyError = failure === null
										? { code: "no-interface" }
										: { code: "port-busy", port: Number(failure.port) };
									log(`WARNING: LAN not enabled — ${applyError}; the switch stays off`);
									syncEnforcement(ctx, log);
									return;
								}
								applyError = null;
								log(`LAN proxy listening on ${liveBound.map((ip) => `${ip}:${String(lanProxy.port())}`).join(", ")}`);
								const live = await probeLive(lanProxy);
								if (!live.ok) {
									lanProxy.stop();
									setDesiredLanOn(false);
									lanEnabledAt = 0;
									probeFailure = { at: Date.now(), reason: live.reason };
									log(`WARNING: compatibility self-check failed (${live.reason}); the LAN door was closed again`);
									syncEnforcement(ctx, log);
									return;
								}
								syncEnforcement(ctx, log);
							})
							.catch(() => {});
					} else {
						syncEnforcement(ctx, log);
					}
					}
				} else {
					lanEnabledAt = 0;
					remotePeerSeenAt = 0;
					probeFailure = null;
					applyError = null;
									firewallSummaryCache.clear();
					firewallRecheckAttempts = 0;
					// Closing is immediate — that is the security switch — so this
					// direction settles before the reply and shows no pending line.
					if (lanProxy !== null) lanProxy.stop();
					syncEnforcement(ctx, log);
				}
				log(`LAN ${body.enabled ? "enabled" : "disabled"} (${changed ? "state updated" : "state already set"}; password ${passwordSet ? "set" : "NOT set"})`);
			}
			sendJson(res, 200, await buildStatus(ctx, config, req));
		}
	};

	const unlockRoute = {
		kind: "exact",
		path: "/dsh-lan/unlock",
		auth: "anonymous",
		handler: async (req, res) => {
			if (req.method !== "POST") {
				sendJson(res, 405, { ok: false });
				return;
			}
			ensureFenceIfExposed(ctx, log);
			if (!unlockAllowed(req)) {
				sendJson(res, 429, { ok: false, error: "too many attempts, try later" });
				return;
			}
			const parsed = await readJsonBody(req, MAX_CONFIG_BODY_BYTES);
			if (parsed.invalid || parsed.tooLarge) {
				sendJson(res, 400, { ok: false });
				return;
			}
			const candidate = parsed.value?.password;
			if (typeof candidate !== "string") {
				sendJson(res, 400, { ok: false });
				return;
			}
			const ok = passwordMatches(readState(), candidate);
			if (ok) resetUnlock(req);
			else recordUnlockFail(req);
			sendJson(res, 200, { ok });
		}
	};

	const landingRoute = {
		kind: "exact",
		path: "/dsh-lan/",
		auth: "anonymous",
		handler: (req, res) => {
			if (req.method !== "GET" && req.method !== "HEAD") {
				sendText(res, 405, "method not allowed");
				return;
			}
			ensureFenceIfExposed(ctx, log);
			const body = Buffer.from(landingHtml(), "utf8");
			res.writeHead(200, {
				"content-type": "text/html; charset=utf-8",
				"content-length": String(body.length),
				"cache-control": "no-store"
			});
			res.end(req.method === "HEAD" ? void 0 : body);
		}
	};

	const proxyRoute = {
		kind: "prefix",
		path: "/lanapi",
		handler: (req, res) => {
			void handleProxy(ctx, req, res);
		}
	};

	/**
	 * Host-only diagnosis of the LAN door (v1.5.3).
	 *
	 * "The page opens but the conversation never connects" cannot be answered from
	 * the outside: HTTP succeeding says nothing about the event-stream upgrade, and
	 * the LAN client's own console is not reachable from here. So the proxy keeps a
	 * tiny decision log and this exposes it on loopback only — enough to tell
	 * "the upgrade never arrived", "it arrived without any credential" (a browser
	 * that omits cookies on the WebSocket handshake) and "DSH refused it" apart.
	 */
	const diagRoute = {
		kind: "exact",
		path: "/dsh-lan/diag",
		auth: "anonymous",
		handler: (req, res) => {
			if (!isHostOnlyRequest(req)) {
				sendJson(res, 403, { ok: false, error: "diag is host-only" });
				return;
			}
			sendJson(res, 200, {
				ok: true,
				version: PLUGIN_VERSION,
				listening: lanProxy !== null && lanProxy.listening(),
				lanPort: lanListenPort(ctx),
				dshPort: webServerPort(ctx),
			/** ok | dead — whether this plugin can still see the webserver service. */
			composition: webServerPort(ctx) > 0 ? "ok" : "dead",
				addresses: lanProxy !== null ? lanProxy.addresses() : [],
				seenHosts: [...seenRequestHosts.entries()].map(([request, entry]) => ({ request, local: entry.local, count: entry.count })),
				events: lanProxy !== null ? lanProxy.events() : []
			});
		}
	};

	/**
	 * Host filesystem listing for this plugin's own folder dialog (v1.5.8).
	 * Answers the same shape `directoryPicker/list` would, because that endpoint
	 * is absent whenever the composed picker is native (which, with the loopback
	 * bind DSH requires, is always).
	 */
	const fsListRoute = {
		kind: "exact",
		path: "/dsh-lan/fs/list",
		auth: "anonymous",
		handler: async (req, res, peer) => {
			if (!lanFileAccess(ctx, req, peer)) {
				sendJson(res, 403, { ok: false, error: { code: "forbidden", message: "the folder listing is host-only or password-gated" } });
				return;
			}
			if (req.method !== "GET") {
				sendJson(res, 405, { ok: false, error: { code: "method", message: "GET required" } });
				return;
			}
			let requested;
			try {
				const url = new URL(req.url ?? "/", "http://x");
				const raw = url.searchParams.get("path");
				requested = raw === null || raw === "" ? void 0 : raw;
			} catch {
				requested = void 0;
			}
			try {
				sendJson(res, 200, { ok: true, value: await listDirectoryLevel(requested) });
			} catch (error) {
				sendJson(res, 200, {
					ok: false,
					error: {
						code: "directory-unreadable",
						message: `cannot list ${requested ?? homedir()}: ${String(error?.message ?? error)}`
					}
				});
			}
		}
	};

	/** Create ONE child folder, the second primitive the dialog needs. */
	const fsMkdirRoute = {
		kind: "exact",
		path: "/dsh-lan/fs/mkdir",
		auth: "anonymous",
		handler: async (req, res, peer) => {
			if (!lanFileAccess(ctx, req, peer)) {
				sendJson(res, 403, { ok: false, error: { code: "forbidden", message: "the folder listing is host-only or password-gated" } });
				return;
			}
			if (req.method !== "POST") {
				sendJson(res, 405, { ok: false, error: { code: "method", message: "POST required" } });
				return;
			}
			const parsed = await readJsonBody(req, MAX_CONFIG_BODY_BYTES);
			if (parsed.tooLarge || parsed.invalid) {
				sendJson(res, parsed.tooLarge ? 413 : 400, { ok: false, error: { code: "bad-request", message: "invalid JSON body" } });
				return;
			}
			const parent = parsed.value?.path;
			const childName = parsed.value?.name;
			const refuse = (code, message) => sendJson(res, 200, { ok: false, error: { code, message } });
			if (!fullyQualifiedPath(parent)) return refuse("directory-create-failed", `cannot create under ${JSON.stringify(parent)}: not a fully qualified parent path`);
			if (typeof childName !== "string" || childName.trim() === "" || childName === "." || childName === ".." || /[/\\]/.test(childName)) {
				return refuse("directory-create-failed", `${JSON.stringify(childName)} is not a single path segment`);
			}
			const target = join(resolve(parent), childName);
			try {
				mkdirSync(target);
				sendJson(res, 200, { ok: true, value: target });
			} catch (error) {
				const exists = error?.code === "EEXIST";
				refuse(exists ? "directory-exists" : "directory-create-failed", `${target} ${exists ? "already exists" : "cannot be created: " + String(error?.message ?? error)}`);
			}
		}
	};

	/**
	 * Unknown paths under the filesystem namespace answer JSON 404 (v1.6.0).
	 *
	 * DSH 0.2.1 起（0.2.2-rc.3 同）的 `frontend-static` claims the webserver
	 * FALLBACK seat, so any path no route claims is served as the SPA shell
	 * (`200 text/html`).
	 * That is fine for the app, but this plugin's client half probes
	 * `/dsh-lan/fs/*` and must be able to tell "this node half has the endpoint"
	 * from "somebody else's HTML". `webServer.match()` tries the exact table
	 * first, so this prefix only sees genuinely unknown subpaths — the two
	 * working routes above win.
	 */
	const fsNotFoundRoute = {
		kind: "prefix",
		path: "/dsh-lan/fs",
		auth: "anonymous",
		handler: (req, res) => {
			sendJson(res, 404, { ok: false, error: { code: "not-found", message: "unknown dsh-lan fs endpoint" } });
		}
	};

	// Every route is registered through the no-throw wrapper: a 500 JSON beats the
	// webserver's empty 400, and it keeps one broken handler from looking like
	// "the backend is gone".
	const registerRoute = (route) => {
		const full = { ...route, handler: routeHandler(route.handler) };
		try {
			return ctx.webServer.register(full);
		} catch (error) {
			/**
			 * `register()` is synchronous; fiber disposal is not. So a reload —
			 * "enable this plugin" right after an upgrade, an HMR re-apply — can
			 * reach this code while the previous instance still owns the path, and
			 * the whole apply then fails with `webserver: duplicate exact route …`.
			 * That used to wedge the plugin until the app restarted (v1.9.1).
			 *
			 * Two cases, one seam:
			 * - same module: `releaseStaleRoutes()` already gave the paths back,
			 *   so this is a race we can finish by reclaiming the seat;
			 * - previous PACKAGE VERSION (1.8.0 → 1.9.1): its disposer belongs to
			 *   that module and is not ours to call, so the only way to take the
			 *   seat is to drop the stale entry.
			 * Only the duplicate error is treated this way, and only when the
			 * routing table is reachable; everything else still throws.
			 */
			if (!/duplicate (?:exact|prefix|upgrade) route/.test(String(error?.message ?? error))) throw error;
			if (!forgetRoute(ctx.webServer, route.kind, route.path)) throw error;
			return ctx.webServer.register(full);
		}
	};
	releaseStaleRoutes();
	const disposers = [
		registerRoute(statusRoute),
		registerRoute(diagRoute),
		registerRoute(configureRoute),
		registerRoute(unlockRoute),
		registerRoute(landingRoute),
		registerRoute(proxyRoute),
		registerRoute(fsListRoute),
		registerRoute(fsMkdirRoute),
		registerRoute(fsNotFoundRoute)
	];
	staleRouteDisposers = disposers;

	// Re-align firewall and fence if the connection/webServer services are
	// (re)created later (tree recomposition drops monkey patches; the gateway
	// uses the same hook). Keyed on the REAL bind host, which also covers the
	// hot-reload that follows a switch flip.
	let serviceListenerOff = null;
	try {
		const off = ctx.on("internal/service", () => {
			// Re-alignment is best-effort: an exception here would escape into the
			// loader's service event and could abort an unrelated plugin's start.
			try {
				syncEnforcement(ctx, log);
			} catch {}
		});
		if (typeof off === "function") serviceListenerOff = off;
	} catch {
		// Older hosts without the event: the apply-time alignment below holds.
	}

	// Same reasoning for the first alignment: it must not fail the whole apply.
	try {
		syncEnforcement(ctx, log);
	} catch (error) {
		log(`WARNING: initial enforcement setup failed: ${String(error?.message ?? error)}`);
	}

	const disposer = () => {
		/**
		 * Every step is isolated on purpose (v1.5.9). A cordis dispose runs while
		 * the tree is being torn down, so reading a service here can THROW (a
		 * disposed `ctx.webServer` getter is exactly that). An exception escaping
		 * this disposer aborts the remaining steps — which is how a removed or
		 * reloaded plugin could leave its routes AND its connection monkey patches
		 * alive on a dead context: from then on the whole GUI answered 400
		 * (`dsh-host-webserver` turns any throwing route into an empty 400), so
		 * the app "lost the backend" after running for a while. Nothing here may
		 * ever throw, and the route disposers always run LAST-but-run.
		 */
		const step = (label, run) => {
			try {
				run();
			} catch (error) {
				try { log(`cleanup step "${label}" failed: ${String(error?.message ?? error)}`); } catch {}
			}
		};
		// Close the LAN door FIRST: its gate lives in this instance, so a
		// disposed plugin must never keep accepting connections.
		step("close the LAN door", () => proxy.stop());
		if (lanProxy === proxy) lanProxy = null;
		step("stop the watchers", () => { clearInterval(proxyTimer); clearInterval(watchdog); });
		step("restore the connection methods", () => removeFencePatch(ctx));
		step("schedule the leftover cleanup", () => scheduleDisposalCleanup(ctx, log));
		if (serviceListenerOff !== null) {
			const off = serviceListenerOff;
			serviceListenerOff = null;
			step("drop the service listener", () => off());
		}
		// Unregistering is the one step that MUST happen: a live route pointing at
		// a dead plugin turns every request into a 400.
		for (const dispose of disposers) step("unregister a route", () => dispose());
		if (staleRouteDisposers === disposers) staleRouteDisposers = [];
		// v1.9.2: stop being the instance the next apply would retire.
		try {
			if (globalThis[INSTANCE_SLOT]?.retire === disposer) globalThis[INSTANCE_SLOT] = void 0;
		} catch {}
	};
	// v1.9.2: publish this instance so the NEXT one can close the door and free
	// the port synchronously, instead of inheriting a zombie listener.
	try {
		globalThis[INSTANCE_SLOT] = { retire: disposer };
	} catch {}
	return disposer;
}

export { apply, inject, name, stripTokenFromRequest };
