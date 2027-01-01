<script lang="ts">
  import { onMount, onDestroy, tick } from "svelte";

  // Server options. Production first and the default: it is where everyone who
  // isn't developing SJS signs up. www is the host Caddy serves the tunnel on;
  // the bare domain only redirects.
  const PRODUCTION_URL = "wss://www.smartjobseeker.com/tunnel";
  const SERVERS = [
    { id: "production", label: "Smart Job Seeker", url: PRODUCTION_URL },
    { id: "preview", label: "Preview", url: "wss://preview.smartjobseeker.com/tunnel" },
    { id: "dev", label: "Dev", url: "wss://dev.smartjobseeker.com/tunnel" },
    { id: "custom", label: "Custom", url: "" },
  ] as const;

  // Where a device key is made, on the server the app is pointed at.
  $: devicesPageUrl = (() => {
    try {
      const u = new URL(serverUrl || PRODUCTION_URL);
      return `${u.protocol === "ws:" ? "http:" : "https:"}//${u.host}/jobs/import/devices`;
    } catch {
      return "https://www.smartjobseeker.com/jobs/import/devices";
    }
  })();

  async function openExternal(url: string) {
    try {
      const { open } = await import("@tauri-apps/plugin-shell");
      await open(url);
    } catch {
      window.open(url, "_blank");
    }
  }

  // State
  let server = "";
  let serverUrl = "";
  let apiToken = "";
  let apiTokens: Record<string, string> = {};
  let showToken = false;
  let headed = true;
  let autoConnect = false;
  let autoReconnect = true;
  // Typing and clicking through the system: off until the owner turns it on,
  // and a setting on macOS and Windows only (the sidecar's tunnel/input-gate.ts).
  let systemInput = false;
  let platform = "";
  let status = "disconnected";
  let chromeVersion: string | null = null;
  let chromeDownloadPercent = 0;
  let chromeDownloadStatus = "";
  let chromeError = "";
  /** The command that lets the browser start, on a system that blocks it. */
  let allowCommand = "";
  let checkingChrome = false;
  let copied = false;
  let logs: { time: string; message: string }[] = [];
  let intervention: string | null = null;
  let configLoaded = false;
  /** True once the sidecar has sent the settings. `configLoaded` is also set when it stops before that. */
  let settingsRead = false;
  let activeTab = "connection";
  let urlError = "";
  let tokenError = "";
  let connectionError = "";
  let userInitiatedConnect = false;
  /** Signing in: asked for, or the page is open and the app waits for its answer. */
  let signIn: "off" | "opening" | "waiting" = "off";
  let signInUrl = "";
  /** The device key field, for whoever would rather paste one. */
  let pasteKey = false;
  let stopped = false;
  let debugChromeOpen = false;
  let updateAvailable: string | null = null;
  let updateBody: string | null = null;
  let updating = false;
  let appVersion: string | null = null;
  let checkingForUpdates = false;
  let updateCheckResult: string | null = null;
  let updateChannel: "stable" | "beta" = "stable";

  // Max log entries to keep
  const MAX_LOGS = 100;

  function addLog(message: string) {
    const time = new Date().toLocaleTimeString();
    logs = [...logs.slice(-(MAX_LOGS - 1)), { time, message }];
  }

  // Sidecar communication via Tauri shell plugin
  let sidecarProcess: any = null;
  /** Why the sidecar is not running. Nothing works without it, so this takes the place of the form. */
  let sidecarError = "";

  /**
   * The sidecar has stopped or never started. The app starts hidden in the
   * tray and would stay there, looking as if nothing started at all: open the
   * window and say so.
   */
  async function sidecarStopped(reason: string) {
    sidecarProcess = null;
    status = "disconnected";
    signIn = "off";
    sidecarError = reason;
    activeTab = "connection";
    configLoaded = true;
    addLog(`The app's helper is not running: ${reason}`);
    await openWindow();
  }

  async function openWindow() {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("open_window");
    } catch (err) {
      addLog(`Failed to open the window: ${err}`);
    }
  }

  async function handleRestart() {
    try {
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    } catch (err) {
      addLog(`Failed to restart: ${err}`);
    }
  }

  async function sendCommand(cmd: Record<string, unknown>) {
    if (sidecarProcess) {
      await sidecarProcess.write(JSON.stringify(cmd) + "\n");
    }
  }

  function handleSidecarMessage(line: string) {
    try {
      const msg = JSON.parse(line);
      switch (msg.type) {
        case "status":
          if (stopped && msg.status !== "disconnected") break;
          status = msg.status;
          if (status === "connected" || status === "scraping") connectionError = "";
          break;
        case "log":
          addLog(msg.message);
          break;
        case "error":
          addLog(`ERROR: ${msg.message}`);
          if (userInitiatedConnect) connectionError = msg.message;
          break;
        case "config":
          server = server || msg.server || "";
          serverUrl = serverUrl || msg.serverUrl || "";
          apiTokens = msg.apiTokens ?? {};
          apiToken = apiToken || msg.apiToken || "";
          autoConnect = msg.autoConnect ?? false;
          headed = msg.headed ?? true;
          autoReconnect = msg.autoReconnect ?? true;
          systemInput = msg.systemInput ?? false;
          platform = msg.platform ?? "";
          chromeVersion = msg.chromeVersion;
          // Migrate: detect server preset from known URLs
          if (serverUrl && !server) {
            const match = SERVERS.find((s) => s.url === serverUrl);
            server = match ? match.id : "custom";
          }
          // Migrate: a custom server that is production by another name (the
          // preset was once removed, and installs made then were moved to
          // custom with the bare domain).
          if (
            server === "custom" &&
            /^wss:\/\/(www\.)?smartjobseeker\.com\/tunnel\/?$/.test(serverUrl)
          ) {
            server = "production";
          }
          // A fresh install connects to production.
          if (!server) server = "production";
          // Ensure active token is in the map so server-switch reactive works
          if (apiToken && server && !apiTokens[server]) {
            apiTokens[server] = apiToken;
          }
          prevServer = server;
          configLoaded = true;
          settingsRead = true;
          break;
        case "configured":
          addLog("Configuration saved");
          break;
        case "chromeDownloadProgress":
          chromeDownloadPercent = msg.percent;
          chromeDownloadStatus = msg.status;
          chromeError = "";
          break;
        case "chromeFailed":
          chromeDownloadPercent = 0;
          chromeDownloadStatus = "";
          chromeError = msg.message;
          break;
        case "chromeReady":
          chromeDownloadPercent = 0;
          chromeDownloadStatus = "";
          chromeError = "";
          chromeVersion = msg.version || "installed";
          addLog("Chrome for Testing ready");
          break;
        case "chromeBlocked":
          // Connected or not, no import can run: say so once, also from the tray.
          if (!allowCommand) openWindow();
          allowCommand = msg.command;
          checkingChrome = false;
          break;
        case "chromeAllowed":
          allowCommand = "";
          checkingChrome = false;
          break;
        case "intervention":
          intervention = msg.interventionType;
          addLog(`INTERVENTION NEEDED: ${msg.interventionType}`);
          break;
        case "chromeDebug":
          debugChromeOpen = msg.open;
          break;
        case "signIn":
          handleSignInMessage(msg);
          break;
      }
    } catch {
      // Not JSON, ignore
    }
  }

  onMount(async () => {
    try {
      // Import Tauri shell plugin
      const { Command } = await import("@tauri-apps/plugin-shell");
      const command = Command.sidecar("binaries/sjs-sidecar");

      let stdoutBuffer = "";
      command.stdout.on("data", (chunk: string) => {
        stdoutBuffer += chunk;
        const lines = stdoutBuffer.split("\n");
        stdoutBuffer = lines.pop()!; // keep incomplete last line in buffer
        for (const line of lines) {
          if (line.trim()) handleSidecarMessage(line);
        }
      });

      command.stderr.on("data", (line: string) => {
        addLog(`[stderr] ${line}`);
      });

      command.on("close", ({ code, signal }) => {
        sidecarStopped(code === null ? `stopped by signal ${signal}` : `exit code ${code}`);
      });

      sidecarProcess = await command.spawn();
      addLog("Sidecar started");
    } catch (err) {
      const { isTauri } = await import("@tauri-apps/api/core");
      if (isTauri()) {
        sidecarStopped(String(err));
      } else {
        // The page on its own in a browser (npm run ui:dev): show the form.
        configLoaded = true;
      }
    }
  });

  onDestroy(() => {
    if (sidecarProcess) {
      sendCommand({ type: "stop" });
    }
  });

  // Listen for tray events
  onMount(async () => {
    try {
      const { listen } = await import("@tauri-apps/api/event");
      listen("tray-start", () => handleConnect());
      listen("tray-stop", () => handleDisconnect());
      listen("tray-open-chrome", () => sendCommand({ type: "openChrome" }));
      listen("tray-close-chrome", () => sendCommand({ type: "closeChrome" }));
    } catch {
      // Not running in Tauri
    }
  });

  // Check for app updates via custom Rust command
  async function checkForUpdates() {
    checkingForUpdates = true;
    updateCheckResult = null;
    updateAvailable = null;
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const result: { version: string; body: string | null } | null = await invoke(
        "check_for_update",
        { channel: updateChannel },
      );
      if (result) {
        updateAvailable = result.version;
        updateBody = result.body ?? null;
        addLog(`Update available: v${result.version} (${updateChannel} channel)`);
      } else {
        updateCheckResult = "You're on the latest version";
        addLog(`No updates available (${updateChannel} channel)`);
      }
    } catch (err) {
      updateCheckResult = "Failed to check for updates";
      addLog(`Update check failed: ${err}`);
    } finally {
      checkingForUpdates = false;
    }
  }

  // Get app version, load channel preference, then check for updates
  onMount(async () => {
    try {
      const { getVersion } = await import("@tauri-apps/api/app");
      appVersion = await getVersion();
    } catch {
      // Not running in Tauri
    }
    // Load saved channel preference, defaulting to beta if running a prerelease build
    const saved = localStorage.getItem("sjs-update-channel");
    if (saved) {
      updateChannel = saved === "beta" ? "beta" : "stable";
    } else if (appVersion && /-(beta|alpha|rc)/.test(appVersion)) {
      updateChannel = "beta";
    }
    checkForUpdates();
  });

  async function handleUpdate() {
    if (updating) return;
    updating = true;
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const { relaunch } = await import("@tauri-apps/plugin-process");
      addLog("Downloading update...");
      await invoke("download_and_install_update", { channel: updateChannel });
      addLog("Update installed, restarting...");
      await relaunch();
    } catch (err) {
      addLog(`Update failed: ${err}`);
      updating = false;
    }
  }

  function toggleChannel() {
    updateChannel = updateChannel === "stable" ? "beta" : "stable";
    localStorage.setItem("sjs-update-channel", updateChannel);
    updateAvailable = null;
    updateCheckResult = null;
    checkForUpdates();
  }

  // Derive serverUrl from server selection
  $: {
    const entry = SERVERS.find((s) => s.id === server);
    if (entry && entry.id !== "custom") {
      serverUrl = entry.url;
    }
  }

  // Swap apiToken when server changes (per-server tokens)
  let prevServer = "";
  $: if (server && server !== prevServer) {
    // Save current token for previous server
    if (prevServer && apiToken) {
      apiTokens[prevServer] = apiToken;
    }
    // Load token for new server
    apiToken = apiTokens[server] || "";
    tokenError = "";
    prevServer = server;
  }

  // Actions
  async function handleSaveConfig() {
    // Nothing is saved before the settings have arrived: reading the device
    // keys from the system's key store can take a moment (a keyring that
    // asks to be unlocked takes as long as its owner does), and a save from
    // the empty form shown meanwhile would overwrite them with nothing.
    if (!settingsRead) return;
    // Keep apiTokens map in sync before saving
    if (server) apiTokens[server] = apiToken;
    await sendCommand({
      type: "configure",
      server,
      serverUrl,
      apiToken,
      apiTokens,
      autoConnect,
      headed,
      autoReconnect,
      systemInput,
    });
  }

  /** Get a device key by allowing this computer on the site, then connect with it. */
  async function handleSignIn() {
    if (!settingsRead) {
      connectionError = "Still reading the settings. Try again in a moment.";
      return;
    }
    connectionError = "";
    tokenError = "";
    if (!validateServerUrl()) return;
    signIn = "opening";
    await sendCommand({ type: "signIn", server, serverUrl });
  }

  function handleSignInMessage(msg: any) {
    switch (msg.state) {
      case "waiting":
        signIn = "waiting";
        signInUrl = msg.url;
        openExternal(signInUrl);
        break;
      case "done":
        signIn = "off";
        pasteKey = false;
        // A first sign-in: from now on the app connects when it starts, or it
        // would sit in the tray and run no imports after a restart. Signing in
        // again leaves the choice as it is.
        if (!apiToken) autoConnect = true;
        // The picker is locked meanwhile, so this is the server on screen.
        apiTokens[msg.server] = msg.deviceKey;
        apiToken = msg.deviceKey;
        handleConnect();
        break;
      case "failed":
        signIn = "off";
        connectionError = msg.message;
        addLog(`Sign-in failed: ${msg.message}`);
        break;
      case "cancelled":
        signIn = "off";
        break;
    }
  }

  function validateServerUrl(): boolean {
    urlError = "";
    if (server === "custom") {
      if (!serverUrl.trim()) {
        urlError = "Server URL is required";
      } else {
        try {
          const u = new URL(serverUrl);
          if (u.protocol !== "wss:" && u.protocol !== "ws:") {
            urlError = "Must be a WebSocket URL (wss://...)";
          }
        } catch {
          urlError = "Invalid URL format";
        }
      }
    }
    return !urlError;
  }

  function validateForm(): boolean {
    tokenError = "";
    connectionError = "";
    const serverOk = validateServerUrl();
    const key = apiToken.trim();
    if (!key) {
      tokenError = "Paste the device key from Smart Job Seeker";
    } else if (key.startsWith("sjsmcp_")) {
      // The Connected apps page hands out a key of its own, for AI assistants.
      tokenError = "That is a connected-app key. This needs a device key, from My Devices.";
    } else if (!key.startsWith("sjs_")) {
      tokenError = "A device key starts with sjs_";
    }
    return serverOk && !tokenError;
  }

  function handleKeyInput() {
    tokenError = "";
    // Emptying the field to paste another key must not take the field away.
    pasteKey = true;
  }

  async function handleConnect() {
    if (!settingsRead) {
      connectionError = "Still reading the settings. Try again in a moment.";
      return;
    }
    if (!validateForm()) return;
    userInitiatedConnect = true;
    stopped = false;
    // Stop first in case sidecar is still connected from a previous session
    await sendCommand({ type: "stop" });
    await handleSaveConfig();
    await sendCommand({ type: "start" });
  }

  async function handleDisconnect() {
    status = "disconnected";
    userInitiatedConnect = false;
    stopped = true;
    connectionError = "";
    await sendCommand({ type: "stop" });
  }

  async function handleEnsureChrome() {
    chromeError = "";
    await sendCommand({ type: "ensureChrome" });
  }

  async function handleCheckChrome() {
    checkingChrome = true;
    await sendCommand({ type: "checkChrome" });
  }

  async function copyAllowCommand() {
    try {
      await navigator.clipboard.writeText(allowCommand);
      copied = true;
      setTimeout(() => (copied = false), 2000);
    } catch (err) {
      addLog(`Failed to copy: ${err}`);
    }
  }

  // Status display
  $: statusColor =
    {
      connected: "#22c55e",
      scraping: "#3b82f6",
      connecting: "#f59e0b",
      authenticating: "#f59e0b",
      reconnecting: "#f59e0b",
      disconnected: "#6b7280",
    }[status] || "#6b7280";

  $: statusLabel =
    {
      connected: "Connected",
      scraping: "Importing jobs",
      connecting: "Connecting...",
      authenticating: "Authenticating...",
      reconnecting: "Reconnecting...",
      disconnected: "Disconnected",
    }[status] || status;

  $: isConnected = status === "connected" || status === "scraping";
  $: isConnecting = status === "connecting" || status === "authenticating";
  $: isReconnecting = status === "reconnecting";
  $: isBusy = isConnected || isConnecting || isReconnecting || signIn !== "off";
  // With no key, signing in is what the window offers; the field is a click away.
  $: showKeyField = pasteKey || !!apiToken || !!tokenError;

  // Keep tray menu in sync with connection state
  $: hasConfig = !!(serverUrl.trim() && apiToken.trim());
  $: hasChrome = !!chromeVersion;
  $: if (configLoaded) updateTrayState(status, hasConfig, hasChrome, debugChromeOpen);

  async function updateTrayState(
    currentStatus: string,
    currentHasConfig: boolean,
    currentHasChrome: boolean,
    currentDebugChromeOpen: boolean,
  ) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("update_tray_state", {
        status: currentStatus,
        hasConfig: currentHasConfig,
        hasChrome: currentHasChrome,
        debugChromeOpen: currentDebugChromeOpen,
      });
    } catch {
      // Not running in Tauri
    }
  }
</script>

<main>
  <header>
    <div class="header-left">
      <h1>Smart Job Seeker</h1>
      {#if appVersion}<span class="app-version">
          v{appVersion}{#if updateChannel === "beta"}
            (beta){/if}
        </span>{/if}
    </div>
    <div class="status-badge" style="background: {statusColor}">
      {statusLabel}
    </div>
  </header>

  <!-- Update Banner -->
  {#if updateAvailable}
    <section class="update-banner">
      <span>Version {updateAvailable} is available.</span>
      <button class="btn-primary btn-sm" on:click={handleUpdate} disabled={updating}>
        {updating ? "Updating..." : "Update now"}
      </button>
    </section>
  {/if}

  <!-- Intervention Alert -->
  {#if intervention}
    <section class="intervention">
      <p>Manual action needed: <strong>{intervention}</strong></p>
      <p>Switch to the Chrome window to resolve.</p>
      <button class="btn-secondary" on:click={() => (intervention = null)}>Dismiss</button>
    </section>
  {/if}

  <!-- Tabs -->
  <nav class="tabs">
    <button
      class="tab"
      class:active={activeTab === "connection"}
      on:click={() => (activeTab = "connection")}
    >
      Connection
    </button>
    <button
      class="tab"
      class:active={activeTab === "chrome"}
      on:click={() => (activeTab = "chrome")}
    >
      Chrome
    </button>
    <button class="tab" class:active={activeTab === "log"} on:click={() => (activeTab = "log")}>
      Activity Log
    </button>
  </nav>

  {#if activeTab === "connection" && sidecarError}
    <div class="form-error-banner">
      A part of the app that it needs to connect is not running ({sidecarError}).
      <button type="button" class="btn-link" on:click={handleRestart}>Restart the app</button>
      <br />
      If this keeps happening, download the app again. The Activity Log says more.
    </div>
  {:else if activeTab === "connection"}
    {#if chromeDownloadStatus && !chromeVersion}
      <section class="chrome-section">
        <p class="chrome-status">
          The app is downloading its own Chrome, once. You can sign in meanwhile.
        </p>
        <div class="progress">
          <div class="progress-bar" style="width: {chromeDownloadPercent}%"></div>
          <span class="progress-text">{chromeDownloadStatus}</span>
        </div>
      </section>
    {:else if chromeError}
      <div class="form-error-banner">
        The app could not download its own Chrome, which imports run in: {chromeError}.
        <button type="button" class="btn-link" on:click={handleEnsureChrome}>Try again</button>
      </div>
    {/if}

    {#if allowCommand}
      <div class="form-error-banner">
        This system blocks the app's own Chrome, as Ubuntu does since 23.10, so no import can run.
        Allow it once: run this in a terminal, and then check again.
        <code class="command">{allowCommand}</code>
        <button type="button" class="btn-link" on:click={copyAllowCommand}>
          {copied ? "Copied" : "Copy"}
        </button>
        <button
          type="button"
          class="btn-link"
          on:click={handleCheckChrome}
          disabled={checkingChrome}
        >
          {checkingChrome ? "Checking..." : "Check again"}
        </button>
      </div>
    {/if}

    <section class="settings">
      {#if connectionError}
        <div class="form-error-banner">{connectionError}</div>
      {/if}

      <div class="field">
        <span class="field-label">Server</span>
        <div class="server-picker">
          {#each SERVERS as s}
            <button
              class="server-option"
              class:active={server === s.id}
              disabled={isBusy}
              on:click={() => {
                server = s.id;
                urlError = "";
              }}
            >
              {s.label}
            </button>
          {/each}
        </div>
      </div>

      {#if server === "custom"}
        <label>
          Server URL
          <input
            type="text"
            bind:value={serverUrl}
            placeholder="wss://example.com/tunnel"
            disabled={isBusy}
            class:input-error={urlError}
            on:input={() => (urlError = "")}
          />
          {#if urlError}<span class="field-error">{urlError}</span>{/if}
        </label>
      {/if}

      {#if signIn !== "off"}
        <div class="sign-in">
          <p>
            {signIn === "waiting"
              ? "Click Allow on the page that opened in your browser."
              : "Opening your browser..."}
          </p>
          {#if signIn === "waiting"}
            <p class="field-hint">
              No page?
              <button type="button" class="btn-link" on:click={() => openExternal(signInUrl)}>
                Open it again
              </button>
            </p>
          {/if}
        </div>
      {:else if showKeyField}
        <label>
          Device key
          <div class="token-input-wrap">
            {#if showToken}
              <input
                type="text"
                bind:value={apiToken}
                placeholder="sjs_..."
                disabled={isBusy}
                class:input-error={tokenError}
                on:input={handleKeyInput}
              />
            {:else}
              <input
                type="password"
                bind:value={apiToken}
                placeholder="sjs_..."
                disabled={isBusy}
                class:input-error={tokenError}
                on:input={handleKeyInput}
              />
            {/if}
            <button
              type="button"
              class="token-toggle"
              on:click={() => (showToken = !showToken)}
              tabindex="-1"
            >
              {showToken ? "Hide" : "Show"}
            </button>
          </div>
          {#if tokenError}<span class="field-error">{tokenError}</span>{/if}
          <span class="field-hint">
            {#if isBusy}
              This computer shows under My Devices in Smart Job Seeker.
            {:else if apiToken}
              Not working any more?
              <button type="button" class="btn-link" on:click={handleSignIn}>Sign in again</button>
            {:else}
              Make one in Smart Job Seeker under
              <button type="button" class="btn-link" on:click={() => openExternal(devicesPageUrl)}>
                Job Import → My Devices
              </button>, with <strong>New Key</strong>. Or
              <button type="button" class="btn-link" on:click={() => (pasteKey = false)}>
                sign in instead
              </button>.
            {/if}
          </span>
        </label>
      {:else}
        <p class="sign-in field-hint">
          Signing in opens Smart Job Seeker in your browser, where you allow this computer. Or
          <button type="button" class="btn-link" on:click={() => (pasteKey = true)}>
            paste a device key
          </button>.
        </p>
      {/if}

      <label class="checkbox">
        <input
          type="checkbox"
          bind:checked={autoConnect}
          disabled={!isConnected && !autoConnect}
          on:change={async () => {
            await tick();
            handleSaveConfig();
          }}
        />
        Connect automatically on startup
      </label>

      <label class="checkbox">
        <input
          type="checkbox"
          bind:checked={headed}
          disabled={isBusy}
          on:change={async () => {
            await tick();
            handleSaveConfig();
          }}
        />
        Show browser window (recommended, so you can answer a sign-in or a check)
      </label>

      <label class="checkbox">
        <input
          type="checkbox"
          bind:checked={autoReconnect}
          on:change={async () => {
            await tick();
            handleSaveConfig();
          }}
        />
        Auto-reconnect on unexpected disconnect
      </label>

      {#if platform === "darwin" || platform === "win32"}
        <label class="checkbox">
          <input
            type="checkbox"
            bind:checked={systemInput}
            on:change={async () => {
              await tick();
              handleSaveConfig();
            }}
          />
          Type and click through {platform === "darwin" ? "macOS" : "Windows"} (leave off unless we ask)
        </label>
      {/if}

      <div class="actions">
        {#if signIn !== "off"}
          <button
            class="btn-secondary"
            on:click={() => {
              signIn = "off";
              sendCommand({ type: "cancelSignIn" });
            }}
          >
            Cancel
          </button>
        {:else if isConnected}
          <button class="btn-danger" on:click={handleDisconnect}>Disconnect</button>
        {:else if isConnecting}
          <button class="btn-danger" on:click={handleDisconnect}>Cancel</button>
        {:else if isReconnecting}
          <button class="btn-danger" on:click={handleDisconnect}>Cancel</button>
        {:else if showKeyField}
          <button class="btn-primary" on:click={handleConnect}>Connect</button>
        {:else}
          <button class="btn-primary" on:click={handleSignIn}>Sign in</button>
        {/if}
      </div>
    </section>
  {:else if activeTab === "chrome"}
    <section class="chrome-section">
      {#if chromeVersion}
        <p class="chrome-status">Installed: v{chromeVersion}</p>
      {:else}
        <p class="chrome-status">Not installed</p>
      {/if}
      {#if chromeError}
        <div class="form-error-banner">Download failed: {chromeError}</div>
      {/if}

      {#if chromeDownloadStatus}
        <div class="progress">
          <div class="progress-bar" style="width: {chromeDownloadPercent}%"></div>
          <span class="progress-text">{chromeDownloadStatus}</span>
        </div>
      {:else}
        <div class="chrome-actions">
          <button class="btn-secondary" on:click={handleEnsureChrome}>
            {chromeVersion ? "Check for Updates" : "Download Chrome"}
          </button>
          <button
            class="btn-secondary"
            disabled={!chromeVersion || isConnected || isConnecting || isReconnecting}
            on:click={() => sendCommand({ type: debugChromeOpen ? "closeChrome" : "openChrome" })}
          >
            {debugChromeOpen ? "Close Browser" : "Open Browser"}
          </button>
        </div>
      {/if}
    </section>
  {:else if activeTab === "log"}
    <section class="log-section">
      <div class="log">
        {#each logs as entry}
          <div class="log-entry">
            <span class="log-time">{entry.time}</span>
            <span class="log-msg">{entry.message}</span>
          </div>
        {/each}
        {#if logs.length === 0}
          <div class="log-empty">No activity yet</div>
        {/if}
      </div>
    </section>
  {/if}

  <!-- Footer -->
  <footer>
    <div class="footer-left">
      {#if updateCheckResult}
        <span class="update-check-result">{updateCheckResult}</span>
      {/if}
    </div>
    <div class="footer-right">
      <button class="btn-link" on:click={toggleChannel} disabled={checkingForUpdates || updating}>
        {updateChannel === "stable" ? "Switch to beta" : "Switch to stable"}
      </button>
      <span class="footer-sep">|</span>
      <button class="btn-link" on:click={checkForUpdates} disabled={checkingForUpdates || updating}>
        {checkingForUpdates ? "Checking..." : "Check for updates"}
      </button>
    </div>
  </footer>
</main>
