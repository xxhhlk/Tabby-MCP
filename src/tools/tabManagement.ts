import { ApplicationRef, Injectable, Injector, NgZone } from '@angular/core';
import { AppService, BaseTabComponent, ConfigService, SplitTabComponent, ProfilesService } from 'tabby-core';
import { BaseTerminalTabComponent } from 'tabby-terminal';
import { z } from 'zod';
import { BaseToolCategory } from './base-tool-category';
import { McpLoggerService } from '../services/mcpLogger.service';
import { McpTool } from '../types/types';
import { TerminalToolCategory } from './terminal';

/**
 * Shared zod refine: at least one tab targeting parameter is REQUIRED.
 * Prevents "No matching tab found" when the LLM omits the locator.
 */
const requireTabLocator = (p: any) => !!(p?.tabId || p?.sessionId || p?.tabIndex !== undefined || p?.title);
const TAB_LOCATOR_REQUIRED_MSG = 'At least one target is required: tabId, sessionId, tabIndex or title. Run list_tabs (or get_session_list) first to obtain a tabId/sessionId, then pass it explicitly.';

/**
 * Tab Management Tools Category - Comprehensive tab and profile management
 */
@Injectable({ providedIn: 'root' })
export class TabManagementToolCategory extends BaseToolCategory {
    name = 'tab_management';

    constructor(
        private app: AppService,
        logger: McpLoggerService,
        private config: ConfigService,
        private profilesService: ProfilesService,
        private injector: Injector,
        private ngZone: NgZone,
        private appRef: ApplicationRef
    ) {
        super(logger);
        this.initializeTools();
    }

    /**
     * Force a change detection pass.
     *
     * MCP tool handlers run on the Node/Express event loop inside the renderer,
     * i.e. OUTSIDE the Angular zone. Mutating `app.tabs` there does not schedule
     * change detection, so the new tab's component (and therefore its terminal
     * frontend, which is what creates the SSH session) is only instantiated on
     * the next unrelated zone event - measured at 8-16s on a busy instance.
     */
    private flushUi(): void {
        try {
            this.ngZone.run(() => this.appRef.tick());
        } catch (e) {
            this.logger.debug(`[ui] change detection flush failed: ${(e as any)?.message ?? e}`);
        }
    }

    /**
     * Run a tab mutation inside the Angular zone, then flush change detection.
     * Every tab tool goes through this: without it the app state changes but the
     * UI never repaints, which reads as "Tabby froze" until the next click.
     */
    private async ui<T>(action: () => T | Promise<T>): Promise<T> {
        const result = await this.ngZone.run(() => action());
        this.flushUi();
        return result;
    }

    // Lazy-resolve TerminalToolCategory via Injector to break the circular constructor
    // dependency between the two categories. forwardRef only fixes declaration order,
    // NOT constructor-level cycles: the instance injected during construction ends up
    // missing prototype methods at runtime ("findSessionByLocator is not a function",
    // "getOrCreateSessionId is not a function"). By the time any tool handler runs DI
    // has finished, so injector.get() returns the fully constructed instance.
    private _terminalTools: TerminalToolCategory | null = null;
    private get terminalTools(): TerminalToolCategory {
        if (!this._terminalTools) {
            this._terminalTools = this.injector.get(TerminalToolCategory);
        }
        return this._terminalTools;
    }

    private initializeTools(): void {
        // Tab operations
        this.registerTool(this.createListTabsTool());
        this.registerTool(this.createSelectTabTool());
        this.registerTool(this.createCloseTabTool());
        this.registerTool(this.createCloseAllTabsTool());
        this.registerTool(this.createDuplicateTabTool());
        this.registerTool(this.createNextTabTool());
        this.registerTool(this.createPreviousTabTool());
        this.registerTool(this.createMoveTabLeftTool());
        this.registerTool(this.createMoveTabRightTool());
        this.registerTool(this.createReopenLastTabTool());

        // Profile/Session operations
        this.registerTool(this.createListProfilesTool());
        this.registerTool(this.createOpenProfileTool());
        this.registerTool(this.createShowProfileSelectorTool());
        this.registerTool(this.createQuickConnectTool());

        // Split pane operations
        this.registerTool(this.createSplitTabTool());

        this.logger.info('Tab management tools initialized');
    }

    // Tab ID registry for stable IDs
    // Use both WeakMap (for tab -> id) and Map (for id -> tab) to support bidirectional lookup
    private tabToId = new WeakMap<BaseTabComponent, string>();
    private idToTab = new Map<string, BaseTabComponent>();

    /**
     * Instance ID of this plugin runtime. Changes whenever Tabby reloads the plugin
     * (restart, plugin update). ALL cached tab/session IDs are regenerated after that,
     * so clients should re-query get_session_list/list_tabs when this value changes.
     */
    public readonly instanceId = 'inst-' + Math.random().toString(36).slice(2, 10);

    // ============= Tab Operations =============

    /**
     * Get or create stable tab ID
     * Uses bidirectional mapping for reliable lookup
     * Made public for cross-category access (e.g., from TerminalToolCategory)
     */
    public getOrCreateTabId(tab: BaseTabComponent): string {
        let tabId = this.tabToId.get(tab);
        if (!tabId) {
            tabId = 'tab-' + 'xxxxxxxx'.replace(/[x]/g, () => {
                return (Math.random() * 16 | 0).toString(16);
            });
            this.tabToId.set(tab, tabId);
        }
        // Keep reverse map in sync (re-register on every call to survive tab re-creation)
        this.idToTab.set(tabId, tab);
        return tabId;
    }

    /**
     * Find tab by its stable ID
     * Uses reverse lookup map for efficiency
     * Made public for cross-category access (e.g., tabId -> tab from TerminalToolCategory)
     */
    public findTabByTabId(tabId: string): BaseTabComponent | null {
        // First try the reverse lookup map
        const tab = this.idToTab.get(tabId);
        if (tab) {
            // Verify the tab is still valid (exists in app.tabs)
            if (this.app.tabs.includes(tab)) {
                return tab;
            }
            // If it's a split pane (not a top-level tab), return its parent split tab
            const parent = this.app.getParentTab(tab);
            if (parent) {
                this.idToTab.set(tabId, parent);
                return parent;
            }
            // Clean up stale reference
            this.idToTab.delete(tabId);
        }
        // Fallback: scan all tabs (in case the map is out of sync)
        for (const t of this.app.tabs) {
            if (this.tabToId.get(t) === tabId) {
                // Re-register in reverse map
                this.idToTab.set(tabId, t);
                return t;
            }
            // Also scan split panes: get_session_list generates pane-level IDs, but
            // select_tab/close_tab target top-level tabs. Resolve to the parent split
            // tab so the whole window gets focused/closed.
            if (t instanceof SplitTabComponent) {
                for (const child of t.getAllTabs()) {
                    if (this.tabToId.get(child) === tabId) {
                        this.idToTab.set(tabId, t);
                        return t;
                    }
                }
            }
        }
        return null;
    }

    /**
     * Find tab by flexible locator
     * Priority: tabId (stable) > sessionId (stable) > tabIndex (legacy) > title (partial match)
     * If no locator is provided, returns the currently active/focused tab
     */
    private findTabByLocator(locator: { tabId?: string; sessionId?: string; tabIndex?: number; title?: string }): BaseTabComponent | null {
        this.logger.debug(`findTabByLocator called with: ${JSON.stringify(locator)}`);

        // If no locator parameters provided, return the currently active tab
        if (!locator.tabId && !locator.sessionId && locator.tabIndex === undefined && !locator.title) {
            const activeTab = this.app.tabs.find(tab => tab.hasFocus);
            if (activeTab) {
                this.logger.debug('No locator provided, returning active/focused tab');
                return activeTab;
            }
            // If no focused tab, return the first tab
            if (this.app.tabs.length > 0) {
                this.logger.warn('findTabByLocator: no locator provided and no focused tab, returning first tab');
                return this.app.tabs[0];
            }
            return null;
        }

        // Priority 1: tabId (stable) - use optimized reverse lookup
        if (locator.tabId) {
            const found = this.findTabByTabId(locator.tabId);
            if (found) {
                this.logger.debug(`Found tab by tabId: ${locator.tabId}`);
                return found;
            }
            this.logger.debug(`Tab not found by tabId: ${locator.tabId}`);
        }
        // Priority 1.5: sessionId (stable, interchangeable with tabId via terminal session lookup)
        // NOTE: do NOT call terminalTools.findSessionByLocator here - the two categories have a
        // circular DI dependency (forwardRef) and the injected terminalTools instance may lack
        // prototype methods at runtime ("findSessionByLocator is not a function"). getOrCreateSessionId
        // uses the same id registry, so matching sessionId against every terminal tab/pane is equivalent.
        if (locator.sessionId) {
            for (const t of this.app.tabs) {
                if (t instanceof BaseTerminalTabComponent) {
                    if (this.terminalTools.getOrCreateSessionId(t) === locator.sessionId) {
                        this.logger.debug(`Found tab by sessionId: ${locator.sessionId}`);
                        return t;
                    }
                } else if (t instanceof SplitTabComponent) {
                    for (const child of t.getAllTabs()) {
                        if (child instanceof BaseTerminalTabComponent &&
                            this.terminalTools.getOrCreateSessionId(child) === locator.sessionId) {
                            this.logger.debug(`Found tab by sessionId (split pane): ${locator.sessionId}`);
                            return t; // 返回父 split tab，聚焦整个窗口
                        }
                    }
                }
            }
            this.logger.debug(`Tab not found by sessionId: ${locator.sessionId}`);
        }
        // Priority 2: tabIndex
        if (locator.tabIndex !== undefined && locator.tabIndex >= 0 && locator.tabIndex < this.app.tabs.length) {
            const found = this.app.tabs[locator.tabIndex];
            this.logger.debug(`Found tab by tabIndex: ${locator.tabIndex}`);
            return found;
        }
        // Priority 3: title (partial match, case-insensitive)
        if (locator.title) {
            const titleLower = locator.title.toLowerCase();
            const found = this.app.tabs.find(tab => tab.title?.toLowerCase().includes(titleLower));
            if (found) {
                this.logger.debug(`Found tab by title: ${locator.title}`);
                return found;
            }
            this.logger.debug(`Tab not found by title: ${locator.title}`);
        }
        this.logger.debug(`No tab found for locator: ${JSON.stringify(locator)}`);
        return null;
    }

    private getQuickConnectProviders(): any[] {
        return this.profilesService.getProviders().filter(provider => provider.supportsQuickConnect);
    }

    private getQuickConnectProvider(providerId: string): any | null {
        return this.getQuickConnectProviders().find(provider => provider.id === providerId) ?? null;
    }

    private buildSshQuickConnectProfile(query: string): any | null {
        let user: string | undefined = undefined;
        let host = query;
        let port = 22;

        if (!host.trim()) {
            return null;
        }

        if (host.includes('@')) {
            const parts = host.split(/@/g);
            host = parts[parts.length - 1];
            user = parts.slice(0, parts.length - 1).join('@') || undefined;
        }

        if (host.includes('[')) {
            const closeBracketIndex = host.indexOf(']');
            if (closeBracketIndex === -1) {
                return null;
            }
            const portPart = host.slice(closeBracketIndex + 1);
            if (portPart.startsWith(':') && portPart.length > 1) {
                const parsedPort = Number(portPart.slice(1));
                if (!Number.isFinite(parsedPort) || parsedPort <= 0) {
                    return null;
                }
                port = parsedPort;
            }
            host = host.slice(1, closeBracketIndex);
        } else if (host.includes(':')) {
            const parts = host.split(/:/g);
            if (parts.length !== 2 || !parts[0]) {
                return null;
            }
            const parsedPort = Number(parts[1]);
            if (!Number.isFinite(parsedPort) || parsedPort <= 0) {
                return null;
            }
            host = parts[0];
            port = parsedPort;
        }

        if (!host.trim()) {
            return null;
        }

        return {
            name: query,
            type: 'ssh',
            options: {
                host,
                user,
                port,
            },
        };
    }

    private resolveQuickConnectTarget(
        query: string,
        protocol: 'auto' | 'ssh' | 'telnet' | 'socket' | 'serial' = 'auto'
    ): { provider: any | null; normalizedQuery: string; resolvedProtocol: string; error?: string; hint?: string } {
        const providers = this.getQuickConnectProviders();
        const providerIds = providers.map(provider => provider.id).sort();

        const explicitProtocolMatch = query.match(/^([a-z][a-z0-9+.-]*):\/\/(.+)$/i);
        let normalizedQuery = query.trim();
        let requestedProtocol = protocol;

        if (explicitProtocolMatch) {
            const scheme = explicitProtocolMatch[1].toLowerCase();
            const body = explicitProtocolMatch[2];
            if (scheme === 'ssh' || scheme === 'telnet' || scheme === 'socket' || scheme === 'serial') {
                requestedProtocol = scheme as 'ssh' | 'telnet' | 'socket' | 'serial';
                normalizedQuery = body;
            }
        }

        if (requestedProtocol !== 'auto') {
            if (requestedProtocol === 'ssh') {
                return { provider: this.getQuickConnectProvider('ssh'), normalizedQuery, resolvedProtocol: 'ssh' };
            }

            const provider = this.getQuickConnectProvider(requestedProtocol);
            return provider
                ? { provider, normalizedQuery, resolvedProtocol: requestedProtocol }
                : {
                    provider: null,
                    normalizedQuery,
                    resolvedProtocol: requestedProtocol,
                    error: `Quick connect protocol \"${requestedProtocol}\" is unavailable`,
                    hint: providerIds.length
                        ? `Available quick-connect providers: ${providerIds.join(', ')}`
                        : 'No quick-connect providers are currently available.'
                };
        }

        const sshProvider = this.getQuickConnectProvider('ssh');
        const telnetProvider = this.getQuickConnectProvider('telnet');
        const socketProvider = this.getQuickConnectProvider('socket');
        const serialProvider = this.getQuickConnectProvider('serial');

        const looksLikeSerial = /^(COM\d+|\/dev\/(tty|cu)\S+)$/i.test(normalizedQuery);
        if (looksLikeSerial && serialProvider) {
            return { provider: serialProvider, normalizedQuery, resolvedProtocol: 'serial' };
        }

        const looksLikeSsh = normalizedQuery.includes('@');
        if (looksLikeSsh) {
            return { provider: sshProvider, normalizedQuery, resolvedProtocol: 'ssh' };
        }

        const ipv6WithPort = normalizedQuery.match(/^\[.+\]:(\d+)$/);
        const hostWithPort = normalizedQuery.match(/^[^:@]+:(\d+)$/);
        const portMatch = ipv6WithPort ?? hostWithPort;
        if (portMatch) {
            const port = Number(portMatch[1]);
            if (port === 22) {
                return { provider: sshProvider, normalizedQuery, resolvedProtocol: 'ssh' };
            }
            if (port === 23 && telnetProvider) {
                return { provider: telnetProvider, normalizedQuery, resolvedProtocol: 'telnet' };
            }
            if (socketProvider) {
                return { provider: socketProvider, normalizedQuery, resolvedProtocol: 'socket' };
            }
            if (telnetProvider) {
                return { provider: telnetProvider, normalizedQuery, resolvedProtocol: 'telnet' };
            }
            if (sshProvider) {
                return { provider: sshProvider, normalizedQuery, resolvedProtocol: 'ssh' };
            }
        }

        if (providers.length === 1) {
            return { provider: providers[0], normalizedQuery, resolvedProtocol: providers[0].id };
        }

        if (sshProvider) {
            return { provider: sshProvider, normalizedQuery, resolvedProtocol: 'ssh' };
        }

        return {
            provider: null,
            normalizedQuery,
            resolvedProtocol: 'auto',
            error: 'Ambiguous quick connect target',
            hint: providerIds.length
                ? `Specify protocol explicitly (ssh://, telnet://, socket://, serial://) or use protocol=. Available providers: ${providerIds.join(', ')}`
                : 'No quick-connect providers are currently available.'
        };
    }

    private async openProfileTabAndBuildResponse(
        profile: any,
        params: { waitForReady?: boolean; timeout?: number },
        sourceLabel: 'open_profile' | 'quick_connect'
    ): Promise<any> {
        const timeout = params?.timeout ?? 30000;

        // Phase marks for connect timing. `start` is taken before the tab is
        // created so every mark doubles as a delta from the request, which is
        // what tells a slow KEX apart from a slow auth (or from a tab whose
        // frontend never got attached).
        const marks: Record<string, number> = { start: Date.now() };

        this.logger.info(`[${sourceLabel}] Opening profile: ${profile.name} (type: ${profile.type})`);
        const tab = await this.profilesService.openNewTabForProfile(profile);
        marks.tabCreated = Date.now();
        this.flushUi();

        if (!tab) {
            this.logger.error(`[${sourceLabel}] Failed to open profile: ${profile.name}`);
            return {
                content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'Failed to open profile' }) }]
            };
        }

        const topLevelTab = this.app.getParentTab(tab) ?? tab;
        const tabId = this.getOrCreateTabId(topLevelTab);
        const tabIndex = this.app.tabs.indexOf(topLevelTab);
        const isSSH = profile.type === 'ssh' || profile.type?.includes('ssh');
        const waitForReady = params?.waitForReady ?? isSSH;

        let sessionId: string | undefined;
        if (tab instanceof BaseTerminalTabComponent) {
            sessionId = this.terminalTools.getOrCreateSessionId(tab);
            this.logger.debug(`[${sourceLabel}] SessionId assigned: ${sessionId}`);
        }

        if (!sessionId) {
            sessionId = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
                const r = Math.random() * 16 | 0;
                const v = c === 'x' ? r : (r & 0x3 | 0x8);
                return v.toString(16);
            });
            this.logger.warn(`[${sourceLabel}] Tab is not BaseTerminalTabComponent, generated fallback sessionId: ${sessionId}`);
        }

        if (waitForReady) {
            const timing = this.config.store.mcp?.timing || {};
            const sessionPollInterval = timing.sessionPollInterval ?? 200;

            this.logger.debug(`[${sourceLabel}] Waiting for ready (isSSH=${isSSH}, timeout=${timeout}ms)`);
            const firstPass = await this.pollForSessionReady(tab, isSSH, timeout, sessionPollInterval, undefined, marks);

            let tabReady = firstPass.tabReady;
            let sshConnected = firstPass.sshConnected;
            const elapsed = firstPass.elapsed;
            let recovery: { attempted: boolean; reactivated: number; waitedMs: number; recovered: boolean } | undefined;

            if (!(isSSH ? (tabReady && sshConnected) : tabReady)) {
                // The tab exists but its session never appeared. Two causes:
                //  - cold-tab race: the tab body is created after AppService has
                //    already emitted `focused`, so BaseTerminalTabComponent waits
                //    for a focus event that never comes again, never attaches its
                //    frontend, and therefore never creates the session.
                //  - a connect that is still in flight (slow auth, stalled TCP).
                // Re-emitting `focused` is safe for both: it never reconnects and
                // never opens a second connection, it only re-runs the attach
                // path that Tabby skipped.
                const recoveryTimeout = Math.min(timeout, timing.openProfileRecoveryTimeout ?? 15000);
                let lastReactivate = 0;
                let reactivated = 0;

                this.logger.warn(`[${sourceLabel}] Not ready after ${elapsed}ms - attempting frontend recovery for ${recoveryTimeout}ms`);

                const recoveryPass = await this.pollForSessionReady(
                    tab,
                    isSSH,
                    recoveryTimeout,
                    sessionPollInterval,
                    () => {
                        const tabAny = tab as any;
                        if (!tabAny.frontend && Date.now() - lastReactivate > 1500) {
                            lastReactivate = Date.now();
                            reactivated++;
                            this.logger.warn(`[${sourceLabel}] Tab has no frontend - re-emitting focus (attempt ${reactivated})`);
                            this.ngZone.run(() => {
                                this.app.selectTab(topLevelTab);
                                this.appRef.tick();
                            });
                        }
                    },
                    marks
                );

                tabReady = tabReady || recoveryPass.tabReady;
                sshConnected = sshConnected || recoveryPass.sshConnected;
                recovery = {
                    attempted: true,
                    reactivated,
                    waitedMs: recoveryPass.elapsed,
                    recovered: isSSH ? (tabReady && sshConnected) : tabReady
                };
            }

            const ready = isSSH ? (tabReady && sshConnected) : tabReady;
            const timings = this.buildTimings(marks);

            if (ready) {
                // The connect finishes after the tab body already exists, and
                // Tabby flips the tab's connection state asynchronously. Without
                // a second pass the header can stay on the "not connected" colour
                // while the shell is already usable.
                this.flushUi();
                setTimeout(() => this.flushUi(), 300);
            }

            this.logger.info(`[${sourceLabel}] Profile opened: ${profile.name} (tabReady=${tabReady}, sshConnected=${sshConnected}, ready=${ready}, elapsed=${elapsed}ms, recovery=${recovery ? JSON.stringify(recovery) : 'none'}, timings=${JSON.stringify(timings)})`);

            return {
                content: [{
                    type: 'text', text: JSON.stringify({
                        success: true,
                        sessionId,
                        tabId,
                        tabIndex,
                        tabTitle: tab.title,
                        profileName: profile.name,
                        profileType: profile.type,
                        tabReady,
                        sshConnected: isSSH ? sshConnected : undefined,
                        ready,
                        elapsed: `${elapsed}ms`,
                        recovery,
                        timings,
                        message: ready
                            ? `Profile ready: ${profile.name}`
                            : tabReady && !sshConnected
                                ? `Tab opened but SSH not connected: ${profile.name}`
                                : `Profile opened but not fully ready: ${profile.name}`,
                        hint: ready
                            ? 'Use sessionId with exec_command, SFTP tools, etc.'
                            : 'Do NOT open another tab. Call exec_command with this sessionId/tabId: it activates the tab, waits for the connection and reconnects when needed.'
                    })
                }]
            };
        }

        this.logger.info(`[${sourceLabel}] Profile opened (no wait): ${profile.name}`);
        return {
            content: [{
                type: 'text', text: JSON.stringify({
                    success: true,
                    sessionId,
                    tabId,
                    tabIndex,
                    tabTitle: tab.title,
                    profileName: profile.name,
                    profileType: profile.type,
                    tabReady: undefined,
                    sshConnected: undefined,
                    ready: false,
                    message: `Opened profile: ${profile.name}`,
                    note: 'Profile opened without waiting. Use get_session_list to check status.',
                    hint: 'Use sessionId with exec_command, SFTP tools, etc.'
                })
            }]
        };
    }

    /**
     * Poll a freshly opened tab until its session is usable.
     *
     * SSH tabs are ready when `sshSession.open` flips to true; other terminals
     * are ready when the session reports open or the frontend has drawn a
     * stable buffer. `onTick` runs once per poll so callers can re-emit focus
     * on a tab whose frontend never got attached.
     */
    private async pollForSessionReady(
        tab: any,
        isSSH: boolean,
        timeoutMs: number,
        pollInterval: number,
        onTick?: () => void,
        marks?: Record<string, number>
    ): Promise<{ tabReady: boolean; sshConnected: boolean; elapsed: number }> {
        const sessionStableChecks = this.config.store.mcp?.timing?.sessionStableChecks ?? 5;
        const startTime = Date.now();

        let tabReady = false;
        let sshConnected = false;
        let lastBufferLength = 0;
        let stableCount = 0;

        while (Date.now() - startTime < timeoutMs) {
            onTick?.();
            if (marks) {
                this.recordTabPhase(tab, marks);
            }

            const tabAny = tab as any;
            const frontendReady = tabAny.frontend !== undefined;
            const sessionReady = tabAny.sessionReady === true;
            const sessionOpen = tabAny.session?.open === true;

            if (isSSH) {
                const sshSession = tabAny.sshSession;
                if (sshSession && sshSession.open === true) {
                    sshConnected = true;
                    tabReady = true;
                    break;
                }
            } else if (sessionOpen || (frontendReady && sessionReady)) {
                tabReady = true;
                break;
            }

            let bufferLength = 0;
            try {
                const xterm = tabAny.frontend?.xterm;
                if (xterm?.buffer?.active) {
                    bufferLength = xterm.buffer.active.length;
                }
            } catch (e) {
                // Ignore buffer access errors
            }

            if (!isSSH) {
                if (bufferLength > 0 && bufferLength === lastBufferLength) {
                    stableCount++;
                    if (stableCount >= sessionStableChecks) {
                        tabReady = true;
                        break;
                    }
                } else {
                    stableCount = 0;
                    lastBufferLength = bufferLength;
                }
            } else if (bufferLength !== lastBufferLength) {
                lastBufferLength = bufferLength;
            }

            await new Promise(resolve => setTimeout(resolve, pollInterval));
        }

        return { tabReady, sshConnected, elapsed: Date.now() - startTime };
    }

    /** ssh2 clients already instrumented, so a tab is never hooked twice. */
    private sshTimingHooked = new WeakSet<object>();

    /** Record the first time each connect phase becomes observable. */
    private recordTabPhase(tab: any, marks: Record<string, number>): void {
        const now = Date.now();
        if (marks.frontend === undefined && tab.frontend) {
            marks.frontend = now;
        }
        if (marks.session === undefined && tab.session) {
            marks.session = now;
        }
        if (marks.sshSession === undefined && tab.sshSession) {
            marks.sshSession = now;
        }
        if (marks.open === undefined && tab.sshSession?.open === true) {
            marks.open = now;
        }
        // hostVerifier() logs the fingerprint to the terminal during key
        // exchange, so its appearance in the buffer marks the end of KEX even
        // when the ssh2 client cannot be instrumented.
        if (marks.handshake === undefined && this.bufferContains(tab, 'Host key fingerprint')) {
            marks.handshake = now;
        }
        try {
            this.hookSshClient(tab.session, marks);
        } catch (e) {
            this.logger.debug(`[ssh-timing] client hook unavailable: ${(e as any)?.message ?? e}`);
        }
    }

    /** True when the last `lines` rows of the terminal buffer contain `needle`. */
    private bufferContains(tab: any, needle: string, lines = 30): boolean {
        try {
            const buffer = tab.frontend?.xterm?.buffer?.active;
            if (!buffer) {
                return false;
            }
            const start = Math.max(0, buffer.length - lines);
            for (let i = start; i < buffer.length; i++) {
                const text = buffer.getLine(i)?.translateToString(true);
                if (text && text.includes(needle)) {
                    return true;
                }
            }
        } catch (e) {
            // Ignore buffer access errors
        }
        return false;
    }

    /**
     * Attach timing listeners to the ssh2 client of an SSH session.
     *
     * `session.ssh` only exists once SSHSession.start() has been called, so this
     * is re-tried on every poll until the client appears. The events split the
     * part of a slow connect that belongs to key exchange (`handshake`) from the
     * part that belongs to authentication (`ready`).
     */
    private hookSshClient(session: any, marks: Record<string, number>): void {
        const client = session?.ssh;
        if (!client || typeof client.on !== 'function' || this.sshTimingHooked.has(client)) {
            return;
        }
        this.sshTimingHooked.add(client);

        const mark = (name: string, detail?: any) => {
            if (marks[name] === undefined) {
                marks[name] = Date.now();
            }
            this.logger.info(
                `[ssh-timing] ${name} at +${marks[name] - marks.start}ms` +
                (detail !== undefined ? ` ${JSON.stringify(detail)}` : '')
            );
        };

        client.on('handshake', (negotiated: any) => mark('handshake', negotiated));
        client.on('ready', () => mark('authReady'));
        client.on('greeting', () => mark('greeting'));
        client.on('banner', (banner: any) => mark('banner', typeof banner === 'string' ? banner.slice(0, 80) : undefined));
        client.on('keyboard-interactive', () => mark('keyboardInteractive'));
        client.on('error', (error: any) => {
            this.logger.warn(`[ssh-timing] ssh2 error at +${Date.now() - marks.start}ms: ${error?.message ?? error}`);
        });
    }

    /**
     * Turn phase marks into milliseconds. `kex` (handshake - session) and `auth`
     * (ready - handshake) are the two numbers that identify a slow connect.
     */
    private buildTimings(marks: Record<string, number>): Record<string, number> | undefined {
        const rel = (name: string) => (marks[name] === undefined ? undefined : marks[name] - marks.start);
        const tabCreated = rel('tabCreated');
        const frontend = rel('frontend');
        const session = rel('session');
        const handshake = rel('handshake');
        const auth = rel('authReady');
        const open = rel('open');

        const timings: Record<string, number> = {};
        if (tabCreated !== undefined) {
            timings.toTabCreated = tabCreated;
        }
        if (frontend !== undefined) {
            timings.toFrontend = frontend;
        }
        if (tabCreated !== undefined && frontend !== undefined) {
            timings.render = frontend - tabCreated;
        }
        if (session !== undefined) {
            timings.toSession = session;
        }
        if (frontend !== undefined && session !== undefined) {
            timings.attach = session - frontend;
        }
        if (handshake !== undefined) {
            timings.toHandshake = handshake;
        }
        if (session !== undefined && handshake !== undefined) {
            timings.kex = handshake - session;
        }
        if (auth !== undefined) {
            timings.toAuth = auth;
        }
        if (handshake !== undefined && auth !== undefined) {
            timings.auth = auth - handshake;
        }
        if (open !== undefined) {
            timings.toOpen = open;
        }
        if (auth !== undefined && open !== undefined) {
            timings.openChannel = open - auth;
        }

        return Object.keys(timings).length ? timings : undefined;
    }

    private createListTabsTool(): McpTool {
        return {
            name: 'list_tabs',
            description: `List all open tabs in Tabby with stable IDs and metadata.
Use tabId (stable) for reliable tab targeting; tabIndex may change if tabs are reordered.`,
            schema: z.object({}),
            handler: async () => {
                const tabs = this.app.tabs.map((tab, index) => {
                    const tabAny = tab as any;
                    const isTerminal = tab instanceof BaseTerminalTabComponent;
                    return {
                        tabId: this.getOrCreateTabId(tab),
                        // sessionId is interchangeable with tabId for terminal tabs (can be used with exec_command etc.)
                        sessionId: isTerminal ? this.terminalTools.getOrCreateSessionId(tab as BaseTerminalTabComponent) : undefined,
                        tabIndex: index,
                        title: tab.title || `Tab ${index}`,
                        type: tab.constructor.name,
                        isActive: this.app.activeTab === tab,
                        hasFocus: tab.hasFocus,
                        color: tab.color,
                        isTerminal,
                        profile: tabAny.profile ? {
                            id: tabAny.profile.id,
                            name: tabAny.profile.name,
                            type: tabAny.profile.type
                        } : undefined
                    };
                });

                this.logger.info(`Listed ${tabs.length} tabs`);
                return {
                    content: [{ type: 'text', text: JSON.stringify({ success: true, serverInstanceId: this.instanceId, tabs, count: tabs.length }, null, 2) }]
                };
            }
        };
    }

    private createSelectTabTool(): McpTool {
        return {
            name: 'select_tab',
            description: `Select/focus a specific tab.
Tab targeting: tabId (stable, recommended) > sessionId (stable, interchangeable) > tabIndex (legacy) > title (partial match)`,
            schema: z.object({
                tabId: z.string().optional().describe('Stable tab ID (recommended, from list_tabs)'),
                sessionId: z.string().optional().describe('Stable session ID (from get_session_list or list_tabs, interchangeable with tabId for terminal tabs)'),
                tabIndex: z.number().optional().describe('Tab index (legacy, may change)'),
                title: z.string().optional().describe('Match by title (partial, case-insensitive)')
            }).strict(),
            handler: async (params: { tabId?: string; sessionId?: string; tabIndex?: number; title?: string }) => {
                const tab = this.findTabByLocator(params);

                if (!tab) {
                    return {
                        content: [{
                            type: 'text', text: JSON.stringify({
                                success: false,
                                error: 'No matching tab found',
                                hint: 'Use list_tabs to see available tabs with their tabIds. If Tabby was restarted, all tab/session IDs are regenerated - re-query get_session_list first.'
                            })
                        }]
                    };
                }

                await this.ui(() => this.app.selectTab(tab));
                const tabId = this.getOrCreateTabId(tab);

                this.logger.info(`Selected tab: ${tab.title}`);
                return {
                    content: [{ type: 'text', text: JSON.stringify({ success: true, tabId, message: `Selected tab: ${tab.title}` }) }]
                };
            }
        };
    }

    private createCloseTabTool(): McpTool {
        return {
            name: 'close_tab',
            description: `Close a specific tab. If no locator provided, closes the active tab.
Tab targeting: tabId (stable, recommended) > sessionId (stable, interchangeable) > tabIndex (legacy) > title (partial match)`,
            schema: z.object({
                tabId: z.string().optional().describe('Stable tab ID (recommended)'),
                sessionId: z.string().optional().describe('Stable session ID (interchangeable with tabId for terminal tabs)'),
                tabIndex: z.number().optional().describe('Tab index (legacy)'),
                title: z.string().optional().describe('Match by title'),
                force: z.boolean().optional().describe('Force close without asking (default: false)')
            }).strict(),
            handler: async (params: { tabId?: string; sessionId?: string; tabIndex?: number; title?: string; force?: boolean }) => {
                const { tabId, sessionId, tabIndex, title, force = false } = params;

                let tab: BaseTabComponent | null;
                // If any locator is provided, use findTabByLocator
                if (tabId || sessionId || tabIndex !== undefined || title) {
                    tab = this.findTabByLocator({ tabId, sessionId, tabIndex, title });
                } else {
                    // Default to active tab
                    tab = this.app.activeTab;
                }

                if (!tab) {
                    return {
                        content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'No matching tab found' }) }]
                    };
                }

                const closedTitle = tab.title;
                const closedTabId = this.getOrCreateTabId(tab);
                await this.ui(() => this.app.closeTab(tab!, !force));

                this.logger.info(`Closed tab: ${closedTitle}`);
                return {
                    content: [{ type: 'text', text: JSON.stringify({ success: true, tabId: closedTabId, message: `Closed tab: ${closedTitle}` }) }]
                };
            }
        };
    }

    private createCloseAllTabsTool(): McpTool {
        return {
            name: 'close_all_tabs',
            description: 'Close all open tabs',
            schema: z.object({}),
            handler: async () => {
                const count = this.app.tabs.length;
                const success = await this.ui(() => this.app.closeAllTabs());

                if (success) {
                    this.logger.info(`Closed all ${count} tabs`);
                    return {
                        content: [{ type: 'text', text: JSON.stringify({ success: true, message: `Closed ${count} tabs` }) }]
                    };
                } else {
                    return {
                        content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'Some tabs blocked closure' }) }]
                    };
                }
            }
        };
    }

    private createDuplicateTabTool(): McpTool {
        return {
            name: 'duplicate_tab',
            description: 'Duplicate the active tab or a specific tab',
            schema: z.object({
                tabIndex: z.number().optional().describe('Index of the tab to duplicate (default: active tab)')
            }),
            handler: async (params: { tabIndex?: number }) => {
                const { tabIndex } = params;

                let tab: BaseTabComponent | null;
                if (tabIndex !== undefined) {
                    if (tabIndex < 0 || tabIndex >= this.app.tabs.length) {
                        return {
                            content: [{ type: 'text', text: JSON.stringify({ success: false, error: `Invalid tab index: ${tabIndex}` }) }]
                        };
                    }
                    tab = this.app.tabs[tabIndex];
                } else {
                    tab = this.app.activeTab;
                }

                if (!tab) {
                    return {
                        content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'No tab to duplicate' }) }]
                    };
                }

                const newTab = await this.ui(() => this.app.duplicateTab(tab!));

                if (newTab) {
                    this.logger.info(`Duplicated tab: ${tab.title}`);
                    return {
                        content: [{ type: 'text', text: JSON.stringify({ success: true, message: `Duplicated tab: ${tab.title}`, newTabIndex: this.app.tabs.indexOf(newTab) }) }]
                    };
                } else {
                    return {
                        content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'Failed to duplicate tab' }) }]
                    };
                }
            }
        };
    }

    private createNextTabTool(): McpTool {
        return {
            name: 'next_tab',
            description: 'Switch to the next tab',
            schema: z.object({}),
            handler: async () => {
                await this.ui(() => this.app.nextTab());
                const currentTab = this.app.activeTab;

                this.logger.info(`Switched to next tab: ${currentTab?.title}`);
                return {
                    content: [{ type: 'text', text: JSON.stringify({ success: true, currentTab: currentTab?.title }) }]
                };
            }
        };
    }

    private createPreviousTabTool(): McpTool {
        return {
            name: 'previous_tab',
            description: 'Switch to the previous tab',
            schema: z.object({}),
            handler: async () => {
                await this.ui(() => this.app.previousTab());
                const currentTab = this.app.activeTab;

                this.logger.info(`Switched to previous tab: ${currentTab?.title}`);
                return {
                    content: [{ type: 'text', text: JSON.stringify({ success: true, currentTab: currentTab?.title }) }]
                };
            }
        };
    }

    private createMoveTabLeftTool(): McpTool {
        return {
            name: 'move_tab_left',
            description: 'Move the active tab to the left',
            schema: z.object({}),
            handler: async () => {
                await this.ui(() => this.app.moveSelectedTabLeft());
                const currentTab = this.app.activeTab;
                const index = currentTab ? this.app.tabs.indexOf(currentTab) : -1;

                this.logger.info(`Moved tab left: ${currentTab?.title}`);
                return {
                    content: [{ type: 'text', text: JSON.stringify({ success: true, tabTitle: currentTab?.title, newIndex: index }) }]
                };
            }
        };
    }

    private createMoveTabRightTool(): McpTool {
        return {
            name: 'move_tab_right',
            description: 'Move the active tab to the right',
            schema: z.object({}),
            handler: async () => {
                await this.ui(() => this.app.moveSelectedTabRight());
                const currentTab = this.app.activeTab;
                const index = currentTab ? this.app.tabs.indexOf(currentTab) : -1;

                this.logger.info(`Moved tab right: ${currentTab?.title}`);
                return {
                    content: [{ type: 'text', text: JSON.stringify({ success: true, tabTitle: currentTab?.title, newIndex: index }) }]
                };
            }
        };
    }

    private createReopenLastTabTool(): McpTool {
        return {
            name: 'reopen_last_tab',
            description: 'Reopen the last closed tab',
            schema: z.object({}),
            handler: async () => {
                const tab = await this.ui(() => this.app.reopenLastTab());

                if (tab) {
                    this.logger.info(`Reopened tab: ${tab.title}`);
                    return {
                        content: [{ type: 'text', text: JSON.stringify({ success: true, tabTitle: tab.title }) }]
                    };
                } else {
                    return {
                        content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'No tab to reopen' }) }]
                    };
                }
            }
        };
    }

    // ============= Profile/Session Operations =============

    private createListProfilesTool(): McpTool {
        return {
            name: 'list_profiles',
            description: `List all available terminal profiles (local shell, SSH connections, etc.).
Returns profileId which can be used directly with open_profile().

Workflow: list_profiles() -> find desired profile -> open_profile(profileId="...")`,
            schema: z.object({}),
            handler: async () => {
                try {
                    const profiles = await this.profilesService.getProfiles();
                    // Use 'profileId' to match open_profile parameter name
                    const formatted = profiles.map(p => ({
                        profileId: p.id,  // Field name matches open_profile's parameter
                        name: p.name,
                        type: p.type,
                        group: p.group,
                        icon: p.icon,
                        color: p.color
                    }));

                    this.logger.info(`Listed ${profiles.length} profiles`);
                    return {
                        content: [{ type: 'text', text: JSON.stringify({ success: true, profiles: formatted, count: profiles.length }, null, 2) }]
                    };
                } catch (error: any) {
                    this.logger.error('Error listing profiles:', error);
                    return {
                        content: [{ type: 'text', text: JSON.stringify({ success: false, error: error.message }) }]
                    };
                }
            }
        };
    }

    private createOpenProfileTool(): McpTool {
        return {
            name: 'open_profile',
            description: `Open a NEW terminal tab using a profile. Creates new connection.

Usage: list_profiles() -> open_profile(profileId="...from list_profiles result")

Parameters:
- profileId: Use 'profileId' field from list_profiles (recommended)
- profileName: Or match by name (partial, case-insensitive)
- waitForReady: Wait for terminal/SSH to fully connect (default: true)
- timeout: Timeout in ms when waiting (default: 30000)

Returns sessionId for immediate use with exec_command, SFTP tools, etc.

Response state fields:
- tabReady: Tab/frontend initialized
- sshConnected: SSH connection established (SSH profiles only)
- ready: OVERALL ready state (for SSH: tabReady AND sshConnected)

For SSH profiles, waits until sshSession.open=true (real connection established).

NOTE: This opens a NEW tab. For existing connections, use get_session_list + exec_command.`,
            schema: z.object({
                profileId: z.string().optional().describe('profileId from list_profiles result'),
                profileName: z.string().optional().describe('Profile name (partial match, case-insensitive)'),
                waitForReady: z.boolean().optional().describe('Wait for connection (default: true for SSH, false for local)'),
                timeout: z.number().optional().describe('Timeout in ms when waiting (default: 30000)')
            }),
            handler: async (params: { profileId?: string; profileName?: string; waitForReady?: boolean; timeout?: number }) => {
                // Debug: log received params to diagnose parameter passing issues
                this.logger.info(`[open_profile] Received params: ${JSON.stringify(params)}`);

                // Handle both direct params and potential nested structure
                const profileId = params?.profileId;
                const profileName = params?.profileName;
                const timeout = params?.timeout ?? 30000;

                this.logger.debug(`[open_profile] Parsed: profileId=${profileId}, profileName=${profileName}`);

                if (!profileId && !profileName) {
                    return {
                        content: [{
                            type: 'text',
                            text: JSON.stringify({
                                success: false,
                                error: 'Either profileId or profileName must be provided',
                                receivedParams: Object.keys(params || {}),
                                hint: 'Use list_profiles to get available profile IDs and names'
                            })
                        }]
                    };
                }

                try {
                    const profiles = await this.profilesService.getProfiles();
                    let profile = profiles.find(p =>
                        (profileId && p.id === profileId) ||
                        (profileName && p.name.toLowerCase().includes(profileName.toLowerCase()))
                    );

                    if (!profile) {
                        this.logger.warn(`[open_profile] Profile not found: ${profileId || profileName}`);
                        return {
                            content: [{
                                type: 'text', text: JSON.stringify({
                                    success: false,
                                    error: `Profile not found: ${profileId || profileName}`,
                                    availableProfiles: profiles.map(p => ({ id: p.id, name: p.name }))
                                })
                            }]
                        };
                    }

                    return await this.openProfileTabAndBuildResponse(profile, params, 'open_profile');
                } catch (error: any) {
                    this.logger.error('[open_profile] Error:', error);
                    return {
                        content: [{ type: 'text', text: JSON.stringify({ success: false, error: error.message }) }]
                    };
                }
            }
        };
    }

    private createShowProfileSelectorTool(): McpTool {
        return {
            name: 'show_profile_selector',
            description: `Show the profile selector dialog for the user to choose a profile.
This is a NON-BLOCKING operation - it immediately returns after opening the dialog.
The dialog will be shown to the user, but this tool does not wait for user selection.
Use list_profiles + open_profile for programmatic profile opening instead.`,
            schema: z.object({}),
            handler: async () => {
                try {
                    // Fire-and-forget: show the dialog but don't wait for result
                    // This prevents MCP from blocking indefinitely
                    this.profilesService.showProfileSelector().then(profile => {
                        if (profile) {
                            this.logger.info(`User selected profile via dialog: ${profile.name}`);
                        } else {
                            this.logger.info('User cancelled profile selector dialog');
                        }
                    }).catch(err => {
                        this.logger.warn('Profile selector dialog closed:', err?.message || 'unknown');
                    });

                    // Return immediately - don't wait for user action
                    this.logger.info('Profile selector dialog opened (non-blocking)');
                    return {
                        content: [{
                            type: 'text', text: JSON.stringify({
                                success: true,
                                message: 'Profile selector dialog opened',
                                note: 'This is non-blocking. Use list_profiles + open_profile for programmatic control.',
                                hint: 'The user can now select a profile from the dialog'
                            })
                        }]
                    };
                } catch (error: any) {
                    const errorMessage = error?.message || (typeof error === 'string' ? error : 'Unknown error showing profile selector');
                    this.logger.error('Error showing profile selector:', error);
                    return {
                        content: [{ type: 'text', text: JSON.stringify({ success: false, error: errorMessage }) }]
                    };
                }
            }
        };
    }

    private createQuickConnectTool(): McpTool {
        return {
            name: 'quick_connect',
            description: `Quick connection - creates a NEW tab using the best matching provider.

IMPORTANT: This creates a NEW connection and tab, does NOT reuse existing sessions.
- For new connections: Use this or open_profile
- For existing sessions: Use get_session_list to find sessions, then exec_command
- Uses the same tab/session/ready return chain as open_profile
- protocol='auto' prefers SSH for user@host style input instead of relying on provider order

Examples:
- quick_connect(query="root@192.168.1.1")
- quick_connect(query="user@host:2222")
- quick_connect(query="telnet://host:23", protocol="auto")
- quick_connect(query="host:9000", protocol="socket")`,
            schema: z.object({
                query: z.string().describe('Connection target, e.g. user@host, user@host:port, telnet://host:23, socket://host:9000, serial:///dev/ttyUSB0'),
                protocol: z.enum(['auto', 'ssh', 'telnet', 'socket', 'serial']).optional().describe('Protocol selection strategy (default: auto)'),
                waitForReady: z.boolean().optional().describe('Wait for connection readiness (default: true for SSH, false for most others)'),
                timeout: z.number().optional().describe('Timeout in ms when waiting (default: 30000)')
            }),
            handler: async (params: { query: string; protocol?: 'auto' | 'ssh' | 'telnet' | 'socket' | 'serial'; waitForReady?: boolean; timeout?: number }) => {
                // Debug: log received params
                this.logger.debug(`quick_connect received params: ${JSON.stringify(params)}`);

                // Safely extract query with validation
                const query = params?.query;

                // Validate query parameter
                if (!query || typeof query !== 'string') {
                    return {
                        content: [{
                            type: 'text',
                            text: JSON.stringify({
                                success: false,
                                error: 'Connection query string is required',
                                hint: 'Provide a connection string like "user@host" or "user@host:port"',
                                receivedParams: Object.keys(params || {})
                            })
                        }]
                    };
                }

                try {
                    const resolution = this.resolveQuickConnectTarget(query, params?.protocol ?? 'auto');

                    if (!resolution.provider && resolution.resolvedProtocol !== 'ssh') {
                        return {
                            content: [{
                                type: 'text', text: JSON.stringify({
                                    success: false,
                                    error: resolution.error || 'Quick connect target could not be resolved',
                                    hint: resolution.hint
                                })
                            }]
                        };
                    }

                    const profile = resolution.resolvedProtocol === 'ssh'
                        ? this.buildSshQuickConnectProfile(resolution.normalizedQuery)
                        : resolution.provider!.quickConnect(resolution.normalizedQuery);

                    if (!profile) {
                        return {
                            content: [{
                                type: 'text', text: JSON.stringify({
                                    success: false,
                                    error: `Invalid ${resolution.resolvedProtocol} quick connect target`,
                                    hint: resolution.resolvedProtocol === 'ssh'
                                        ? 'Use format user@host, user@host:port, ssh://user@host, or ssh://user@host:port'
                                        : resolution.resolvedProtocol === 'telnet'
                                            ? 'Use format host:port or telnet://host:port'
                                            : resolution.resolvedProtocol === 'socket'
                                                ? 'Use format host:port or socket://host:port'
                                                : 'Use format COM3, /dev/ttyUSB0, or serial:///dev/ttyUSB0'
                                })
                            }]
                        };
                    }

                    profile.type = profile.type || resolution.resolvedProtocol;
                    return await this.openProfileTabAndBuildResponse(profile, params, 'quick_connect');
                } catch (error: any) {
                    this.logger.error('Error with quick connect:', error);
                    return {
                        content: [{ type: 'text', text: JSON.stringify({ success: false, error: error.message || 'Unknown error during quick connect' }) }]
                    };
                }
            }
        };
    }

    // ============= Split Pane Operations =============

    private createSplitTabTool(): McpTool {
        return {
            name: 'split_tab',
            description: `Split the current terminal pane in a direction.
Creates a new pane with a copy of the current terminal.
Direction: 'right'/'left'/'top'/'bottom' (or shorthand 'r'/'l'/'t'/'b')
The active tab must be inside a SplitTabComponent, or be a terminal that can be wrapped.`,
            schema: z.object({
                direction: z.enum(['horizontal', 'vertical', 'right', 'left', 'top', 'bottom', 'r', 'l', 't', 'b'])
                    .describe('Split direction: right/left/top/bottom (or r/l/t/b), or horizontal/vertical'),
                ratio: z.number().optional().describe('Split ratio (0.1 to 0.9, default: 0.5) - not yet implemented')
            }),
            handler: async (params: { direction: string; ratio?: number }) => {
                const { direction } = params;

                // Map direction to SplitDirection ('t', 'r', 'b', 'l')
                let splitDir: 'r' | 'l' | 't' | 'b';
                let positionLabel: string;
                switch (direction) {
                    case 'right':
                    case 'r':
                    case 'horizontal':
                        splitDir = 'r';
                        positionLabel = 'right';
                        break;
                    case 'left':
                    case 'l':
                        splitDir = 'l';
                        positionLabel = 'left';
                        break;
                    case 'top':
                    case 't':
                        splitDir = 't';
                        positionLabel = 'top';
                        break;
                    case 'bottom':
                    case 'b':
                    case 'vertical':
                        splitDir = 'b';
                        positionLabel = 'bottom';
                        break;
                    default:
                        splitDir = 'r';
                        positionLabel = 'right';
                }

                const activeTab = this.app.activeTab;
                if (!activeTab) {
                    return {
                        content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'No active tab' }) }]
                    };
                }

                try {
                    // Check if we're inside a SplitTabComponent
                    if (activeTab instanceof SplitTabComponent) {
                        // Active tab IS a SplitTabComponent - split the focused pane
                        const splitTab = activeTab as SplitTabComponent;
                        const focusedPane = splitTab.getFocusedTab();

                        if (focusedPane) {
                            const newTab = await this.ui(() => (splitTab as any).splitTab(focusedPane, splitDir));
                            if (newTab) {
                                this.logger.info(`Split pane ${splitDir} in SplitTabComponent`);
                                return {
                                    content: [{
                                        type: 'text', text: JSON.stringify({
                                            success: true,
                                            direction: direction,
                                            message: `Created split pane to the ${positionLabel}`,
                                            paneCount: splitTab.getAllTabs().length
                                        })
                                    }]
                                };
                            }
                        }
                    }

                    // Check if the parent is a SplitTabComponent
                    const parent = this.app.getParentTab(activeTab);
                    if (parent && parent instanceof SplitTabComponent) {
                        const splitTab = parent as SplitTabComponent;
                        const newTab = await this.ui(() => (splitTab as any).splitTab(activeTab, splitDir));
                        if (newTab) {
                            this.logger.info(`Split tab ${splitDir} (parent is SplitTabComponent)`);
                            return {
                                content: [{
                                    type: 'text', text: JSON.stringify({
                                        success: true,
                                        direction: direction,
                                        message: `Created split pane to the ${positionLabel}`,
                                        paneCount: splitTab.getAllTabs().length
                                    })
                                }]
                            };
                        }
                    }

                    // Current tab is not in a split - duplicate and explain
                    // This is the fallback for tabs that are not yet in a SplitTabComponent
                    const newTab = await this.ui(() => this.app.duplicateTab(activeTab));
                    if (newTab) {
                        this.logger.info(`Created new tab (split not available for this tab type)`);
                        return {
                            content: [{
                                type: 'text', text: JSON.stringify({
                                    success: true,
                                    direction: direction,
                                    message: `Created new tab to the ${positionLabel} (split not available for this tab type)`,
                                    note: 'Use terminal tabs for true split pane functionality',
                                    fallback: true
                                })
                            }]
                        };
                    }

                    return {
                        content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'Could not create split' }) }]
                    };
                } catch (error: any) {
                    this.logger.error('Error splitting tab:', error);
                    return {
                        content: [{ type: 'text', text: JSON.stringify({ success: false, error: error.message }) }]
                    };
                }
            }
        };
    }
}
