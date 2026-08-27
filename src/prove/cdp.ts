/**
 * A Chrome driver over the DevTools Protocol.
 *
 * Zero new dependencies, which is the whole reason it is CDP and not a browser
 * automation library: CDP is a WebSocket carrying JSON, and Node has both. The
 * price is that Chrome must already be listening —
 *
 *     chrome --remote-debugging-port=9222
 *
 * — which is a deliberate trade. Gauntlet does not launch, install, or manage a
 * browser. Someone who already has one running (a developer, a CI image with
 * headless Chrome, a cmux session) points this at it. The same BYO shape as the
 * reviewer backends, for the same reason: a review harness that drags a 300MB
 * dependency behind it is one a governed environment cannot approve.
 */
import { DriverError, type UiDriver } from './driver.js';

interface CdpTarget {
  id: string;
  type: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

interface CdpMessage {
  id?: number;
  method?: string;
  result?: { result?: { value?: unknown; type?: string }; exceptionDetails?: { text?: string } };
  error?: { message?: string };
  params?: unknown;
}

export interface CdpOptions {
  /** Where Chrome's DevTools endpoint is listening. */
  endpoint?: string;
  /** How long any single CDP command may take. */
  timeoutMs?: number;
  /**
   * Attach to a tab that is already open instead of opening one.
   *
   * The default — opening our own tab — is right for almost everything. This
   * exists for the case where the state under test lives in a tab that cannot
   * be recreated by navigating to a URL: a half-filled wizard, a page reached
   * through a one-time link. The value is matched as a substring of the
   * target's URL, and an ambiguous match is an error rather than a guess.
   */
  attachToUrl?: string;
}

const DEFAULT_ENDPOINT = 'http://127.0.0.1:9222';

/**
 * Kept in step with the sweep's own selector on purpose: settling is judged on
 * the same thing the sweep is about to count, so "the page stopped changing"
 * means "the set of pressable things stopped changing".
 */
const AFFORDANCE_PROBE =
  'button, a[href], [role=button], [role=tab], [role=menuitem], [role=switch], [role=checkbox], summary, [onclick]';

export class CdpDriver implements UiDriver {
  readonly name = 'cdp';
  private ws: WebSocket | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (m: CdpMessage) => void; reject: (e: Error) => void }>();
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly attachToUrl: string | undefined;
  /** Set only when we opened the tab, so close() knows what is ours to close. */
  private ownTargetId: string | undefined;

  constructor(opts: CdpOptions = {}) {
    this.endpoint = (opts.endpoint ?? DEFAULT_ENDPOINT).replace(/\/+$/, '');
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.attachToUrl = opts.attachToUrl;
  }

  /**
   * Node exposes `WebSocket` globally from 21 onward; 20 has it behind a flag.
   *
   * `engines` now says >=21, so this check is belt to that braces: `engines` is
   * a warning npm prints and most people scroll past, and the failure it
   * prevents is a bare TypeError from inside a sweep, which reads as a bug in
   * Gauntlet rather than a Node version that cannot run it.
   */
  static assertAvailable(): void {
    if (typeof WebSocket === 'undefined') {
      throw new DriverError(
        `the cdp driver needs a global WebSocket, which Node provides from v21; this is ${process.version}. ` +
          'Upgrade Node, run v20 with --experimental-websocket, or supply your own driver.',
      );
    }
  }

  /**
   * Decide which tab to drive — and by default, open a fresh one.
   *
   * This is the whole difference between "works on a scratch browser" and
   * "works on the browser you are actually signed into". Attaching to
   * `targets.find(t => t.type === 'page')` picks whatever tab Chrome lists
   * first, which on a scratch instance with one tab is right every time and on
   * a real profile with fourteen tabs open is a coin flip. It was right in
   * every test and wrong the first time it mattered.
   *
   * Opening our own tab fixes both halves at once: the sweep gets a tab nobody
   * else is using, and because it is the same browser profile it inherits the
   * cookies and session storage of the person who is already logged in. That is
   * the authentication story with no credential anywhere — Gauntlet never sees
   * a password because it never needs one.
   */
  private async resolveTarget(): Promise<CdpTarget & { webSocketDebuggerUrl: string }> {
    let targets: CdpTarget[];
    try {
      const res = await fetch(`${this.endpoint}/json/list`);
      targets = (await res.json()) as CdpTarget[];
    } catch (err) {
      throw new DriverError(
        `no Chrome DevTools endpoint at ${this.endpoint}: ${(err as Error).message}. ` +
          'Start Chrome with --remote-debugging-port=9222, or point prove.cdpEndpoint elsewhere.',
      );
    }

    const pages = targets.filter(
      (t): t is CdpTarget & { webSocketDebuggerUrl: string } =>
        t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string',
    );

    if (this.attachToUrl !== undefined) {
      const needle = this.attachToUrl;
      const matches = pages.filter((t) => t.url.includes(needle));
      if (matches.length === 0) {
        throw new DriverError(
          `no open tab's URL contains ${JSON.stringify(needle)}. Open tabs: ` +
            `${pages.map((t) => t.url).join(', ') || '(none)'}`,
        );
      }
      if (matches.length > 1) {
        // Refuse rather than guess. Driving the wrong one of two matching tabs
        // produces a report about a page nobody asked about, and nothing in
        // the output would say so.
        throw new DriverError(
          `${matches.length} open tabs match ${JSON.stringify(needle)}; be more specific. ` +
            `Matched: ${matches.map((t) => t.url).join(', ')}`,
        );
      }
      return matches[0] as CdpTarget & { webSocketDebuggerUrl: string };
    }

    const opened = await this.openTab();
    if (opened !== null) return opened;

    // Could not open one. Fall back to a single existing page rather than
    // failing outright, but only when there is exactly one — with several open
    // there is no non-arbitrary answer, and an arbitrary one is the bug.
    if (pages.length === 1) return pages[0] as CdpTarget & { webSocketDebuggerUrl: string };
    if (pages.length === 0) {
      throw new DriverError(
        `Chrome at ${this.endpoint} would not open a tab and has none open. Open a tab first.`,
      );
    }
    throw new DriverError(
      `Chrome at ${this.endpoint} would not open a new tab, and ${pages.length} are already open — ` +
        'refusing to guess which one to drive. Set prove.attachToUrl to name it.',
    );
  }

  /**
   * `/json/new` is PUT on Chrome M111 and later and GET before it, and the
   * older builds answer a PUT with 405 rather than anything useful. Both are
   * tried because a driver that works only on the Chrome the author happened to
   * have installed is not a driver.
   */
  private async openTab(): Promise<(CdpTarget & { webSocketDebuggerUrl: string }) | null> {
    for (const method of ['PUT', 'GET'] as const) {
      try {
        const res = await fetch(`${this.endpoint}/json/new?about:blank`, { method });
        if (!res.ok) continue;
        const target = (await res.json()) as CdpTarget;
        if (typeof target.webSocketDebuggerUrl !== 'string') continue;
        this.ownTargetId = target.id;
        return target as CdpTarget & { webSocketDebuggerUrl: string };
      } catch {
        // Try the other verb, then fall back to an existing tab.
      }
    }
    return null;
  }

  private async connect(): Promise<WebSocket> {
    if (this.ws !== undefined) return this.ws;
    CdpDriver.assertAvailable();

    const page = await this.resolveTarget();

    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new DriverError('timed out connecting to Chrome')), this.timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(t);
        resolve();
      });
      ws.addEventListener('error', () => {
        clearTimeout(t);
        reject(new DriverError(`could not open a CDP socket to ${page.webSocketDebuggerUrl}`));
      });
    });

    ws.addEventListener('message', (ev) => {
      let msg: CdpMessage;
      try {
        msg = JSON.parse(String((ev as MessageEvent).data)) as CdpMessage;
      } catch {
        return;
      }
      if (msg.id === undefined) return;
      const waiter = this.pending.get(msg.id);
      if (waiter === undefined) return;
      this.pending.delete(msg.id);
      waiter.resolve(msg);
    });

    this.ws = ws;
    await this.send('Page.enable', {});
    await this.send('Runtime.enable', {});
    return ws;
  }

  private async send(method: string, params: Record<string, unknown>): Promise<CdpMessage> {
    const ws = await this.connect();
    const id = this.nextId++;
    const reply = new Promise<CdpMessage>((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new DriverError(`CDP ${method} did not answer within ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.pending.set(id, {
        resolve: (m) => {
          clearTimeout(t);
          resolve(m);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
    });
    ws.send(JSON.stringify({ id, method, params }));
    const msg = await reply;
    if (msg.error !== undefined) {
      throw new DriverError(`CDP ${method} failed: ${msg.error.message ?? 'unknown error'}`);
    }
    return msg;
  }

  async goto(url: string): Promise<void> {
    await this.send('Page.navigate', { url });
    await this.waitForSettle(url);
  }

  /**
   * Wait for the DOM to stop changing, not for `readyState`.
   *
   * `readyState === 'complete'` is worthless on a client-rendered app and the
   * failure it causes is the worst one available: the sweep runs against an
   * empty document, finds no affordances, and reports every affordance
   * accounted for. Measured on brazilnut.ai 2026-08-26 — at the moment
   * readyState said "complete" the page had 0 affordances and 22 bytes of text;
   * three seconds later it had 34 affordances and 2,670 bytes.
   *
   * Server-rendered pages hide this completely, which is why seatrial.io never
   * showed it. Settle on the numbers instead: same affordance count and same
   * text length across consecutive samples.
   */
  private async waitForSettle(url: string): Promise<void> {
    const deadline = Date.now() + this.timeoutMs;
    let last = '';
    let stable = 0;

    for (;;) {
      const state = await this.evaluate<{ ready: string; sig: string; href: string }>(
        `(function(){
           // Third term: how many elements are currently invisible. Text length
           // and affordance count both go still while an ENTRANCE animation is
           // running, because a headline fading in word by word neither mounts
           // nor renames anything — it only changes opacity. Settle on those two
           // alone and the sweep marks the page mid-fade, then attributes every
           // word that finished arriving to whichever control it pressed next.
           //
           // Measured on brazilnut.ai 2026-08-27: hovering the Pricing link
           // "revealed" three spans reading Predict / Your / Customers' — the
           // hero headline, 358x118 and 575x118, which had nothing to do with
           // the link and passed seven controls that were never tested.
           var n = 0, all = document.querySelectorAll('*');
           for (var i = 0; i < all.length && i < 6000; i++) {
             var e = all[i];
             if (e.getClientRects().length === 0) { n++; continue; }
             var cs = getComputedStyle(e);
             if (cs.visibility === 'hidden' || Number(cs.opacity) <= 0.05) n++;
           }
           return {
             ready: document.readyState,
             href: location.href,
             sig: (document.body ? document.body.innerText.length : 0) + ':' +
                  document.querySelectorAll(${JSON.stringify(AFFORDANCE_PROBE)}).length + ':' + n
           };})()`,
      );

      if (state.ready !== 'loading' && state.href !== 'about:blank') {
        if (state.sig === last) {
          stable++;
          // Three matching samples ~360ms apart. Two is not enough: a lazy
          // section can land between the first pair and still be missed.
          if (stable >= 3) return;
        } else {
          stable = 0;
          last = state.sig;
        }
      }

      if (Date.now() > deadline) {
        throw new DriverError(
          `page never settled within ${this.timeoutMs}ms: ${url} (last signature ${last || 'none'})`,
        );
      }
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  async evaluate<T>(expression: string): Promise<T> {
    const msg = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    const details = msg.result?.exceptionDetails;
    if (details !== undefined) {
      throw new DriverError(`page threw while evaluating a probe: ${details.text ?? 'unknown'}`);
    }
    return msg.result?.result?.value as T;
  }

  /**
   * A real click at the element's centre, dispatched through the input pipeline
   * rather than as a synthetic DOM event: `dispatchEvent` does not focus the
   * control and misses widgets that activate on mousedown.
   */
  /**
   * Scroll it into view and return where a pointer must go to be on it —
   * choosing the first match a person could actually click, not merely the
   * first match in the document.
   *
   * `querySelector` returns document order, and responsive layouts routinely
   * ship the same navigation twice: a desktop copy and a mobile copy, one of
   * them display:none at any given width. Which one comes first in the markup
   * is an implementation detail nobody writing a selector knows or should have
   * to. Measured on tryassay.ai's dashboard 2026-08-27, where
   * `a[href='/dashboard/keys']` is plainly on screen at 94x28 and the first
   * match in the document is the collapsed one, so a correct selector failed
   * with "no clickable box".
   *
   * The sweep is unaffected either way — it addresses everything by a unique
   * `data-gauntlet-af` attribute it set itself. This is for selectors humans
   * write, in auth and journey steps, where the failure is silent and reads
   * like a broken page.
   */
  private async centreOf(selector: string): Promise<{ x: number; y: number }> {
    const point = await this.evaluate<{ x: number; y: number } | null>(
      `(function(s){
        var els = [].slice.call(document.querySelectorAll(s));
        for (var i = 0; i < els.length; i++) {
          var e = els[i];
          if (e.getClientRects().length === 0) continue;
          var cs = getComputedStyle(e);
          if (cs.visibility === 'hidden' || Number(cs.opacity) <= 0.05) continue;
          e.scrollIntoView({block:'center',inline:'center'});
          var r = e.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          return {x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2)};
        }
        return null;
      })(${JSON.stringify(selector)})`,
    );
    if (point === null) {
      throw new DriverError(
        `no element matching ${selector} is on screen to click (${'matches may exist in the DOM but be hidden, zero-sized, or collapsed at this viewport'})`,
      );
    }
    return point;
  }

  async click(selector: string): Promise<void> {
    const point = await this.centreOf(selector);
    const base = { x: point.x, y: point.y, button: 'left', clickCount: 1 };
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...base });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
    // Let a frame render before anything measures.
    await new Promise((r) => setTimeout(r, 120));
  }

  /**
   * Park the pointer on the element and leave it there.
   *
   * `mouseMoved` through the input pipeline, not a synthetic `mouseenter`: CSS
   * `:hover` responds only to real pointer position, so a dispatched event
   * opens a JS-driven menu and misses every pure-CSS one. The pointer is NOT
   * moved away afterwards — the panel a hover menu opens exists only while the
   * pointer rests on the trigger, so moving off would close the very thing
   * about to be measured.
   */
  async hover(selector: string): Promise<void> {
    const point = await this.centreOf(selector);
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: point.x,
      y: point.y,
      button: 'none',
      buttons: 0,
    });
    // Menus open on a transition. Long enough for one, short enough that a
    // whole sweep does not become a wait.
    await new Promise((r) => setTimeout(r, 250));
  }

  /**
   * Type into a field the way a person does: focus it, clear it, then send
   * real key events. `element.value = x` sets the property without firing the
   * input events every framework listens for, so a React-controlled login form
   * silently keeps its empty state and the submit does nothing.
   */
  async type(selector: string, text: string): Promise<void> {
    // Same first-VISIBLE rule as clicking, for the same reason: a login form
    // duplicated for mobile puts a hidden #email ahead of the real one.
    const focused = await this.evaluate<boolean>(
      `(function(s){
        var els = [].slice.call(document.querySelectorAll(s));
        for (var i = 0; i < els.length; i++) {
          var e = els[i];
          if (e.getClientRects().length === 0) continue;
          var cs = getComputedStyle(e);
          if (cs.visibility === 'hidden' || Number(cs.opacity) <= 0.05) continue;
          e.focus();
          if ('value' in e) { e.value = ''; }
          if (document.activeElement === e) return true;
        }
        return false;
      })(${JSON.stringify(selector)})`,
    );
    if (!focused) throw new DriverError(`no field matching ${selector} is on screen to type into`);
    for (const ch of text) {
      await this.send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch });
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp' });
    }
  }

  async close(): Promise<void> {
    // Close the tab we opened, and only that one. A tab the person was using
    // is not ours to close, and leaving our own behind turns every sweep into
    // litter in a browser they are still working in.
    const own = this.ownTargetId;
    this.ownTargetId = undefined;
    this.ws?.close();
    this.ws = undefined;
    if (own !== undefined) {
      try {
        await fetch(`${this.endpoint}/json/close/${own}`);
      } catch {
        // A browser that already went away needs no tidying.
      }
    }
  }
}
